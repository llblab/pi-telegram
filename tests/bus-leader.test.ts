/**
 * Regression tests for Telegram multi-instance bus leader helpers
 * Covers leader activation, envelope handling, authorization, and polling runtime behavior
 */

import { normalizeTelegramWorkspacePath } from "../lib/workspace-identity.ts";
import assert from "node:assert/strict";
import { createTelegramBusAwareApiRuntime } from "../lib/bus-api.ts";
import { createTelegramBusMessageOwnershipRuntime } from "../lib/ownership.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { delayedWorkspaceAdmission, restoreFixtureRecipient, withWorkspaceRestoreFixture } from "./fixtures/workspace.ts";
import { TelegramRuntimeStateError, TelegramFileTransactionBusyError, withTelegramRuntimeStateTransaction, withTelegramFileTransaction, createTelegramLockRuntime, createTelegramLockedPollingRuntime } from "../lib/locks.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { createTelegramSessionContextStore } from "../lib/lifecycle.ts";

import {
  createTelegramBusFollowerDeliveryIdentity,
  createTelegramBusFollowerRegistry,
  parseTelegramBusEnvelope,
  parseTelegramBusQueueTarget,
  TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET,
  createTelegramBusLocalServer,
  createTelegramBusProtocolIdentity,
  resolveTelegramBusSocketPath,
  sendTelegramBusLocalEnvelope,
  TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT,
  TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING,
  TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER,
  TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
  TELEGRAM_BUS_CAPABILITY_QUEUE_STEER,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
  TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE,
  TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT,
  TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
  TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
  TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
  TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT,
  type TelegramBusFollowerView,
  type TelegramBusSelectedMenuDelivery,
  type TelegramBusEnvelope,
  TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
} from "../lib/bus.ts";
import {
  createTelegramBusArtifactAuthorityCapture,
  createTelegramBusFollowerConfirmedDeadHandler,
  createTelegramBusFollowerDisconnectHandler,
  createTelegramBusFollowerSessionReplacementAuthority,
  createTelegramBusFollowerTargetProvisioner,
  createTelegramBusInstanceLifecycleAnnouncement,
  createTelegramBusLeaderApiProxy,
  createTelegramBusSelectedMenuDeliveryHandler,
  createTelegramBusLeaderEnvelopeHandler as createRawTelegramBusLeaderEnvelopeHandler,
  createTelegramBusLeaderRuntime as createRawTelegramBusLeaderRuntime,
  createTelegramBusLeaderRuntimeAssembly,
  createTelegramBusLeaderTargetProvisioner,
  revokeTelegramBusFollowerConnection,
  TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS,
  type TelegramBusLeaderRuntimeDeps,
} from "../lib/bus-leader.ts";
import type { TelegramThreadDisplayMode } from "../lib/config.ts";
import { createTelegramUpdateJournalStore, createTelegramUpdateJournalBotIdentity, createTelegramUpdateJournalBindingKey } from "../lib/journal.ts";
import { createTelegramThreadDisplayNameRenameBinding, createTelegramThreadDisplayNameResetBinding } from "../lib/commands.ts";
import {
  createTelegramTopicTargetStore,
  createTelegramConsolidatedWorkspaceStorage,
  createTelegramTopicTargetProvisioner,
  createTelegramWorkspaceBindingIdentity,
  type TelegramWorkspaceJournalSource,
} from "../lib/threads.ts";
import {
  TelegramApiCommitUnknownError,
  TelegramApiAuthorityError,
  TelegramApiStaleTargetError,
  createTelegramApiClient,
  createTelegramApiWorkspaceAdmissionClient,
  createTelegramBridgeApiRuntime,
  getTelegramApiRetryAfterMs,
  isRetryableTelegramApiError,
  setTelegramApiHttpsFetchForTesting,
  type TelegramApiCallOptions,
} from "../lib/telegram-api.ts";
import {
  createTelegramWorkspaceAdmissionLedger,
  createTelegramWorkspaceAdmissionProfileKey,
  runWithTelegramWorkspaceAdmissionsAsync,
} from "../lib/workspace-admission.ts";
import {
  createTelegramWorkspaceExternalProtectionCapture,
  createTelegramWorkspaceOperationRuntime,
} from "../lib/workspace-retirement.ts";
import { waitForCondition } from "./fixtures/shared.ts";

for (const directFirst of [true, false])
test(`Artifact mixed direct/follower reservation survives logical abort/expiry (${directFirst ? "direct-first" : "follower-first"})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-artifact-mixed-")), socketPath = join(dir, "bus.sock");
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "artifact", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT] }), registry = createTelegramBusFollowerRegistry();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let uploads = 0, decodes = 0;
  const previous = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
  process.env.PI_TELEGRAM_NETWORK_FAMILY = "ipv4";
  globalThis.fetch = async () => { uploads++; entered.resolve(); await release.promise; return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })); };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch), originalFrom = Buffer.from;
  const fromMock = mock.method(Buffer, "from", ((...args: unknown[]) => { if (args[1] === "base64") decodes++; return Reflect.apply(originalFrom, Buffer, args); }) as typeof Buffer.from);
  const native = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:artifact"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const deps = { followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret", artifactApi: native,
    captureArtifactTransport: () => () => true, getTelegramProfile: () => "default", getAllowedUserId: () => 7 };
  const server = createTelegramBusLocalServer({ socketPath, handleEnvelope: createRawTelegramBusLeaderEnvelopeHandler(deps), captureArtifactAuthority: createTelegramBusArtifactAuthorityCapture(deps) });
  const api = createTelegramBusAwareApiRuntime({ directRuntime: native, ownsDirect: () => true, captureDirectArtifactAuthority: () => () => true, callFollowerApi: async () => assert.fail("No route switch") });
  const controller = new AbortController();
  const direct = () => api.captureArtifactTransport!({ chatId: 7, threadId: 8 })!.send({ bytes: Buffer.from("abc"), fileName: "file", expiresAt: Date.now() + 5000, signal: controller.signal, assertAuthority() {} });
  const follower = (requestId: string, expiresAt = Date.now() + 5000) => sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.callApi", auth: "secret", instanceId: "follower", registrationGeneration: "gen", requestId, sentAtMs: 1,
    method: "sendArtifactDocument", args: [{ version: 1, registrationIncarnation: registry.get("follower")!.registrationIncarnation, target: { chatId: 7, threadId: 8 }, fileName: "file", byteLength: 3, bytesBase64: "YWJj", expiresAt }] } });
  const resultOf = (ack: Awaited<ReturnType<typeof follower>>) => { assert.ok(ack?.kind === "bus.ack" && ack.ok); return ack.result as { effect: string; reason: string }; };
  let original: Promise<unknown> | undefined;
  try {
    await server.start();
    const ack = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.register", requestId: "gen", auth: "secret", registration: { instanceId: "follower", registrationGeneration: "gen", sessionId: "session", sessionGeneration: 1, profileKey: "binding", target: { chatId: 7, threadId: 8 }, protocol, connectedAtMs: Date.now() } } });
    assert.ok(ack?.kind === "bus.ack" && ack.ok);
    original = directFirst ? direct() : follower("original", Date.now() + 100);
    await entered.promise;
    const blocked = await Promise.race([directFirst ? follower("blocked").then(resultOf) : direct(), new Promise<{ effect: string; reason: string }>(resolve => setTimeout(() => resolve({ effect: "still-running", reason: "overlap" }), 200))]);
    assert.equal(blocked.effect, "not-issued"); assert.equal(blocked.reason, "capacity-exceeded");
    if (directFirst) controller.abort(); else await new Promise(resolve => setTimeout(resolve, 130));
    const stillBlocked = directFirst ? resultOf(await follower("still-blocked")) : await direct();
    assert.equal(stillBlocked.reason, "capacity-exceeded");
    assert.equal(uploads, 1); assert.equal(decodes, directFirst ? 0 : 1);
    release.resolve(); await original;
    const fresh = resultOf(await follower("fresh")); assert.equal(fresh.effect, "sent"); assert.equal(uploads, 2);
  } finally {
    release.resolve(); await original; await server.stop(); restore(); fromMock.mock.restore(); globalThis.fetch = previous;
    if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const change of ["none", "registration-during-wait", "transport-during-wait"] as const)
test(`Artifact leader reservation outlives local IPC timeout, duplicates share one attempt and cached ACK authority is current (${change})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-artifact-leader-")), socketPath = join(dir, "bus.sock"), ctx = { cwd: dir, sessionId: "leader-session" };
  const lock = createTelegramLockRuntime({ locksPath: join(dir, "owners.json"), instanceId: "artifact-leader" });
  const sessions = createTelegramSessionContextStore<typeof ctx>(); sessions.set(ctx);
  const polling = createTelegramLockedPollingRuntime({ lock, hasBotToken: () => true, isContextCurrent: sessions.isCurrent, getSessionId: ctx => ctx.sessionId, startPolling() {}, async stopPolling() {}, updateStatus() {} });
  await polling.start(ctx);
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "artifact", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT] }), registry = createTelegramBusFollowerRegistry();
  const registrations = [
    { instanceId: "first", registrationGeneration: "gen:first", sessionId: "first-session", sessionGeneration: 1, profileKey: "first-binding", target: { chatId: 7, threadId: 8 }, protocol, connectedAtMs: Date.now() },
    { instanceId: "second", registrationGeneration: "gen:second", sessionId: "second-session", sessionGeneration: 1, profileKey: "second-binding", target: { chatId: 7, threadId: 9 }, protocol, connectedAtMs: Date.now() },
  ];
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let uploads = 0, decodes = 0;
  const originalFrom = Buffer.from;
  const fromMock = mock.method(Buffer, "from", ((...args: unknown[]) => {
    if (args[1] === "base64") decodes++;
    return Reflect.apply(originalFrom, Buffer, args);
  }) as typeof Buffer.from);
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { uploads++; entered.resolve(); await release.promise; return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } })); };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const native = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:artifact"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const deps = { followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret", artifactApi: native,
    captureArtifactTransport: polling.captureCurrentTransportAuthority, getTelegramProfile: () => "default", getAllowedUserId: () => 7 };
  const duplicateEntered = Promise.withResolvers<void>(), capture = createTelegramBusArtifactAuthorityCapture(deps);
  let originalAdmissions = 0;
  const handle = createRawTelegramBusLeaderEnvelopeHandler(deps), server = createTelegramBusLocalServer({ socketPath, handleEnvelope: handle,
    requestLedgerMaxEntries: 2, captureArtifactAuthority(envelope) {
      const guard = capture(envelope);
      if (envelope.requestId === "one" && ++originalAdmissions === 2) duplicateEntered.resolve();
      return guard;
    } });
  const envelope = (follower: TelegramBusFollowerView, requestId: string): TelegramBusEnvelope => ({ kind: "follower.callApi", auth: "secret", instanceId: follower.instanceId, registrationGeneration: follower.registrationGeneration, requestId, sentAtMs: 1,
    method: "sendArtifactDocument", args: [{ version: 1, registrationIncarnation: follower.registrationIncarnation, target: follower.target, fileName: "file", byteLength: 3, bytesBase64: "YWJj", expiresAt: Date.now() + 5000 }] });
  try {
    await server.start();
    for (const registration of registrations) {
      const ack = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.register", auth: "secret", requestId: registration.registrationGeneration, registration } });
      assert.ok(ack?.kind === "bus.ack" && ack.ok);
    }
    const first = registry.get("first")!, second = registry.get("second")!, original = envelope(first, "one");
    const timed = sendTelegramBusLocalEnvelope({ socketPath, envelope: original, timeoutMs: 40 }).then(() => false, () => true);
    await entered.promise; assert.equal(await timed, true);
    const duplicate = sendTelegramBusLocalEnvelope({ socketPath, envelope: original });
    await duplicateEntered.promise;
    const blocked = await sendTelegramBusLocalEnvelope({ socketPath, envelope: envelope(second, "two") });
    assert.ok(blocked?.kind === "bus.ack" && blocked.ok); assert.equal((blocked.result as { effect: string }).effect, "not-issued");
    assert.equal((blocked.result as { reason: string }).reason, "capacity-exceeded");
    const collision = structuredClone(original);
    if (collision.kind !== "follower.callApi") throw new Error("Wrong fixture");
    (collision.args[0] as { fileName: string }).fileName = "other";
    const refused = await sendTelegramBusLocalEnvelope({ socketPath, envelope: collision });
    assert.ok(refused?.kind === "bus.ack" && !refused.ok); assert.equal(refused.error?.code, "request-id-collision");
    assert.equal(uploads, 1); assert.equal(decodes, 1, "Only the reserved original operation decodes bytes");
    if (change === "registration-during-wait") registry.register(first);
    if (change === "transport-during-wait") { await polling.suspend(); await polling.start(ctx); }
    release.resolve();
    const settled = await duplicate; assert.ok(settled?.kind === "bus.ack"); assert.equal(settled.ok, change === "none");
    if (settled.ok) assert.equal((settled.result as { effect: string }).effect, "sent");
    const cached = await sendTelegramBusLocalEnvelope({ socketPath, envelope: original });
    assert.ok(cached?.kind === "bus.ack"); assert.equal(cached.ok, change === "none"); assert.equal(uploads, 1);
    // Evict the original with generic requests, then revoke its wire identity at the real registry owner.
    for (const requestId of ["probe1", "probe2", "probe3"]) await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "bus.probe", requestId, auth: "secret" } });
    registry.remove(first.instanceId); registry.register(first);
    const stale = await sendTelegramBusLocalEnvelope({ socketPath, envelope: original });
    assert.ok(stale?.kind === "bus.ack" && !stale.ok); assert.equal(uploads, 1); assert.equal(decodes, 1);
  } finally { release.resolve(); await server.stop(); await polling.stop(); restore(); fromMock.mock.restore(); globalThis.fetch = previous; rmSync(dir, { recursive: true, force: true }); }
});

for (const effect of ["send-text", "edit-text"] as const) {
for (const fault of ["current", "api-entry-busy", "api-entry-replaced", "wait-current", "wait-acquire", "wait-release", "proof-wait-current", "proof-wait-replaced", "grant-wait-replaced", "grant-wait-snapshot", "grant-wait-list", "nested-current", "nested-acquire", "nested-release", "accept-at-snapshot", "accept-during-snapshot", "accept-with-registration-loss", "missing-owner", "local-capability", "peer-capability", "wrong-auth", "stale-registration", "wrong-journal", "wrong-target", "foreign-edit",
  "before-admission", "registration-during", "session-during", "profile-during", "journal-during", "epoch-during", "operator-during", "canonical-during",
  "transport-during", "port-during", "lost-response", "record-loss", "mutable-request", "scope-during", "token-loss", "json-loss", "false-publication", "release-drift", "authorization-drift", "process-during", "birth-during", "slot-during", "cwd-during", "endpoint-during", "protocol-during", "admission-drift", "old-protocol", "group", "runtime-current", "runtime-no-owner", "runtime-owner-before", "runtime-owner-during", "runtime-protocol-before", "runtime-secret-before", "runtime-registry-before", "runtime-stop", "runtime-stop-restart"] as const) {
  test(`Selected menu leader ${effect} fences actual Workspace/direct API and ownership (${fault})`, async t => {
    await withWorkspaceRestoreFixture(async f => {
      const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY] });
      const registry = createTelegramBusFollowerRegistry();
      const captured = { instanceId: "old", registrationGeneration: "registration", profileKey: f.request.owner.profileKey, sessionId: "session", sessionGeneration: 1,
        cwd: "/repo", slot: "A", target: f.request.target, pid: process.pid, processBirthId: "birth", protocol, connectedAtMs: 1 };
      registry.register(captured);
      if (fault !== "group") f.request.source.updateIds = [100];
      const race = fault === "accept-at-snapshot" || fault === "accept-during-snapshot" || fault === "accept-with-registration-loss";
      const intent = (await f.store.commitLiveRebind(f.request, { kind: "follower", instanceId: "old", sessionId: "session", generation: "registration" }, f.auth, race ? { holdInput: true } : undefined))!;
      const released = f.store.advanceLiveRebind(intent, "release", f.auth)!;
      let acceptedAtSnapshot = false, enteringSend = false;
      if (race) {
        const cleanup = f.store.advanceLiveRebind(released, "issue-cleanup", f.auth)!;
        const finished = f.store.advanceLiveRebind(cleanup, "confirmed", f.auth)!;
        const issued = f.store.advanceLiveRebind(finished, "issue-input", f.auth)!;
        const observe = f.threads.withWorkspaceLiveRebindSnapshot;
        // The recipient can acknowledge its original on either side of the canonical read.
        const accept = () => {
          assert.equal(f.open().advanceLiveRebind(issued, "accept-input", f.auth)?.inputRelease, "accepted");
          acceptedAtSnapshot = true;
          if (fault === "accept-with-registration-loss") registry.remove(captured.instanceId);
        };
        f.threads.withWorkspaceLiveRebindSnapshot = (expected, visit) => {
          if (acceptedAtSnapshot || (fault === "accept-at-snapshot" && effect === "send-text" && !enteringSend))
            return observe(expected, visit);
          if (fault === "accept-at-snapshot") accept();
          return observe(expected, view => {
            visit(view);
            if (!acceptedAtSnapshot) accept();
          });
        };
      }
      const wire: TelegramBusSelectedMenuDelivery & { auth?: string } = { kind: "follower.deliverSelectedMenu", requestId: "effect", auth: "secret", instanceId: "old",
        registrationGeneration: "registration", operationId: f.request.operationId, recipient: { sessionId: "session", sessionGeneration: 1, processId: process.pid,
          processBirthId: "birth", profileKey: captured.profileKey, journalBindingKey: "recipient-journal", target: f.request.target },
        executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7,
        effect: effect === "send-text" ? { kind: effect, text: "Status", parseMode: "HTML", replyToMessageId: 11 } : { kind: effect, text: "Status", messageId: 11 }, sentAtMs: 1000 };
      let authority = true, epoch = "epoch", operator = 7, journal = "recipient-journal", scopeKey = "profile:bot", calls = 0;
      const records: unknown[] = [], bodies: Record<string, unknown>[] = [];
      const diagnostics: Array<{ category: string; error: unknown; details: unknown }> = [];
      const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const nested = fault.startsWith("nested-");
      let apiActive = false;
      const delayed = nested || fault.startsWith("wait-") ? delayedWorkspaceAdmission(dirname(f.path), phase => {
        if (fault === `wait-${phase}` || fault === `nested-${phase}`) registry.register(captured);
      }, "default", "123:test", () => !nested || apiActive) : undefined;
      const ledger = delayed?.admission ?? createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.menu-admission`, profileKey: "profile:bot", owner: { processId: process.pid, processBirthId: `${process.pid}:menu` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        calls++; bodies.push(JSON.parse(String(init?.body))); assert.ok(ledger.read().leases.length);
        if (nested) assert.equal(ledger.read().leases.length, 2);
        entered.resolve(); await finish.promise;
        if (fault === "lost-response") throw new Error("Response lost after issuance");
        const response = new Response(JSON.stringify({ ok: true, result: { message_id: 11 } }));
        if (fault === "json-loss") { const text = response.text.bind(response); response.text = async () => { const result = await text(); authority = false; return result; }; }
        return response;
      };
      let apiEntry = false, refusedEntry = false;
      const client = createTelegramApiClient(() => { apiEntry = true; if (fault === "token-loss") authority = false; return "123:fixture"; },
        race ? { isThreadedMode() { enteringSend = true; return true; } } : {});
      const admitted = nested ? createTelegramApiWorkspaceAdmissionClient(client, ledger, {
        captureAuthority() { apiActive = true; return () => authority; },
      }) : client;
      if (fault === "api-entry-busy" || fault === "api-entry-replaced") {
        const sample = f.threads.observeWorkspaceSnapshot;
        f.threads.observeWorkspaceSnapshot = (visit, window) => {
          if (!apiEntry || refusedEntry) return sample(visit);
          const enter = () => {
            if (!refusedEntry) {
              refusedEntry = true;
              if (fault === "api-entry-replaced") registry.register(captured);
              throw new TelegramFileTransactionBusyError("State busy before selected send");
            }
          };
          if (!window) { enter(); return sample(visit); }
          // Exercise re-entry and replacement, independent of scheduler delays during the SQLite wait.
          let elapsed = 0;
          const clock = t.mock.method(performance, "now", () => elapsed += 5);
          try { return window.observe((_path, run) => { enter(); return run(); }, f.path, () => sample(visit)); }
          finally { clock.mock.restore(); }
        };
      }
      const runtimeOptions = { client: admitted, tempDir: dirname(f.path), maxFileSizeBytes: 1024, tempFileMaxAgeMs: 1000, recordRuntimeEvent() {} };
      const api = createTelegramBridgeApiRuntime(runtimeOptions);
      const run: typeof operations.run = async (input, operation) => {
        if (fault === "admission-drift") { await Promise.resolve(); epoch = "replacement"; }
        const result = await operations.run(input, async () => {
          try { return await operation(); } finally { apiActive = false; }
        }); if (fault === "release-drift") epoch = "replacement"; return result;
      };
      const ports = { followerRegistry: registry, protocolIdentity: protocol,
        recordRuntimeEvent(category: string, error: unknown, details?: Record<string, unknown>) {
          diagnostics.push({ category, error, details });
          throw new Error("Diagnostic sink is unavailable");
        },
        workspace: { getScopeKey: () => scopeKey, captureAuthority: () => ({ executor: { instanceId: "leader", leaderEpoch: epoch }, operatorUserId: operator, isCurrent: () => authority }),
          getStore: () => f.store, threadStore: f.threads, getJournalBindingKey: () => journal, run },
        api: { runtime: api, authorize: () => {
          if (fault === "authorization-drift") registry.register({ ...captured, target: { chatId: 7, threadId: 99 } });
          return fault !== "foreign-edit" || effect !== "edit-text";
        }, record(record: unknown, assertCurrent: () => void) {
          if (fault === "record-loss") authority = false; assertCurrent();
          if (fault === "false-publication") return false;
          records.push(record); return true;
        } } };
      if (fault === "current") {
        // A follower admission write may replace state.json even when the grant is unchanged.
        const sample = f.threads.observeWorkspaceSnapshot, bounded = f.threads.observeBoundedWorkspaceSnapshot, list = f.store.listLiveRebindings;
        const snapshot = f.threads.withWorkspaceLiveRebindSnapshot;
        let observing = false;
        const observe = <T>(visit: () => T) => {
          observing = true;
          try { return visit(); } finally { observing = false; }
        };
        f.threads.observeWorkspaceSnapshot = visit => sample(() => observe(visit));
        f.threads.observeBoundedWorkspaceSnapshot = (visit, current) => bounded(() => observe(visit), current);
        f.store.listLiveRebindings = () => { assert.ok(observing, "Unprotected menu grant read"); return list(); };
        f.threads.withWorkspaceLiveRebindSnapshot = (expected, visit) => {
          assert.ok(observing, "Unprotected recipient proof"); return snapshot(expected, visit);
        };
      }
      let boundedProofs = 0;
      const grantWait = fault.startsWith("grant-wait-");
      if (fault.startsWith("proof-wait-") || grantWait) {
        const observe = f.threads.observeBoundedWorkspaceSnapshot;
        f.threads.observeBoundedWorkspaceSnapshot = async (sample, isCurrent) => {
          boundedProofs++;
          assert.equal(isCurrent(), true);
          await Promise.resolve();
          assert.equal(calls, 0);
          assert.deepEqual(ledger.read().leases, []);
          if (fault === "grant-wait-replaced" || (fault === "proof-wait-replaced" && boundedProofs === 2)) registry.register(captured);
          if (fault === "grant-wait-list" && boundedProofs === 1)
            f.store.listLiveRebindings = f.store.listLiveRebindings.bind(f.store);
          if (fault === "grant-wait-snapshot" && boundedProofs === 1)
            f.threads.withWorkspaceLiveRebindSnapshot = f.threads.withWorkspaceLiveRebindSnapshot.bind(f.threads);
          await observe(sample, isCurrent);
        };
      }
      const delivery = createTelegramBusSelectedMenuDeliveryHandler(ports);
      const envelopeHandler = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol,
        selectedMenuDelivery: fault === "missing-owner" ? undefined : delivery,
        callApi() { assert.fail("Selected effects cannot use ordinary API proxy"); } });
      const runtimeMode = fault.startsWith("runtime-"), endpoint = join(dirname(f.path), "selected-runtime.sock");
      const completedDelivery = Promise.withResolvers<TelegramBusEnvelope>(); let replacements = 0;
      const runtimeDeps: TelegramBusLeaderRuntimeDeps<object> = { socketPath: endpoint, followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol,
        isFollowerProcessAlive: () => true, startPolling() {}, stopPolling() {},
        selectedMenuDelivery: fault === "runtime-no-owner" ? undefined : async (input, current) => { const result = await delivery(input, current); completedDelivery.resolve(result); return result; },
        callApi() { assert.fail("Selected runtime effects cannot use ordinary API proxy"); } };
      const leaderRuntime = runtimeMode ? createRawTelegramBusLeaderRuntime(runtimeDeps) : undefined;
      const handle = leaderRuntime ? (input: TelegramBusEnvelope) => sendTelegramBusLocalEnvelope({ socketPath: endpoint, timeoutMs: 250, envelope: input }) : envelopeHandler;
      if (fault === "runtime-owner-before") runtimeDeps.selectedMenuDelivery = async input => { replacements++; throw new Error(input.requestId); };
      if (fault === "runtime-protocol-before") runtimeDeps.protocolIdentity = structuredClone(protocol);
      if (fault === "runtime-secret-before") runtimeDeps.authSecret = "replacement";
      if (fault === "runtime-registry-before") runtimeDeps.followerRegistry = createTelegramBusFollowerRegistry();
      if (fault === "local-capability") protocol.capabilities = [];
      if (fault === "peer-capability") registry.register({ ...captured, protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "old", capabilities: [] }) });
      if (fault === "old-protocol") registry.register({ ...captured, protocol: { ...protocol, protocolVersion: protocol.protocolVersion + 1 } });
      if (fault === "wrong-auth") wire.auth = "wrong";
      if (fault === "stale-registration") wire.registrationGeneration = "old";
      if (fault === "wrong-journal") wire.recipient.journalBindingKey = "wrong";
      if (fault === "wrong-target") wire.recipient.target = { chatId: 7, threadId: 99 };
      if (fault === "before-admission") authority = false;
      const initialBytes = readFileSync(f.path, "utf8");
      try {
        await leaderRuntime?.startPolling({});
        const task = Promise.resolve(handle(wire)).catch(() => undefined);
        const early = ["api-entry-replaced", "nested-acquire", "wait-acquire", "accept-with-registration-loss", "runtime-no-owner", "runtime-owner-before", "runtime-protocol-before", "runtime-secret-before", "runtime-registry-before", "missing-owner", "local-capability", "peer-capability", "wrong-auth", "stale-registration", "wrong-journal", "wrong-target", "before-admission", "token-loss", "authorization-drift", "admission-drift", "old-protocol", "group", "proof-wait-replaced"].includes(fault) || grantWait || fault === "foreign-edit" && effect === "edit-text";
        if (!early) {
          const enteredHttp = await Promise.race([entered.promise.then(() => true), task.then(ack => { assert.fail(JSON.stringify(ack)); })]);
          assert.equal(enteredHttp, true);
          if (fault === "registration-during") registry.register({ ...captured, registrationGeneration: "replacement" });
          if (fault === "session-during") registry.register({ ...captured, sessionId: "replacement" });
          if (fault === "profile-during") registry.register({ ...captured, profileKey: "foreign" });
          if (fault === "journal-during") journal = "replacement";
          if (fault === "epoch-during") epoch = "replacement";
          if (fault === "operator-during") operator = 8;
          if (fault === "canonical-during") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "transport-during") authority = false;
          if (fault === "port-during") ports.api.runtime = createTelegramBridgeApiRuntime(runtimeOptions);
          if (fault === "scope-during") scopeKey = "foreign-bot";
          if (fault === "process-during") registry.register({ ...captured, pid: process.pid + 1 });
          if (fault === "birth-during") registry.register({ ...captured, processBirthId: "replacement" });
          if (fault === "slot-during") registry.register({ ...captured, slot: "B" });
          if (fault === "cwd-during") registry.register({ ...captured, cwd: "/other" });
          if (fault === "endpoint-during") registry.register({ ...captured, busSocketPath: "replacement" });
          if (fault === "protocol-during") registry.register({ ...captured, protocol: { ...protocol, capabilities: [] } });
          if (fault === "mutable-request") { wire.effect.text = "changed"; wire.recipient.target = { chatId: 7, threadId: 99 }; }
          if (fault === "runtime-owner-during") runtimeDeps.selectedMenuDelivery = async input => { replacements++; throw new Error(input.requestId); };
          if (fault === "runtime-stop" || fault === "runtime-stop-restart") {
            await leaderRuntime!.stopPolling();
            if (fault === "runtime-stop-restart") { registry.register(captured); await leaderRuntime!.startPolling({}); }
          }
        }
        finish.resolve();
        const response = await task;
        const ack = response ?? await completedDelivery.promise;
        if (fault === "runtime-stop" || fault === "runtime-stop-restart") assert.equal(response, undefined, "Closed transport never publishes a late success");
        if (fault.startsWith("api-entry-")) assert.ok(refusedEntry);
        const accepted = (race && fault !== "accept-with-registration-loss") || fault === "api-entry-busy" || fault === "runtime-current" || fault === "wait-current" || fault === "proof-wait-current" || fault === "nested-current" || fault === "current" || fault === "mutable-request" || fault === "foreign-edit" && effect === "send-text" || ["record-loss", "false-publication"].includes(fault) && effect === "edit-text";
        assert.equal(ack.kind === "bus.ack" && ack.ok, accepted);
        if (delayed) assert.equal(delayed.attempts(), fault === "wait-acquire" ? 2 : 4);
        if (fault.startsWith("proof-wait-")) assert.equal(boundedProofs, 2);
        if (grantWait) assert.equal(boundedProofs, 1);
        assert.equal(calls, early ? 0 : 1); assert.equal(records.length, (accepted || fault === "release-drift" || fault === "wait-release") && effect === "send-text" ? 1 : 0);
        if (!accepted && !early) assert.equal(ack.kind === "bus.ack" && ack.error?.code, "commit-unknown");
        if (!accepted && early) assert.equal(ack.kind === "bus.ack" && ack.error, undefined);
        const boundary = fault === "before-admission" || grantWait ? "grant-proof" : fault === "token-loss" || fault === "lost-response" ? "api-call" :
          fault === "release-drift" ? "final-recipient-proof" : fault === "false-publication" && effect === "send-text" ? "ownership-proof" : undefined;
        if (accepted) assert.deepEqual(diagnostics, []);
        if (boundary) {
          assert.equal(diagnostics.length, 1);
          const detail = diagnostics[0]!;
          assert.equal(detail.category, "bus");
          assert.ok(detail.error instanceof Error);
          assert.deepEqual(detail.details, { phase: "selected-menu-delivery", boundary,
            method: effect === "send-text" ? "sendMessage" : "editMessageText", outcome: early ? "refused" : "commit-unknown" });
        }
        assert.equal(replacements, 0, "Runtime never adopts a replacement delivery owner");
        if (calls) { assert.equal(bodies[0]!.chat_id, 7); assert.equal(bodies[0]!.text, "Status"); assert.equal(bodies[0]!.message_thread_id, effect === "send-text" ? 42 : undefined); }
        if (race) assert.ok(acceptedAtSnapshot);
        else if (fault !== "canonical-during") assert.equal(readFileSync(f.path, "utf8"), initialBytes);
        assert.deepEqual(ledger.read().leases, []); assert.deepEqual(f.threads.listPendingCleanups(), []);
      } finally { finish.resolve(); await leaderRuntime?.stopPolling(); globalThis.fetch = originalFetch; }
    }, "follower");
  });
}
}

async function waitForUnrefBackgroundTask(promise: Promise<void>, phase = "background task", timeoutMs = 1_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${phase}.`)), timeoutMs);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const API_FLOOR = [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY];
const TEST_BUS_PROTOCOL_IDENTITY = createTelegramBusProtocolIdentity({
  runtimeBuild: "test",
  capabilities: [...API_FLOOR,
    TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
    TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
    TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
  ],
});

function createTelegramBusLeaderEnvelopeHandler(
  deps: Omit<
    Parameters<typeof createRawTelegramBusLeaderEnvelopeHandler>[0],
    "protocolIdentity"
  > & {
    protocolIdentity?: Parameters<
      typeof createRawTelegramBusLeaderEnvelopeHandler
    >[0]["protocolIdentity"];
  },
) {
  const { protocolIdentity = TEST_BUS_PROTOCOL_IDENTITY, ...ports } = deps;
  const handle = createRawTelegramBusLeaderEnvelopeHandler({
    ...ports,
    protocolIdentity,
  });
  return async (envelope: Parameters<typeof handle>[0]) => {
    const isRegistration = envelope.kind === "follower.register" ||
      envelope.kind === "follower.restoreWorkspace";
    const injectProtocol = isRegistration && !envelope.registration.protocol;
    const response = await handle(
      isRegistration
        ? {
            ...envelope,
            registration: {
              ...envelope.registration,
              ...(envelope.registration.cwd && !envelope.registration.sessionId
                ? { sessionId: "test-session" }
                : {}),
              ...(injectProtocol ? { protocol: protocolIdentity } : {}),
            },
          }
        : envelope,
    );
    if (!injectProtocol || response.kind !== "bus.ack") return response;
    const { protocol: _protocol, ...legacyExpectation } = response;
    return legacyExpectation;
  };
}

function createTelegramBusLeaderRuntime<TContext>(
  deps: Omit<TelegramBusLeaderRuntimeDeps<TContext>, "protocolIdentity"> & {
    protocolIdentity?: TelegramBusLeaderRuntimeDeps<TContext>["protocolIdentity"];
  },
) {
  const { protocolIdentity = TEST_BUS_PROTOCOL_IDENTITY, ...ports } = deps;
  return createRawTelegramBusLeaderRuntime({ ...ports, protocolIdentity });
}

for (const fault of ["normal", "no-publication", "duplicate", "unknown-publication", "epoch-before", "profile-before", "operator-before", "epoch-after", "replaced-after", "metadata-after"] as const) {
  test(`Bootstrap publication callback and ACK remain fenced (${fault})`, async () => {
    const protocol = TEST_BUS_PROTOCOL_IDENTITY;
    const registry = createTelegramBusFollowerRegistry();
    let publicationAttempts = 0;
    if (fault === "unknown-publication") {
      const register = registry.register;
      registry.register = registration => { publicationAttempts += 1; register(registration); throw new Error("Publication confirmation lost"); };
    }
    let epoch = "epoch";
    let profile = "default";
    let operator = 7;
    let provisions = 0;
    let notifications = 0;
    let retained: (() => void) | undefined;
    const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: protocol,
      authSecret: "secret", getCurrentLeaderEpoch: () => epoch, getTelegramProfile: () => profile, getAllowedUserId: () => operator,
      provisionFollowerTarget: () => { provisions += 1; return { chatId: 7, threadId: 42, slot: "A" }; },
      onFollowerRegistered() { notifications += 1; },
      async commitFollowerRegistration(_input, publish) {
        retained = publish;
        if (fault === "no-publication") return;
        if (fault === "epoch-before") epoch = "replacement";
        if (fault === "profile-before") profile = "other";
        if (fault === "operator-before") operator = 8;
        if (fault === "unknown-publication") {
          assert.throws(publish, /Publication confirmation lost/);
          publish();
          return;
        }
        publish();
        if (fault === "duplicate") publish();
        if (fault === "epoch-after") epoch = "replacement";
        if (fault === "replaced-after") registry.register({ ...registry.get("follower")!, registrationGeneration: "replacement" });
        if (fault === "metadata-after") {
          assert.ok(registry.setThreadName(registry.get("follower")!, "Updated"));
          registry.heartbeat("follower", 100);
        }
      },
    });
    const response = await handle({ kind: "follower.register", requestId: "generation", auth: "secret",
      registration: { instanceId: "follower", registrationGeneration: "generation", connectedAtMs: 1,
        cwd: "/repo", sessionId: "session", protocol } });
    assert.equal(response.kind, "bus.ack");
    if (response.kind !== "bus.ack") return;
    const success = fault === "normal" || fault === "metadata-after";
    assert.equal(response.ok, success);
    assert.equal(notifications, success ? 1 : 0);
    assert.equal(provisions, 1);
    if (fault === "unknown-publication") {
      assert.equal(publicationAttempts, 1);
      assert.equal(registry.get("follower")?.registrationGeneration, "generation");
    }
    if (["no-publication", "epoch-before", "profile-before", "operator-before"].includes(fault)) assert.equal(registry.get("follower"), undefined);
    if (fault === "replaced-after") assert.equal(registry.get("follower")?.registrationGeneration, "replacement");
    if (retained) assert.throws(retained, /no longer available/, "returned callbacks cannot borrow ended publication authority");
  });
}

for (const fault of ["normal", "epoch", "operator", "profile"] as const) {
  test(`Native bootstrap commits registry under fresh admission and snapshot transaction (${fault})`, async () => {
    await withWorkspaceRestoreFixture(async f => {
      const { store, threads, request, path, auth } = f;
      const intent = await store.commitLiveRebind(request, restoreFixtureRecipient("follower"), auth);
      assert.ok(intent);
      const finished = store.advanceLiveRebind(intent, "not-issued", auth);
      assert.ok(finished);
      const protocol = TEST_BUS_PROTOCOL_IDENTITY;
      const registry = createTelegramBusFollowerRegistry();
      let nested = false;
      const delayed = delayedWorkspaceAdmission(dirname(path), () => {}, "default", "123:test", () => nested);
      const admission = delayed.admission;
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => admission });
      const nativeRegister = registry.register;
      let publications = 0;
      registry.register = registration => {
        assert.ok(admission.read().leases.some(lease => lease.operationKind === "workspace.publish-follower-registration"));
        assert.throws(() => withTelegramFileTransaction(`${path}.transaction`, () => assert.fail("publication lock missing"),
          { attempts: 1, retryDelayMs: 0 }), /Timed out acquiring Telegram lock transaction/);
        publications += 1;
        return nativeRegister(registration);
      };
      let allowed: number | undefined;
      let epoch = "epoch";
      let profile = "default";
      let publicationAttempts = 0;
      const socketPath = `${path}.sock`;
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret", startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => allowed, instanceId: "leader", topicTargetStore: threads,
        getCurrentLeaderEpoch: () => epoch, getTelegramProfile: () => profile, getWorkspaceAdmission: () => admission,
        runWorkspaceOperation: async (input, operation) => {
          if (input.operationKind === "workspace.reconcile-follower-provision") throw new Error("Background reconciliation excluded from fixture");
          nested = input.operationKind === (fault === "normal" ? "workspace.provision-follower" : "workspace.publish-follower-registration");
          try { return await operations.run(input, async () => {
            if (input.operationKind === "workspace.publish-follower-registration") {
              publicationAttempts += 1;
              if (fault === "epoch") epoch = "replacement";
              if (fault === "operator") allowed = 8;
              if (fault === "profile") profile = "other";
            }
            return operation();
          }); } finally { nested = false; }
        },
        async callApi<TResponse>(method: string) { assert.equal(method, "sendMessage"); return {} as TResponse; },
        async callMultipart() {}, async downloadFile() {}, getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      try {
        await runtime.startPolling("ctx"); allowed = 7;
        const response = await sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 2000, envelope: {
          kind: "follower.register", requestId: "generation", auth: "secret", registration: {
            instanceId: "successor", previousInstanceId: request.owner.instanceId, profileKey: "manual:successor",
            registrationGeneration: "generation", cwd: request.binding.cwd, sessionId: request.binding.sessionId,
            target: request.target, slot: "A", connectedAtMs: 1001, protocol,
          },
        } });
        assert.equal(response?.kind, "bus.ack");
        if (response?.kind !== "bus.ack") return;
        assert.equal(response.ok, fault === "normal", response.message);
        assert.equal(publicationAttempts, 1);
        assert.equal(delayed.attempts(), 4);
        assert.equal(publications, fault === "normal" ? 1 : 0);
        assert.equal(!!registry.get("successor"), fault === "normal");
        assert.deepEqual(store.listLiveRebindings(), [finished]);
        assert.deepEqual(admission.read().leases, []);
      } finally { await runtime.stopPolling(); }
    }, "follower");
  });
}

test("Bus leader preserves a binding through follower reload handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-gap-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 900,
    updatedAtMs: 950,
    instanceId: "follower-old",
    slot: "C",
    threadName: "Cedar",
  });
  const calls: unknown[] = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getNowMs: () => 1001,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-new",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 42 },
        connectedAtMs: 1001,
      }),
      { chatId: 7, threadId: 42, slot: "C", threadName: "Cedar" },
    );
    assert.deepEqual(calls, [
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 42,
          text: "<b>📡 Instance <i>Cedar</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.equal(store.list()[0]?.instanceId, "follower-new");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Follower recovery shortcuts preserve pending evidence under exact cleanup or closed protection", async () => {
  for (const recovery of ["reconnect", "carried-target"] as const) {
    for (const protection of ["cleanup", "closed", "other-chat"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "pi-telegram-pending-follower-protection-"));
      const path = join(dir, "state.json");
      const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
      try {
        const identity = store.claimWorkspaceIdentity("/repo/workspace", "follower-a")!;
        const request = { instanceId: "follower-a", profileKey: "manual:follower-a",
          workspaceBindingKey: identity.bindingKey, workspaceCwd: identity.cwd };
        const create = createTelegramTopicTargetProvisioner({
          topicChatId: 7, store, getNowMs: () => 1000,
          resolveInitialWorkspaceDisplayTitle: () => "workspace",
          async callApi<TResponse>() { return { message_thread_id: 42 } as TResponse; },
        });
        const created = await create(request);
        if (protection === "closed") {
          store.markStaleByTarget(created.target, "closed");
          if (recovery === "reconnect") store.upsert(created.record);
        } else {
          if (recovery === "carried-target") store.markStaleByTarget(created.target, "unknown");
          store.upsertPendingCleanup({ id: "cleanup", owner: "manual-follower", instanceId: "follower-a",
            runtimeGeneration: "follower-a:1", profileKey: request.profileKey,
            target: { chatId: protection === "other-chat" ? 8 : 7, threadId: 42 }, requestedAtMs: 1001 });
        }
        await store.persist();
        const pending = store.listPendingProvisions();
        const cleanups = store.listPendingCleanups();
        const records = store.list();
        const apiCalls: string[] = [];
        const provision = createTelegramBusFollowerTargetProvisioner({
          getAllowedUserId: () => 7, topicTargetStore: store, getNowMs: () => 1002,
          getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {},
          async runWorkspaceOperation() { throw new Error("Background reconciliation excluded from fixture"); },
          async callApi<TResponse>(method: string) { apiCalls.push(method); return {} as TResponse; },
        });
        const connect = () => provision({ instanceId: "follower-a", profileKey: request.profileKey,
          cwd: identity.cwd, target: { chatId: 7, threadId: 42 }, connectedAtMs: 1002 });
        if (protection === "other-chat") {
          assert.equal((await connect())?.threadId, 42);
          assert.deepEqual(store.listPendingProvisions(), []);
        } else {
          await assert.rejects(connect(), /requires reconciliation/);
          assert.deepEqual(apiCalls, []);
          assert.deepEqual(store.list(), records);
          assert.deepEqual(store.listPendingProvisions(), pending);
          assert.equal(store.getWorkspaceBinding(identity.cwd), undefined);
          const reloaded = createTelegramTopicTargetStore({ path });
          await reloaded.load();
          assert.deepEqual(reloaded.listPendingProvisions(), pending);
        }
        assert.deepEqual(store.listPendingCleanups(), cleanups);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

for (const state of ["dead", "former-leader", "live-former-leader", "alive", "unknown", "registered", "other-session", "ambiguous", "unknown-runtime", "missing-liveness", "missing-registry"] as const) {
  test(`Cold restore-only follower reclaims the retained Thread after predecessor death (${state})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-cold-follower-"));
    const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 1000 });
    await store.load();
    const identity = createTelegramWorkspaceBindingIdentity("/repo", 1, "session")!;
    const target = { chatId: 7, threadId: 42 }, oldRuntime = state === "unknown-runtime" ? "opaque-runtime" : "424242:1000";
    store.upsertWorkspaceBinding({ ...identity, target, slot: "S", threadName: "Signal", displayTitle: "Home", updatedAtMs: 1,
      journalBindingKeys: ["retained-journal"], journalSources: [{ sessionId: "session", recipientBindingKey: "manual:stable" }], journalBindingsComplete: true });
    const wasLeader = state === "former-leader" || state === "live-former-leader";
    store.upsert({ profileKey: wasLeader ? "cwd:/repo" : "manual:stable",
      owner: wasLeader ? { kind: "leader", cwd: "/repo", instanceId: oldRuntime } : { kind: "manual-follower", instanceId: "stable" }, instanceId: oldRuntime,
      target, slot: "S", threadName: "Signal", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    if (state === "ambiguous") {
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 2, "session")!, target: { chatId: 7, threadId: 43 },
        slot: "T", threadName: "Topaz", updatedAtMs: 1 });
      store.upsert({ profileKey: "manual:other", owner: { kind: "manual-follower", instanceId: "other" }, instanceId: "424243:1000",
        target: { chatId: 7, threadId: 43 }, slot: "T", threadName: "Topaz", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    }
    await store.persist();
    const before = readFileSync(join(dir, "state.json"), "utf8"), registry = createTelegramBusFollowerRegistry();
    if (state === "registered") registry.register({ instanceId: oldRuntime, cwd: "/repo", sessionId: "session", target, connectedAtMs: 1 });
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const provision = createTelegramBusFollowerTargetProvisioner({ topicTargetStore: store, getAllowedUserId: () => 7,
      getLiveFollowers: state === "missing-registry" ? undefined : registry.list,
      isFollowerProcessAlive: state === "missing-liveness" ? undefined : (pid) => { assert.ok(pid === 424242 || pid === 424243); if (state === "unknown") throw new Error("PID metadata unavailable"); return state === "alive" || state === "live-former-leader"; },
      async callApi<TResponse>(method: string, body: Record<string, unknown>) { calls.push({ method, body }); return true as TResponse; },
      getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {}, getNowMs: () => 1000 });
    try {
      const result = await provision({ instanceId: "successor", profileKey: "manual:successor", cwd: "/repo", sessionId: state === "other-session" ? "foreign" : "session",
        connectedAtMs: 1000 }, { existingWorkspaceBindingOnly: true });
      if (state !== "dead" && state !== "former-leader") {
        assert.equal(result, undefined); assert.deepEqual(calls, []); assert.equal(readFileSync(join(dir, "state.json"), "utf8"), before);
      } else {
        assert.deepEqual(result, { ...target, slot: "S", threadName: "Signal" });
        assert.deepEqual(calls.map(call => call.method), ["sendMessage"]);
        assert.match(String(calls[0]!.body.text), /Instance <i>Home<\/i> connected/);
        assert.equal(store.list().find(record => record.target.threadId === 42)?.instanceId, "successor");
        assert.deepEqual(store.getWorkspaceBindingByTarget(target, "session")?.journalBindingKeys, ["retained-journal"]);
        assert.equal(store.getWorkspaceBindingByTarget(target, "session")?.instanceSlot, "b");
        assert.equal(store.listWorkspaceBindings().length, 1);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const peerAlive of [false, true])
test(`A listed peer whose process is ${peerAlive ? "alive" : "confirmed dead"} ${peerAlive ? "blocks" : "does not block"} same-session Thread recovery`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-listed-peer-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 1000 });
  await store.load();
  const identity = createTelegramWorkspaceBindingIdentity("/repo", 1, "session")!, target = { chatId: 7, threadId: 42 };
  store.upsertWorkspaceBinding({ ...identity, target, slot: "S", threadName: "Signal", updatedAtMs: 1 });
  store.upsert({ profileKey: "manual:stable", owner: { kind: "manual-follower", instanceId: "stable" },
    instanceId: "424242:1000", target, slot: "S", threadName: "Signal", status: "active", createdAtMs: 1, updatedAtMs: 1 });
  await store.persist();
  const provision = createTelegramBusFollowerTargetProvisioner({ topicTargetStore: store, getAllowedUserId: () => 7,
    getLiveFollowers: () => [{ instanceId: "stale-peer", pid: 424243, target, sessionId: "session",
      profileKey: "manual:peer", lastHeartbeatMs: 1000, connectedAtMs: 1000 }],
    isFollowerProcessAlive: pid => peerAlive && pid === 424243,
    async callApi<TResponse>(method: string, _body: Record<string, unknown>) {
      return (method === "createForumTopic" ? { message_thread_id: 43 } : true) as TResponse;
    },
    getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {}, getNowMs: () => 1000 });
  try {
    const result = await provision({ instanceId: "successor", profileKey: "manual:successor", cwd: "/repo",
      sessionId: "session", connectedAtMs: 1000 });
    assert.equal(store.getWorkspaceBindingByTarget(target, "session")?.sessionId, "session");
    if (peerAlive) {
      assert.notEqual(result?.threadId, 42, "A live peer keeps its Thread");
    } else {
      assert.deepEqual(result, { ...target, slot: "S", threadName: "Signal" });
      assert.equal(store.list().find(record => record.target.threadId === 42)?.instanceId, "successor");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Returning session keeps its detached tab beside a dead different-session follower", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-returning-session-")), path = join(dir, "state.json");
  const store = createTelegramTopicTargetStore({ path });
  const a = { chatId: 7, threadId: 41 }, b = { chatId: 7, threadId: 42 };
  try {
    for (const [session, target] of [["A", a], ["B", b]] as const) {
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, session)!,
        target, slot: session, threadName: session === "A" ? "Atlas" : "Briar", updatedAtMs: 1 });
    }
    store.upsert({ profileKey: "manual:B", owner: { kind: "manual-follower", instanceId: "B" },
      instanceId: "424242:1000", target: b, status: "active", slot: "B", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    assert.equal(store.adoptWorkspaceThreadBindingForSession("/repo", "B", "A", b), false);
    const observed: unknown[] = [];
    const provision = createTelegramBusFollowerTargetProvisioner({ topicTargetStore: store, getAllowedUserId: () => 7,
      getLiveFollowers: () => [], isFollowerProcessAlive: () => false, getSyncState: () => ({}), setSyncState() {},
      async callApi<T>(method: string, body: Record<string, unknown>) {
        assert.equal(method, "sendMessage"); observed.push(body.message_thread_id); return true as T;
      }, recordRuntimeEvent() {} });
    const returning = { instanceId: "777:2000", profileKey: "manual:new", cwd: "/repo", sessionId: "A", connectedAtMs: 2 };
    const restore = { existingWorkspaceBindingOnly: true };
    assert.equal(await provision({ ...returning, target: b }, restore), undefined);
    assert.deepEqual(await provision(returning, restore), { ...a, slot: "A", threadName: "Atlas" });
    assert.deepEqual(observed, [41]);
    const disk = createTelegramTopicTargetStore({ path });
    await disk.load();
    assert.deepEqual(disk.getWorkspaceBinding("/repo", "a", "A")?.target, a);
    assert.deepEqual(disk.getWorkspaceBinding("/repo", "a", "B")?.target, b);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("A new session in a folder with no live predecessor adopts the retained Thread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-session-adoption-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 1000 });
  await store.load();
  const identity = createTelegramWorkspaceBindingIdentity("/repo", 1, "session")!;
  const target = { chatId: 7, threadId: 42 };
  store.upsertWorkspaceBinding({ ...identity, target, slot: "S", threadName: "Signal", displayTitle: "Home", updatedAtMs: 1 });
  store.upsert({ profileKey: "manual:stable", owner: { kind: "manual-follower", instanceId: "stable" }, instanceId: "424242:1000",
    target, slot: "S", threadName: "Signal", status: "active", createdAtMs: 1, updatedAtMs: 1 });
  await store.persist();
  const sourceSlot = store.getWorkspaceBindingByTarget(target, "session")?.instanceSlot;
  assert.equal(sourceSlot, "b");
  let alive = true;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const provision = createTelegramBusFollowerTargetProvisioner({ topicTargetStore: store, getAllowedUserId: () => 7,
    getLiveFollowers: () => [],
    isFollowerProcessAlive: () => alive,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) { calls.push({ method, body }); return { message_thread_id: 43 } as TResponse; },
    getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {}, getNowMs: () => 1000 });
  try {
    // A live predecessor keeps its Thread; the registering session gets its own target.
    const live = await provision({ instanceId: "live-successor", profileKey: "manual:live", cwd: "/repo", sessionId: "next", connectedAtMs: 1000 });
    assert.notEqual(live?.threadId, 42);
    assert.equal(store.getWorkspaceBindingByTarget(target, "session")?.sessionId, "session");
    alive = false;
    const result = await provision({ instanceId: "successor", profileKey: "manual:successor", cwd: "/repo", sessionId: "later", connectedAtMs: 1001 });
    assert.deepEqual(result, { ...target, slot: "S", threadName: "Signal" });
    assert.equal(store.getWorkspaceBindingByTarget(target, "later")?.sessionId, "later");
    assert.equal(store.getWorkspaceBindingByTarget(target, "session"), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Bus leader restore-only provisioning does not allocate a missing Workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-restore-only-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: string[] = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      calls.push(method);
      return { message_thread_id: 42 } as TResponse;
    },
    getNowMs: () => 1000,
    getSyncState: () => ({}),
    setSyncState() {},
    recordRuntimeEvent() {},
  });
  try {
    assert.equal(
      await provision({
        instanceId: "follower-new",
        profileKey: "manual:owner-new",
        cwd: "/repo/workspace",
        connectedAtMs: 1000,
      }, { existingWorkspaceBindingOnly: true }),
      undefined,
    );
    assert.equal(
      await provision({
        instanceId: "follower-without-cwd",
        profileKey: "manual:owner-without-cwd",
        connectedAtMs: 1001,
      }, { existingWorkspaceBindingOnly: true }),
      undefined,
    );
    assert.deepEqual(calls, []);
    assert.equal(store.hasWorkspaceBinding("/repo/workspace"), false);
    assert.equal(store.listWorkspaceBindings().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader reclaims a dormant follower Thread by Workspace cwd", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-workspace-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return (method === "createForumTopic"
        ? { message_thread_id: 42 }
        : { ok: true }) as TResponse;
    },
    getNowMs: () => 1000,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    const initial = await provision({
      instanceId: "follower-old",
      profileKey: "manual:owner-old",
      cwd: "/repo/workspace",
      connectedAtMs: 1000,
    });
    assert.equal(initial?.threadId, 42);
    const workspace = store.getWorkspaceBinding("/repo/workspace");
    assert.equal(workspace?.target.threadId, 42);
    assert.equal(workspace?.threadName, initial?.threadName);
    assert.deepEqual(workspace?.journalBindingKeys, ["manual:owner-old"]);
    assert.equal(workspace?.journalBindingsComplete, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.markOfflineByInstanceId("follower-old");
    assert.equal(store.markWorkspaceBindingInactiveByTarget(initial!), true);
    await store.persist();
    calls.length = 0;

    const reopened = await provision({
      instanceId: "follower-new",
      profileKey: "manual:owner-new",
      cwd: "/repo/workspace/",
      connectedAtMs: 2000,
    }, { existingWorkspaceBindingOnly: true });
    assert.deepEqual(reopened, initial);
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    assert.equal(store.list()[0]?.instanceId, "follower-new");
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.target.threadId,
      42,
    );
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.inactiveSinceMs,
      undefined,
    );
    assert.deepEqual(
      store.getWorkspaceBinding("/repo/workspace")?.journalBindingKeys,
      ["manual:owner-old", "manual:owner-new"],
    );
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.journalBindingsComplete,
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const boundary of ["provision", "notice", "stale-notice"] as const)
test(`Follower replacement after delayed Restore validation stops ${boundary} effects`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-restore-replaced-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const target = { chatId: 7, threadId: 42 };
  const effects: string[] = [];
  let phase: string = "provision", current = true;
  const check = store.assertWorkspaceRestoreRegistration;
  store.assertWorkspaceRestoreRegistration = (...args) => {
    check(...args);
    if (phase !== boundary || !current) return;
    // Validation succeeds, then the registration is superseded before the caller resumes.
    return Promise.resolve().then(() => { queueMicrotask(() => { current = false; }); });
  };
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7, topicTargetStore: store,
    isConnectedNoticeDeferred() { phase = "notice"; return false; },
    async callApi<T>(method: string) {
      effects.push(method);
      if (method === "sendMessage" && boundary === "stale-notice") {
        phase = "stale-notice";
        throw Object.assign(new Error("Bad Request: message thread not found"), { status: 400 });
      }
      return { message_thread_id: 43 } as T;
    },
    getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {},
  });
  try {
    if (boundary === "provision") store.upsert({ profileKey: "manual:other", instanceId: "other", target,
      slot: "B", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    await assert.rejects(provision({ instanceId: "peer", profileKey: "manual:peer", target, connectedAtMs: 2 }, {}, {
      assertPending() { if (!current) throw new Error("superseded registration"); },
      afterPublication() { assert.fail("obsolete registration scheduled reconciliation"); },
    }), /superseded registration/);
    assert.deepEqual(effects, boundary === "stale-notice" ? ["sendMessage"] : []);
    assert.equal(store.list().some(row => row.instanceId === "peer"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Failed missing-slot restore leaves migration uncommitted and retries the same free letter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-missing-slot-retry-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 1000 });
  store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/occupied")!,
    target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor", updatedAtMs: 1 });
  store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/legacy")!,
    target: { chatId: 7, threadId: 42 }, threadName: "Briar", updatedAtMs: 1 });
  let failProbe = true;
  const calls: string[] = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7, topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: { maxAttempts?: number; retryRateLimit?: boolean }) {
      calls.push(`${method}:${body.message_thread_id ?? "new"}`);
      if (method === "sendMessage") probeOptions.push(options);
      if (method === "createForumTopic") throw new Error("restore-only migration must not create a Thread");
      if (failProbe) { failProbe = false; throw new Error("fixture visibility unknown"); }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {}, getNowMs: () => 1000,
  });
  const probeOptions: Array<{ maxAttempts?: number; retryRateLimit?: boolean } | undefined> = [];
  try {
    await store.persist();
    await assert.rejects(provision({ instanceId: "first", cwd: "/legacy",
      connectedAtMs: 1 }, { existingWorkspaceBindingOnly: true }), /visibility unknown/);
    assert.equal(probeOptions[0]?.maxAttempts, 1, "A rate-limited visibility probe is never slept in registration");
    assert.equal(probeOptions[0]?.retryRateLimit, false);
    assert.equal(store.getWorkspaceBinding("/legacy")?.slot, undefined);
    assert.equal(store.getWorkspaceBinding("/legacy")?.inactiveSinceMs, undefined);
    assert.equal(store.list().find((record) => record.target.threadId === 42)?.status, "probe-required");
    const restored = await provision({ instanceId: "retry", cwd: "/legacy/",
      connectedAtMs: 2 }, { existingWorkspaceBindingOnly: true });
    assert.deepEqual(restored, { chatId: 7, threadId: 42, slot: "B", threadName: "Briar" });
    assert.equal(store.getWorkspaceBinding("/legacy")?.slot, "B");
    assert.equal(store.getWorkspaceBinding("/legacy")?.bindingKey,
      createTelegramWorkspaceBindingIdentity("/legacy")?.bindingKey);
    assert.equal(store.getWorkspaceBinding("/legacy")?.inactiveSinceMs, undefined);
    assert.deepEqual(store.getWorkspaceBinding("/legacy")?.journalBindingKeys, ["manual:retry"]);
    assert.equal(store.getWorkspaceBinding("/legacy")?.journalBindingsComplete, undefined);
    const recoveredRecord = store.list().find((record) => record.target.threadId === 42);
    assert.equal(recoveredRecord?.status, "active");
    assert.equal(recoveredRecord?.instanceId, "retry");
    assert.equal(recoveredRecord?.profileKey, "manual:retry");
    assert.deepEqual(calls, ["sendMessage:42", "sendMessage:42"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader migrates a persisted manual follower record into its Workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-workspace-migration-"));
  const path = join(dir, "state.json");
  const oldStore = createTelegramTopicTargetStore({ path });
  oldStore.upsert({
    profileKey: "manual:worker-profile",
    owner: { kind: "manual-follower", instanceId: "worker-profile" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 900,
    updatedAtMs: 950,
    instanceId: "follower-old",
    slot: "C",
    threadName: "Cedar",
  });
  await oldStore.persist();

  const store = createTelegramTopicTargetStore({
    path,
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        throw new Error("legacy Workspace migration must not create a topic");
      }
      return { ok: true } as TResponse;
    },
    getNowMs: () => 1000,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-new",
        previousInstanceId: "follower-old",
        profileKey: "manual:worker-profile",
        cwd: "/repo/workspace/",
        connectedAtMs: 1000,
      }),
      { chatId: 7, threadId: 42, slot: "C", threadName: "Cedar" },
    );
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.target.threadId,
      42,
    );

    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.equal(
      restored.getWorkspaceBinding("/repo/workspace")?.threadName,
      "Cedar",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader allocates a Workspace b binding for a concurrent same-cwd follower", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-workspace-b-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  let nextThreadId = 41;
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      if (method === "createForumTopic") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { message_thread_id: ++nextThreadId } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    const [first, second, third] = await Promise.all([
      provision({
        instanceId: "follower-a",
        cwd: "/repo/workspace",
        connectedAtMs: 1000,
      }),
      provision({
        instanceId: "follower-b",
        cwd: "/repo/workspace",
        connectedAtMs: 1001,
      }),
      provision({
        instanceId: "follower-c",
        cwd: "/another/workspace",
        connectedAtMs: 1002,
      }),
    ]);
    assert.deepEqual([first?.slot, second?.slot, third?.slot], ["A", "B", "C"]);
    assert.equal(store.getWorkspaceBinding("/another/workspace")?.slot, "C");
    assert.notEqual(first?.threadId, second?.threadId);
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace", "a")?.target.threadId,
      first?.threadId,
    );
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace", "b")?.target.threadId,
      second?.threadId,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Cold same-Workspace reopen assigns dormant bindings by claim order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-workspace-reopen-order-"));
  const path = join(dir, "state.json");
  const oldStore = createTelegramTopicTargetStore({ path });
  const firstIdentity = createTelegramWorkspaceBindingIdentity("/repo/workspace");
  const secondIdentity = createTelegramWorkspaceBindingIdentity(
    "/repo/workspace",
    1,
  );
  assert.ok(firstIdentity);
  assert.ok(secondIdentity);
  oldStore.upsertWorkspaceBinding({
    ...firstIdentity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Atlas",
    slot: "A",
    updatedAtMs: 900,
  });
  oldStore.upsertWorkspaceBinding({
    ...secondIdentity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Cedar",
    slot: "C",
    updatedAtMs: 901,
  });
  await oldStore.persist();

  const store = createTelegramTopicTargetStore({ path });
  const calls: string[] = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      calls.push(method);
      if (method === "createForumTopic") {
        throw new Error("cold Workspace reopen must not create a topic");
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    const openedSecondInTheTerminal = await provision({
      instanceId: "terminal-second",
      cwd: "/repo/workspace",
      connectedAtMs: 1000,
    });
    const openedFirstInTheTerminal = await provision({
      instanceId: "terminal-first",
      cwd: "/repo/workspace",
      connectedAtMs: 1001,
    });

    assert.equal(openedSecondInTheTerminal?.threadId, 41);
    assert.equal(openedFirstInTheTerminal?.threadId, 42);
    assert.deepEqual(calls, ["sendMessage", "sendMessage"]);
    assert.equal(store.listWorkspaceBindings().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Explicit same-cwd follower provisioning leaves the active leader target untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-same-cwd-leader-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const identity = createTelegramWorkspaceBindingIdentity("/repo");
  assert.ok(identity);
  store.upsertWorkspaceBinding({
    ...identity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Atlas",
    slot: "A",
    updatedAtMs: 1000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    owner: { kind: "leader", cwd: "/repo", instanceId: "leader" },
    instanceId: "leader",
    target: { chatId: 7, threadId: 41 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    threadName: "Atlas",
    slot: "A",
  });
  const calls: Array<{ method: string; threadId: unknown }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, threadId: body.message_thread_id });
      return (method === "createForumTopic"
        ? { message_thread_id: 42 }
        : { ok: true }) as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState(state) { syncState = state; },
    recordRuntimeEvent() {},
  });
  try {
    await store.persist();
    assert.equal(await provision({
      instanceId: "startup",
      profileKey: "manual:startup",
      cwd: "/repo",
      connectedAtMs: 1001,
    }, { existingWorkspaceBindingOnly: true }), undefined);
    assert.equal(calls.length, 0);
    const result = await provision({
      instanceId: "follower",
      profileKey: "manual:follower",
      cwd: "/repo/",
      connectedAtMs: 1002,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(result?.threadId, 42);
    assert.equal(store.getWorkspaceBinding("/repo", "b")?.target.threadId, 42);
    assert.equal(store.getWorkspaceBinding("/repo")?.target.threadId, 41);
    assert.equal(store.getByProfileKey("cwd:/repo")?.instanceId, "leader");
    assert.equal(calls.some((call) => call.threadId === 41), false);
    assert.equal(calls.filter((call) => call.method === "createForumTopic").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Explicit follower connect recovers unknown creation without changing another binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-connect-recovery-"));
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path });
  const identity = createTelegramWorkspaceBindingIdentity("/other", 0, "other-session")!;
  store.upsertWorkspaceBinding({ ...identity, target: { chatId: 7, threadId: 80 }, slot: "A", updatedAtMs: 1 });
  await store.persist();
  const before = store.listWorkspaceBindings();
  let creates = 0, syncState = {};
  const events: unknown[] = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7, topicTargetStore: store, getCurrentLeaderEpoch: () => "epoch",
    async callApi<TResponse>(method: string) {
      if (method === "createForumTopic") {
        if (++creates === 1) throw new TelegramApiCommitUnknownError(method, new Error("response lost"));
        return { message_thread_id: 42 } as TResponse;
      }
      return true as TResponse;
    },
    getSyncState: () => syncState, setSyncState: value => { syncState = value; },
    recordRuntimeEvent(_category, message) { events.push(message); },
  });
  const registration = { instanceId: "follower", profileKey: "manual:stable", cwd: "/repo", sessionId: "session", connectedAtMs: Date.now() };
  try {
    await assert.rejects(provision(registration), /may have committed/);
    assert.equal(creates, 1);
    assert.equal(store.listPendingProvisions().length, 1);
    await assert.rejects(provision(registration), /unfinished Thread|remains ambiguous/);
    assert.equal(creates, 1, "Ordinary retry never repeats unknown creation");
    assert.equal(await provision(registration, { existingWorkspaceBindingOnly: true, recoverConnection: true }), undefined);
    assert.equal(creates, 1, "Restore-only cannot reset even with a conflicting caller option");
    const target = await provision(registration, { recoverConnection: true });
    assert.equal(target?.threadId, 42);
    assert.equal(creates, 2);
    assert.deepEqual(store.listWorkspaceBindings().filter(b => b.cwd === identity.cwd), before);
    assert.deepEqual(store.listPendingProvisions(), []);
    assert.ok(events.some(value => String(value).includes("Explicit connect reset")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Fresh explicit follower assignment records durable meaningful use without messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-follower-assignment-use-"));
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path });
  const assignedAt = Date.now();
  let now = assignedAt, creates = 0, syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7, topicTargetStore: store, getCurrentLeaderEpoch: () => "epoch",
    getNowMs: () => now,
    async callApi<TResponse>(method: string) {
      if (method === "createForumTopic") {
        creates++;
        return { message_thread_id: 42 } as TResponse;
      }
      return true as TResponse;
    },
    getSyncState: () => syncState, setSyncState: value => { syncState = value; }, recordRuntimeEvent() {},
  });
  const registration = { instanceId: "follower", profileKey: "manual:stable", cwd: "/repo", sessionId: "session", connectedAtMs: assignedAt };
  try {
    for (const options of [{ explicitReconnect: true }, { existingWorkspaceBindingOnly: true }, { explicitReconnect: true }]) {
      const target = await provision(registration, options);
      assert.equal(target?.threadId, 42);
      const persisted = createTelegramTopicTargetStore({ path });
      await persisted.load();
      assert.equal(persisted.getWorkspaceBinding("/repo", "a", "session")?.lastMeaningfulUseAtMs, assignedAt);
      now += 1_000;
    }
    assert.equal(creates, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Follower connect reuses a known pending Thread across runtime replacement without another create", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-follower-targeted-recovery-"));
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path });
  const identity = createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!;
  store.upsertPendingProvision({ id: "known", owner: "manual-follower", instanceId: "old",
    profileKey: "manual:stable", workspaceBindingKey: identity.bindingKey, status: "ambiguous",
    target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Boreal", startedAtMs: 1 });
  await store.persist();
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7, topicTargetStore: store, getCurrentLeaderEpoch: () => "epoch",
    async callApi<TResponse>(method: string) {
      assert.notEqual(method, "createForumTopic"); assert.notEqual(method, "deleteForumTopic");
      return true as TResponse;
    },
    getSyncState: () => syncState, setSyncState: value => { syncState = value; }, recordRuntimeEvent() {},
  });
  try {
    const target = await provision({ instanceId: "new", profileKey: "manual:stable", cwd: "/repo",
      sessionId: "session", connectedAtMs: Date.now() }, { recoverConnection: true });
    assert.equal(target?.threadId, 42); assert.equal(target?.slot, "B");
    assert.equal(store.getWorkspaceBinding("/repo", "a", "session")?.target.threadId, 42);
    assert.deepEqual(store.listPendingProvisions(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Bus leader releases a failed follower Workspace claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-workspace-fail-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  let fail = true;
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      if (method === "createForumTopic" && fail) throw new Error("offline");
      return (method === "createForumTopic"
        ? { message_thread_id: 42 }
        : { ok: true }) as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    await assert.rejects(
      provision({
        instanceId: "follower-failed",
        cwd: "/repo/workspace",
        connectedAtMs: 1000,
      }),
      /offline/u,
    );
    fail = false;
    await provision({
      instanceId: "follower-retry",
      cwd: "/repo/workspace",
      connectedAtMs: 1001,
    });
    assert.ok(store.getWorkspaceBinding("/repo/workspace", "a"));
    assert.equal(store.getWorkspaceBinding("/repo/workspace", "b"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader verifies message delivery again across an immediate follower session handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-notice-handoff-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return { message_thread_id: 42 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getNowMs: () => 1000,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    const initialTarget = await provision({
      instanceId: "follower-old",
      profileKey: "manual:owner-a",
      connectedAtMs: 1000,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      await provision({
        instanceId: "follower-new",
        previousInstanceId: "follower-old",
        profileKey: "manual:owner-a",
        target: initialTarget,
        connectedAtMs: 1001,
      }),
      initialTarget,
    );
    assert.deepEqual(calls.map((call) => call.method), [
      "createForumTopic",
      "sendMessage",
      "sendMessage",
    ]);
    assert.equal(
      calls.filter((call) => call.method === "sendMessage").length,
      2,
    );
    assert.deepEqual(calls.at(-1)?.body, calls[1]?.body);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader migrates a reloaded follower from generation to stable identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-identity-migration-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:75433:generation:1000",
    owner: {
      kind: "manual-follower",
      instanceId: "75433:generation:1000",
    },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 900,
    updatedAtMs: 950,
    instanceId: "follower-old",
    slot: "C",
    threadName: "Cedar",
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getNowMs: () => 1001,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-new",
        previousInstanceId: "follower-old",
        profileKey: "manual:75433:start:stable",
        target: { chatId: 7, threadId: 42 },
        connectedAtMs: 1001,
      }),
      { chatId: 7, threadId: 42, slot: "C", threadName: "Cedar" },
    );
    assert.deepEqual(calls, [
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 42,
          text: "<b>📡 Instance <i>Cedar</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.equal(store.list().length, 1);
    assert.equal(
      store.getByProfileKey("manual:75433:start:stable")?.instanceId,
      "follower-new",
    );
    assert.equal(
      store.getByProfileKey("manual:75433:generation:1000"),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader API proxy forwards supported methods and recovers stale non-typing targets", async () => {
  const calls: unknown[] = [];
  const recovered: unknown[] = [];
  const proxy = createTelegramBusLeaderApiProxy({
    async call(method, body, options) {
      calls.push({ kind: "call", method, body, options });
      if (method === "sendMessage") throw new Error("stale topic");
      if (method === "sendChatAction") throw new Error("stale chat action target");
      return { ok: true };
    },
    async callMultipart(
      method,
      fields,
      fieldName,
      filePath,
      fileName,
      options,
    ) {
      calls.push({
        kind: "multipart",
        method,
        fields,
        fieldName,
        filePath,
        fileName,
        options,
      });
      return { ok: true };
    },
    async downloadFile(fileId, destinationDir) {
      calls.push({ kind: "download", fileId, destinationDir });
      return "/tmp/file";
    },
    recoverStaleTargetError(apiBody, error) {
      recovered.push({ apiBody, message: (error as Error).message });
    },
  });
  await assert.rejects(
    () => proxy("call", ["sendMessage", { chat_id: 1 }, { maxAttempts: 1 }]),
    /stale topic/,
  );
  await assert.rejects(
    () => proxy("call", ["sendChatAction", { chat_id: 1, message_thread_id: 42, action: "typing" }]),
    /stale chat action target/,
  );
  await assert.rejects(
    () => proxy("call", ["sendChatAction", { chat_id: 1, message_thread_id: 42, action: "record_voice" }]),
    /stale chat action target/,
  );
  assert.deepEqual(
    await proxy("callMultipart", [
      "sendDocument",
      { chat_id: "1" },
      "document",
      "/tmp/a.txt",
      "a.txt",
      undefined,
    ]),
    { ok: true },
  );
  assert.equal(await proxy("downloadFile", ["file-id", "/tmp"]), "/tmp/file");
  assert.deepEqual(recovered, [
    { apiBody: { chat_id: 1 }, message: "stale topic" },
    { apiBody: { chat_id: 1, message_thread_id: 42, action: "record_voice" }, message: "stale chat action target" },
  ]);
  assert.deepEqual(calls, [
    {
      kind: "call",
      method: "sendMessage",
      body: { chat_id: 1 },
      options: { maxAttempts: 1 },
    },
    {
      kind: "call",
      method: "sendChatAction",
      body: { chat_id: 1, message_thread_id: 42, action: "typing" },
      options: undefined,
    },
    {
      kind: "call",
      method: "sendChatAction",
      body: { chat_id: 1, message_thread_id: 42, action: "record_voice" },
      options: undefined,
    },
    {
      kind: "multipart",
      method: "sendDocument",
      fields: { chat_id: "1" },
      fieldName: "document",
      filePath: "/tmp/a.txt",
      fileName: "a.txt",
      options: undefined,
    },
    { kind: "download", fileId: "file-id", destinationDir: "/tmp" },
  ]);
  await assert.rejects(() => proxy("unknown", []), /Unsupported/);
});

for (const fault of ["unconfirmed delete", "registration lost after intent", "epoch lost after close"] as const)
test(`Worker disconnect preserves the binding and cleanup intent: ${fault}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-disconnect-fail-"));
  const target = { chatId: fault === "epoch lost after close" ? -1007 : 7, threadId: 42 };
  const calls: string[] = [];
  let epoch: number | undefined = 1;
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!,
    target, slot: "A", threadName: "Anchor", updatedAtMs: 500,
  });
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target,
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
  });
  const disconnect = createTelegramBusFollowerDisconnectHandler({
    topicTargetStore: store,
    getCurrentLeaderEpoch: () => epoch,
    async callApi<TResponse>(method: string) {
      calls.push(method);
      if (fault === "epoch lost after close") epoch = undefined;
      if (method === "deleteForumTopic") {
        throw new Error("temporary Bot API failure");
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent: () => undefined,
  });
  try {
    await assert.rejects(
      disconnect({
        instanceId: "follower-a",
        registrationGeneration: "follower-a:1",
        connectedAtMs: 500,
        lastHeartbeatMs: 1000,
        target,
      }, () => {
        if (fault === "registration lost after intent" && store.listPendingCleanups().length)
          throw new Error("Registration replaced");
      }),
      fault === "registration lost after intent" ? /Registration replaced/ : /deletion was not confirmed/,
    );
    assert.deepEqual(calls, fault === "registration lost after intent" ? [] :
      [fault === "epoch lost after close" ? "closeForumTopic" : "deleteForumTopic"]);
    await store.load();
    assert.equal(
      store.getByProfileKey("manual:owner-a")?.status,
      "active",
    );
    assert.equal(store.listPendingCleanups()[0]?.runtimeGeneration, "follower-a:1");
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const registrationThreadName of ["workspace", "Override"]) {
test(`Confirmed-dead cleanup preserves Workspace identity despite registration name ${registrationThreadName}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-workspace-dead-reopen-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity(
    "/repo/workspace",
  );
  assert.ok(workspaceIdentity);
  store.upsert({
    profileKey: "manual:worker",
    owner: { kind: "manual-follower", instanceId: "worker" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-dead",
    threadName: "Cedar",
    slot: "C",
  });
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Cedar",
    slot: "C",
    updatedAtMs: 500,
  });
  const cleanupCalls: string[] = [];
  let syncState = {};
  const cleanup = createTelegramBusFollowerConfirmedDeadHandler({
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      cleanupCalls.push(method);
      return { ok: true } as TResponse;
    },
    getCurrentLeaderEpoch: () => 1,
    getNowMs: () => 1000,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    await cleanup({
      instanceId: "follower-dead",
      profileKey: "manual:worker",
      registrationGeneration: "dead:1",
      connectedAtMs: 500,
      lastHeartbeatMs: 900,
      target: { chatId: 7, threadId: 42 },
    });
    // Private-chat topics cannot be closed, so graceful cleanup deletes directly.
    assert.deepEqual(cleanupCalls, ["deleteForumTopic"]);
    assert.equal(store.getByProfileKey("manual:worker"), undefined);
    assert.deepEqual(store.listPendingCleanups(), []);
    assert.equal(store.listSyncObservations()[0]?.syncStatus, "deleted");
    assert.deepEqual(store.getWorkspaceBinding("/repo/workspace"), {
      ...workspaceIdentity,
      target: { chatId: 7, threadId: 42 },
      threadName: "Cedar",
      slot: "C",
      inactiveSinceMs: 1000,
      updatedAtMs: 500,
    });

    const reopenCalls: string[] = [];
    const probeEvents: unknown[] = [];
    let probeErrorExpected: boolean | undefined;
    const provision = createTelegramBusFollowerTargetProvisioner({
      getAllowedUserId: () => 7,
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
        reopenCalls.push(`${method}:${body.message_thread_id ?? "new"}`);
        if (method === "sendMessage" && body.message_thread_id === 42) {
          assert.match(String(body.text), /Cedar/);
          const error = new TelegramApiStaleTargetError(
            "Telegram API sendMessage failed: message thread not found",
            { chatId: 7, threadId: 42 },
          );
          // The probe owns this expected answer, so the generic API log must stay quiet.
          probeErrorExpected = options?.isExpectedError?.(error);
          throw error;
        }
        if (method === "createForumTopic") {
          return { message_thread_id: 43 } as TResponse;
        }
        return { ok: true } as TResponse;
      },
      getNowMs: () => 1100,
      getSyncState: () => syncState,
      setSyncState: (state) => {
        syncState = state;
      },
      recordRuntimeEvent(_category, _error, details) {
        probeEvents.push(details);
      },
    });
    assert.deepEqual(
      await provision({
        instanceId: "follower-new",
        cwd: "/repo/workspace",
        threadName: registrationThreadName,
        connectedAtMs: 1100,
      }),
      { chatId: 7, threadId: 43, slot: "C", threadName: "Cedar" },
    );
    assert.equal(probeErrorExpected, true);
    assert.ok(probeEvents.some((details) =>
      (details as { phase?: string; staleThreadId?: number; threadId?: number } | undefined)?.phase ===
        "topic-lifecycle-restore-probe-recreated" &&
      (details as { staleThreadId?: number }).staleThreadId === 42 &&
      (details as { threadId?: number }).threadId === 43));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(reopenCalls, [
      "sendMessage:42",
      "createForumTopic:new",
      "sendMessage:43",
    ]);
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.target.threadId,
      43,
    );
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace")?.inactiveSinceMs,
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

}

test("Successor leader replays durable cleanup intent before provisioning its own thread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-successor-cleanup-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "leader:old",
    owner: { kind: "leader", instanceId: "leader-old" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "leader-old",
    slot: "A",
    threadName: "Atlas",
  });
  store.upsertPendingCleanup({
    id: "cleanup:leader-old:runtime-old:7:42",
    owner: "leader",
    instanceId: "leader-old",
    runtimeGeneration: "runtime-old",
    target: { chatId: 7, threadId: 42 },
    requestedAtMs: 1000,
  });
  await store.persist();
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "leader-new",
    getCwd: () => "/repo/new",
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return { message_thread_id: 43 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getCurrentLeaderEpoch: () => 2,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    setLeaderTarget: () => undefined,
    recordRuntimeEvent: () => undefined,
  });
  try {
    await provision({ cwd: "/repo/new" });
    assert.deepEqual(
      calls.slice(0, 2).map((call) => call.method),
      ["deleteForumTopic", "createForumTopic"],
    );
    assert.deepEqual(store.listPendingCleanups(), []);
    assert.equal(store.getByProfileKey("leader:old"), undefined);
    assert.equal(store.getActiveByInstanceId("leader-new")?.target.threadId, 43);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Successor leader reuses its stable thread before cancelling superseded cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-successor-reuse-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    owner: { kind: "leader", cwd: "/repo", instanceId: "leader-old" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "leader-old",
    slot: "A",
    threadName: "Atlas",
  });
  store.upsertPendingCleanup({
    id: "cleanup:leader-old:runtime-old:7:42",
    owner: "leader",
    instanceId: "leader-old",
    runtimeGeneration: "runtime-old",
    profileKey: "cwd:/repo",
    target: { chatId: 7, threadId: 42 },
    requestedAtMs: 1000,
  });
  await store.persist();
  let leaderTarget: { target: { chatId: number; threadId?: number } } | undefined;
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "leader-new",
    getCwd: () => "/repo",
    topicTargetStore: store,
    async callApi(method: string) {
      throw new Error(`Unexpected Telegram API call: ${method}`);
    },
    getCurrentLeaderEpoch: () => 2,
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    setLeaderTarget: (target) => {
      leaderTarget = target;
    },
    recordRuntimeEvent: () => undefined,
  });
  try {
    await provision({ cwd: "/repo" });
    assert.deepEqual(leaderTarget?.target, { chatId: 7, threadId: 42 });
    assert.deepEqual(store.listPendingCleanups(), []);
    assert.equal(store.getByProfileKey("cwd:/repo")?.instanceId, "leader-new");
    assert.equal(
      store.getByProfileKey("cwd:/repo")?.lastReconcileAction,
      "leader-startup-skip-probe",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader follower target provisioner creates thread and announces connection", async () => {
  const dir = mkdtempSync(
    join(tmpdir(), "pi-telegram-bus-follower-provision-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  let provisioning = 0;
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return { message_thread_id: 12 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    onProvisioningStart: () => {
      provisioning += 1;
    },
    onProvisioningEnd: () => {
      provisioning -= 1;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    assert.deepEqual(
      await provision({ instanceId: "follower-a", cwd: "/repo",
        sessionId: "session-a", connectedAtMs: 0 }),
      { chatId: 7, threadId: 12, slot: "A", threadName: "Atlas" },
    );
    assert.equal(provisioning, 0);
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 12,
          text: "<b>📡 Instance <i>Atlas</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.deepEqual(syncState, {
      "target-bindings": {
        status: "fresh",
        updatedAtMs: 2000,
        lastReconcileAction: "follower-register",
      },
    });
    assert.equal(
      store.getWorkspaceBinding("/repo", "a", "session-a")?.target.threadId,
      12,
    );
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session-a")?.journalSources,
      [{ sessionId: "session-a", recipientBindingKey: "manual:follower-a" }]);
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session-a")?.journalBindingKeys, [],
      "Fresh session registration records its session journal, not a fictional flat recipient source");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader reconciles a stale follower record slot to its Workspace claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-slot-reconcile-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/old", 0, "session-old")!,
    target: { chatId: 7, threadId: 11 },
    slot: "P",
    updatedAtMs: 100,
  });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!,
    target: { chatId: 7, threadId: 12 },
    slot: "Q",
    updatedAtMs: 200,
  });
  store.upsert({
    profileKey: "manual:follower-a",
    owner: { kind: "manual-follower", instanceId: "follower-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 100,
    updatedAtMs: 200,
    instanceId: "follower-a",
    slot: "P",
    threadName: "Quartz",
  });
  const calls: string[] = [];
  const phases: string[] = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      calls.push(method);
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent(_category, _error, details) {
      if (typeof details?.phase === "string") phases.push(details.phase);
    },
    getNowMs: () => 1000,
  });
  const registration = {
    instanceId: "follower-a",
    profileKey: "manual:follower-a",
    cwd: "/repo",
    sessionId: "session-a",
    target: { chatId: 7, threadId: 12 },
    connectedAtMs: 1000,
  };
  try {
    assert.deepEqual(await provision(registration), {
      chatId: 7,
      threadId: 12,
      slot: "Q",
      threadName: "Quartz",
    });
    assert.equal(store.getByProfileKey("manual:follower-a")?.slot, "Q");
    assert.equal(
      store.getWorkspaceBinding("/repo", "a", "session-a")?.slot,
      "Q",
    );
    assert.equal(
      store.getWorkspaceBinding("/old", "a", "session-old")?.slot,
      "P",
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(phases, ["follower-register-slot-reconcile"]);

    assert.equal((await provision(registration))?.slot, "Q");
    assert.deepEqual(phases, ["follower-register-slot-reconcile"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const recordSlot of ["S", "T"] as const) {
for (const boundary of ["current", "binding-drift", "epoch-loss"] as const) {
for (const mode of ["manual", "cold-restore"] as const) {
  test(`Follower registration ACK uses the committed retained slot and preserves source history (${recordSlot}, ${boundary}, ${mode})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-committed-follower-slot-"));
    const path = join(dir, "state.json"), socketPath = join(dir, "bus.sock");
    const owner = createTelegramLockRuntime({ statePath: path, key: () => "default", instanceId: "leader",
      runtimeGeneration: 1, isProcessAlive: () => true });
    assert.equal(owner.acquire({ cwd: "/leader" }).ok, true);
    const consolidated = {
      captureAuthority() {
        const epoch = owner.getOwnedLeaderEpoch();
        return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
      },
      publishIfOwned: owner.publishStateSectionIfOwned!,
    };
    const storage = createTelegramConsolidatedWorkspaceStorage({ getPath: () => path, getProfile: () => "default", ...consolidated });
    const store = createTelegramTopicTargetStore({ path, consolidated,
      getNowMs: () => 1000, canPersist: () => owner.owns() });
    await store.load();
    const sourcePath = join(dir, "retained-source.json"), botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-slot-history" });
    const source = createTelegramUpdateJournalStore({ path: sourcePath, profileName: "default", botIdentity });
    source.appendBatch([{ update_id: 41 }]);
    const sourceKey = createTelegramUpdateJournalBindingKey({ path: sourcePath, profileName: "default", botIdentity });
    const sourceBytes = readFileSync(sourcePath, "utf8");
    const target = { chatId: 7, threadId: 42 }, neighborTarget = { chatId: 7, threadId: 77 };
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", mode === "cold-restore" ? 1 : 0, "session")!, target,
      slot: "S", threadName: "Signal", manualThreadName: "Home", displayTitle: "Home", updatedAtMs: 1,
      journalBindingKeys: [sourceKey], journalSources: [{ sessionId: "session", recipientBindingKey: "manual:old-source" }],
      journalBindingsComplete: true });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "other-session")!, target: neighborTarget,
      slot: "T", threadName: "Topaz", updatedAtMs: 1, journalBindingKeys: ["unrelated-source"], journalBindingsComplete: true });
    store.upsert({ profileKey: "manual:neighbor", owner: { kind: "manual-follower", instanceId: "neighbor" },
      instanceId: "neighbor-runtime", target: neighborTarget, slot: "T", threadName: "Topaz", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsert({ profileKey: "manual:stable", owner: { kind: "manual-follower", instanceId: "stable" },
      instanceId: mode === "cold-restore" ? "424242:1000" : "old-runtime", target, slot: recordSlot, threadName: "Signal", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    const neighborBinding = store.getWorkspaceBindingByTarget(neighborTarget, "other-session");
    const neighborRecord = store.getByProfileKey("manual:neighbor");
    const registry = createTelegramBusFollowerRegistry();
    const admission = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"), profileKey: "default",
      owner: { processId: process.pid, processBirthId: `${process.pid}:committed-slot` }, getProcessLiveness: () => "alive" });
    const commitRegistration = store.commitWorkspaceRestoreRegistration;
    store.commitWorkspaceRestoreRegistration = (candidate, publish) => {
      assert.ok(admission.read().leases.some(lease => lease.operationKind === "workspace.publish-follower-registration"));
      if (boundary === "binding-drift") storage.capturePublication()!(current => {
        const changed = structuredClone(current) as { workspaceBindings: Array<{ target: typeof target; slot: string }> };
        changed.workspaceBindings.find(binding => binding.target.threadId === target.threadId)!.slot = "Z";
        return { value: changed, result: true };
      });
      if (boundary === "epoch-loss") owner.release();
      commitRegistration(candidate, publish);
    };
    let allowedUserId: number | undefined;
    const calls: string[] = [], notices: string[] = [], events: Array<{ message: string; phase?: string }> = [];
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath, followerRegistry: registry, authSecret: "fixture", protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
        startPolling() {}, stopPolling() {}, isFollowerProcessAlive: pid => mode !== "cold-restore" || pid !== 424242 },
      instanceId: "leader", getTelegramProfile: () => undefined, getAllowedUserId: () => allowedUserId,
      getCurrentLeaderEpoch: owner.getOwnedLeaderEpoch, topicTargetStore: store, getWorkspaceAdmission: () => admission,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push(method);
        if (method === "sendMessage") notices.push(String(body.text));
        assert.ok(["sendMessage", "sendChatAction", "editForumTopic"].includes(method), `Reusing a retained target cannot create or delete a tab (${method})`);
        return true as TResponse;
      },
      callMultipart: async () => true, downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
      recordRuntimeEvent(_category, message, details) { events.push({ message: String(message), phase: details?.phase as string | undefined }); },
    });
    try {
      await runtime.startPolling("ctx"); allowedUserId = 7;
      assert.equal(store.getByProfileKey("manual:stable")?.instanceId, mode === "cold-restore" ? "424242:1000" : "old-runtime", "Startup must retain the source owner record");
      const response = await sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 2000, envelope: {
        kind: mode === "cold-restore" ? "follower.restoreWorkspace" : "follower.register", requestId: "new-runtime:1", auth: "fixture", registration: {
          instanceId: "new-runtime", profileKey: "manual:stable", cwd: "/repo", sessionId: "session", target,
          registrationGeneration: "new-runtime:1", protocol: TEST_BUS_PROTOCOL_IDENTITY, connectedAtMs: 1000,
        },
      } });
      assert.equal(response?.kind, "bus.ack");
      if (!response || response.kind !== "bus.ack") assert.fail("Missing registration ACK");
      if (boundary === "current") {
        assert.equal(response.ok, true, `${response.message}; ${events.map(event => event.message).join("; ")}`);
        assert.deepEqual(notices, ["<b>📡 Instance <i>Home</i> connected.</b>"]);
        assert.equal(response.requestId, "new-runtime:1");
        const acknowledged = response.result as { chatId: number; threadId: number; slot: string };
        assert.equal(acknowledged.slot, "S"); assert.equal(acknowledged.chatId, target.chatId);
        assert.equal(acknowledged.threadId, target.threadId);
        const registered = registry.get("new-runtime")!; assert.ok(registered);
        assert.equal(registered.slot, "S"); assert.equal(registered.target?.chatId, target.chatId);
        assert.equal(registered.target?.threadId, target.threadId);
        assert.equal(registered.profileKey, "manual:stable"); assert.equal(registered.sessionId, "session");
        assert.equal(registered.cwd, "/repo"); assert.equal(registered.registrationGeneration, "new-runtime:1");
        assert.equal(events.filter(event => event.phase === "follower-register-slot-reconcile").length,
          mode === "cold-restore" && recordSlot === "S" ? 0 : 1,
          "Cold restore adopts the retained claim; a mismatched owner record still requires exact reconciliation");
      } else {
        assert.equal(response.ok, false); assert.equal(registry.get("new-runtime"), undefined);
        if (boundary === "binding-drift") assert.match(response.message ?? "", /binding changed before publication/);
      }
      const canonical = createTelegramTopicTargetStore({ path, consolidated, canPersist: () => false });
      await canonical.load();
      const binding = canonical.getWorkspaceBindingByTarget(target, "session")!; assert.ok(binding);
      assert.equal(binding.instanceSlot, "b");
      assert.equal(binding.cwd, "/repo"); assert.equal(binding.sessionId, "session");
      assert.deepEqual(binding.target, target); assert.equal(binding.slot, boundary === "binding-drift" ? "Z" : "S");
      assert.equal(canonical.getByProfileKey("manual:stable")?.slot, "S");
      assert.equal(canonical.getByProfileKey("manual:stable")?.instanceId, "new-runtime");
      assert.equal(binding.manualThreadName, "Home");
      assert.deepEqual(binding.journalBindingKeys, [sourceKey], "Rekeying the same target cannot erase retained legacy journal references");
      assert.deepEqual(binding.journalSources, [{ sessionId: "session", recipientBindingKey: "manual:old-source" },
        { sessionId: "session", recipientBindingKey: "manual:stable" }]);
      assert.equal(binding.journalBindingsComplete, true);
      assert.deepEqual(canonical.getWorkspaceBindingByTarget(neighborTarget, "other-session"), neighborBinding);
      assert.deepEqual(canonical.getByProfileKey("manual:neighbor"), neighborRecord);
      assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes, "Registration cannot execute or settle retained input");
      assert.deepEqual(source.read().entries.map(entry => entry.updateId), [41]);
      assert.deepEqual(admission.read().leases, []);
    } finally {
      await runtime.stopPolling(); owner.release(); rmSync(dir, { recursive: true, force: true });
    }
  });
}
}
}

for (const scenario of ["registered", "retry", "expired"] as const)
test(`Scheduled leader sweep during follower re-key preserves the predecessor before adoption (${scenario})`, { timeout: 8000 }, async () => {
  const refusal = scenario !== "registered";
  const { createTelegramSessionFolderSweeper } = await import("../lib/recovery.ts");
  const { createTelegramJournalSourceSerialization } = await import("../lib/journal.ts");
  const { resolveTelegramSessionJournalPath, resolveTelegramTempDir } = await import("../lib/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "pt-final-registration-"));
  const path = join(dir, "state.json"), socketPath = join(dir, "bus.sock");
  const owner = createTelegramLockRuntime({ statePath: path, instanceId: "leader", isProcessAlive: () => true });
  const registry = createTelegramBusFollowerRegistry();
  const admission = createTelegramWorkspaceAdmissionLedger({ path, stateProfile: "default",
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
    owner: { processId: process.pid, processBirthId: `${process.pid}:final` }, getProcessLiveness: () => "alive" });
  const consolidated = { captureAuthority() {
    const epoch = owner.getOwnedLeaderEpoch();
    return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
  }, publishIfOwned: owner.publishStateSectionIfOwned! };
  const store = createTelegramTopicTargetStore({ path, consolidated, canPersist: owner.owns });
  const root = resolveTelegramTempDir(dir), key = "manual:peer";
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "123:test" });
  const serialize = createTelegramJournalSourceSerialization(() => join(root, "runtime", "journals.mutex.sqlite"));
  const family = (session: string) => resolveTelegramSessionJournalPath(session, key, dir);
  let now = 0;
  const sweeper = createTelegramSessionFolderSweeper({ serialize, withOwnedTransport: owner.withOwnedTransport, getNowMs: () => Date.now() + now,
    getSessionsDir: () => join(root, "sessions"), getBotIdentity: () => botIdentity, getProfileName: () => undefined,
    getKeptSessionIds: (protect, recentSinceMs) => [...store.listWorkspaceSessionIdsForSweep({ followers: registry.list(), recentSinceMs,
      protect: source => protect(resolveTelegramSessionJournalPath(source.sessionId, source.recipientBindingKey, dir)) }),
      ...registry.list().map(row => row.sessionId), "host"] });
  let allowed: number | undefined, removed: string[] | undefined, failed = false;
  const commit = store.commitWorkspaceRestoreRegistration;
  store.commitWorkspaceRestoreRegistration = (candidate, publish) => {
    if (refusal && !failed && store.getWorkspaceBindingByTarget(candidate.target, "next")) {
      failed = true;
      return withTelegramRuntimeStateTransaction(path, () => commit(candidate, publish));
    }
    return commit(candidate, publish);
  };
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, authSecret: "fixture", protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {}, stopPolling() {}, followerPruneIntervalMs: 25, getNowMs: () => Date.now() + now,
      afterFollowerPrune() {
        if (!removed && (refusal ? failed && now > 0 && !registry.list().length : registry.get("123:2")?.sessionId === "next")) removed = sweeper.sweep();
      } },
    instanceId: "leader", getTelegramProfile: () => undefined, getAllowedUserId: () => allowed,
    getCurrentLeaderEpoch: owner.getOwnedLeaderEpoch, topicTargetStore: store, getWorkspaceAdmission: () => admission,
    async callApi<T>(method: string) { return (method === "createForumTopic" ? { message_thread_id: 42 } : true) as T; },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  const register = (sessionId: string, instanceId: string) => sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 3000, envelope: {
    kind: "follower.register", requestId: `${instanceId}:${failed}`, auth: "fixture", registration: { instanceId, profileKey: key,
      ...(sessionId === "next" ? { previousInstanceId: "123:1", target: { chatId: 7, threadId: 42 } } : {}),
      cwd: "/repo", sessionId, registrationGeneration: `${instanceId}:${failed}`, protocol: TEST_BUS_PROTOCOL_IDENTITY, connectedAtMs: Date.now() + now },
  } });
  try {
    assert.ok(owner.acquire({ cwd: "/leader" }).ok);
    await store.load(); await runtime.startPolling("ctx"); allowed = 7;
    const first = await register("old", "123:1");
    assert.ok(first?.kind === "bus.ack" && first.ok, JSON.stringify(first));
    for (const id of ["old", "orphan"]) createTelegramUpdateJournalStore({ path: family(id), profileName: "default",
      botIdentity, withSourceSerialization: serialize }).appendBatch([{ update_id: 1 }]);
    const sibling = resolveTelegramSessionJournalPath("old", "manual:other", dir);
    createTelegramUpdateJournalStore({ path: sibling, profileName: "default", botIdentity,
      withSourceSerialization: serialize }).appendBatch([{ update_id: 1 }]);
    if (refusal) {
      const denied = await register("next", "123:2");
      assert.ok(denied?.kind === "bus.ack" && !denied.ok, JSON.stringify(denied));
      assert.match(denied.message ?? "", /State SQLite mutex is busy/);
      assert.ok(store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "next"));
      assert.equal(registry.get("123:2"), undefined);
      now += TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS + 1;
      await waitForCondition(() => !!removed);
      assert.ok(existsSync(family("old")), "Refused registration must leave the predecessor for a fresh attempt");
      if (scenario === "expired") {
        assert.ok(removed?.includes(sibling));
        now += 600_001;
        assert.ok(sweeper.sweep().includes(family("old")), "A refused attempt cannot protect the predecessor indefinitely");
        return;
      }
    }
    const second = await register("next", "123:2");
    assert.ok(second?.kind === "bus.ack" && second.ok, JSON.stringify(second));
    assert.deepEqual(registry.list().map(row => row.sessionId), ["next"]);
    const successor = store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "next");
    assert.ok(successor?.journalSources?.some(source => source.sessionId === "old"));
    await waitForCondition(() => !!removed);
    assert.ok(removed?.includes(family("orphan")));
    assert.ok(removed?.includes(sibling), "An unrelated family in the same folder remains disposable");
    assert.ok(existsSync(family("old")), "Scheduled sweep removed an unadopted predecessor");
    now += 600_001;
    assert.ok(!sweeper.sweep().includes(family("old")), "A live successor protects beyond the recent publication interval");
    registry.clear();
    now += 600_001;
    assert.ok(sweeper.sweep().includes(family("old")), "Historical sources alone cannot pin an unbound family");
  } finally { await runtime.stopPolling(); owner.release(); rmSync(dir, { recursive: true, force: true }); }
});

test("Busy final registration retains the provisioned Thread for a fresh authenticated attempt", { timeout: 8000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-final-registration-"));
  const path = join(dir, "state.json"), socketPath = join(dir, "bus.sock");
  const owner = createTelegramLockRuntime({ statePath: path, instanceId: "leader", isProcessAlive: () => true });
  const registry = createTelegramBusFollowerRegistry();
  const admission = createTelegramWorkspaceAdmissionLedger({ path, stateProfile: "default",
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
    owner: { processId: process.pid, processBirthId: `${process.pid}:final` }, getProcessLiveness: () => "alive" });
  const consolidated = { captureAuthority() {
    const epoch = owner.getOwnedLeaderEpoch();
    return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
  }, publishIfOwned: owner.publishStateSectionIfOwned! };
  const store = createTelegramTopicTargetStore({ path, consolidated, canPersist: owner.owns });
  const commit = store.commitWorkspaceRestoreRegistration;
  let attempts = 0, publications = 0, allowed: number | undefined;
  const effects: string[] = [];
  store.commitWorkspaceRestoreRegistration = (candidate, publish) => {
    assert.ok(candidate.bindingKey && candidate.slot);
    assert.ok(admission.read().leases.some(lease => lease.operationKind === "workspace.publish-follower-registration"));
    const run = () => commit(candidate, () => { publications++; publish(); });
    if (++attempts === 1) withTelegramRuntimeStateTransaction(path, run);
    else run();
  };
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, authSecret: "fixture", protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {}, stopPolling() {} },
    instanceId: "leader", getTelegramProfile: () => undefined, getAllowedUserId: () => allowed,
    getCurrentLeaderEpoch: owner.getOwnedLeaderEpoch, topicTargetStore: store, getWorkspaceAdmission: () => admission,
    async callApi<T>(method: string) {
      if (method !== "sendChatAction") effects.push(method);
      return (method === "createForumTopic" ? { message_thread_id: 42 } : true) as T;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  const register = (id: string) => sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 3000, envelope: {
    kind: "follower.register", requestId: id, auth: "fixture", registration: { instanceId: "peer", profileKey: "manual:peer",
      cwd: "/repo", sessionId: "session", registrationGeneration: id, protocol: TEST_BUS_PROTOCOL_IDENTITY, connectedAtMs: 1000 },
  } });
  try {
    assert.ok(owner.acquire({ cwd: "/leader" }).ok);
    await store.load(); await runtime.startPolling("ctx"); allowed = 7;
    const failed = await register("peer:1");
    assert.ok(failed?.kind === "bus.ack" && !failed.ok);
    assert.match(failed.message ?? "", /State SQLite mutex is busy/);
    assert.deepEqual([attempts, publications, registry.list().length], [1, 0, 0]);
    assert.deepEqual(admission.read().leases, []);
    assert.deepEqual(effects, ["createForumTopic"]);
    const disk = createTelegramTopicTargetStore({ path, consolidated, canPersist: () => false });
    await disk.load();
    const target = { chatId: 7, threadId: 42 };
    const retained = disk.getWorkspaceBindingByTarget(target, "session");
    assert.ok(retained?.slot);
    const fresh = await register("peer:2");
    assert.ok(fresh?.kind === "bus.ack" && fresh.ok, JSON.stringify(fresh));
    assert.deepEqual([attempts, publications, registry.list().length], [2, 1, 1]);
    assert.equal(registry.get("peer")?.registrationGeneration, "peer:2");
    assert.equal(registry.get("peer")?.slot, retained.slot);
    assert.equal(registry.get("peer")?.target?.threadId, target.threadId);
    // Same-instance reuse is not a cross-session reconnect announcement.
    assert.deepEqual(effects, ["createForumTopic"]);
    await disk.load();
    const confirmed = disk.getWorkspaceBindingByTarget(target, "session");
    assert.equal(confirmed?.bindingKey, retained.bindingKey);
    assert.equal(confirmed?.slot, retained.slot);
    assert.deepEqual(confirmed?.journalSources, retained.journalSources);
    assert.deepEqual(admission.read().leases, []);
  } finally { await runtime.stopPolling(); owner.release(); rmSync(dir, { recursive: true, force: true }); }
});

test("Bus leader replaces only the stale session-qualified follower target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-session-target-replace-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!,
    target: { chatId: 7, threadId: 12 },
    slot: "A", threadName: "Atlas", updatedAtMs: 500,
  });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/repo", 1, "session-b")!,
    target: { chatId: 7, threadId: 20 },
    slot: "B", threadName: "Beacon", updatedAtMs: 500,
  });
  await store.persist();
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      if (method === "sendMessage" && body.message_thread_id === 12) {
        throw new Error("Bad Request: TOPIC_ID_INVALID");
      }
      if (method === "createForumTopic") {
        return { message_thread_id: 13 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 1000,
  });
  try {
    assert.deepEqual(await provision({
      instanceId: "follower-a", cwd: "/repo", sessionId: "session-a",
      target: { chatId: 7, threadId: 12 }, connectedAtMs: 1000,
    }), { chatId: 7, threadId: 13, slot: "A", threadName: "Atlas" });
    assert.equal(
      store.getWorkspaceBinding("/repo", "a", "session-a")?.target.threadId,
      13,
    );
    assert.equal(
      store.getWorkspaceBinding("/repo", "b", "session-b")?.target.threadId,
      20,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader follower target provisioner transfers a live session-reload target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-reload-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: unknown[] = [];
  let syncState = {};
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
  });
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-reloaded",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 1000,
      }),
      { chatId: 7, threadId: 12, slot: "E", threadName: "Ember" },
    );
    assert.deepEqual(calls, [
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 12,
          text: "<b>📡 Instance <i>Ember</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.equal(store.list()[0]?.instanceId, "follower-reloaded");
    assert.equal(
      store.list()[0]?.lastReconcileAction,
      "follower-session-handoff",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const sameProcess of [true, false]) test(`Bus leader keeps the acknowledged Thread title across a follower session handoff (same process=${sameProcess})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-new-session-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const target = { chatId: 7, threadId: 42 };
  store.upsert({
    profileKey: "manual:100:start:1",
    owner: { kind: "manual-follower", instanceId: "100:start:1" },
    target,
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "100:1000",
    slot: "Y",
    threadName: "Yale",
  });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!,
    target,
    slot: "Y",
    threadName: "Yale",
    displayTitle: "Repo",
    updatedAtMs: 500,
  });
  await store.persist();
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        throw new Error("session handoff must not create a Thread");
      }
      return { ok: true } as TResponse;
    },
    getNowMs: () => 1000,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    const instanceId = sameProcess ? "100:2000" : "200:2000";
    const assigned = await provision({
      instanceId,
      previousInstanceId: "100:1000",
      profileKey: "manual:100:start:1",
      cwd: "/repo",
      sessionId: "session-b",
      target,
      connectedAtMs: 2000,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(assigned?.threadId, 42);
    assert.equal(assigned?.slot, "Y");
    assert.deepEqual(
      calls,
      sameProcess
        ? []
        : [
            {
              method: "sendMessage",
              body: {
                chat_id: 7,
                message_thread_id: 42,
                text: "<b>📡 Instance <i>Repo</i> connected.</b>",
                parse_mode: "HTML",
              },
            },
          ],
    );
    const binding = store.getWorkspaceBindingByTarget(target);
    assert.equal(binding?.sessionId, "session-b");
    assert.equal(binding?.slot, "Y");
    assert.equal(binding?.displayTitle, "Repo");
    assert.equal(store.getWorkspaceBindingByTarget(target, "session-a"), undefined);
    assert.equal(store.list()[0]?.instanceId, instanceId);
    assert.equal(store.list()[0]?.slot, "Y");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const exactHandoff of [false, true]) test(`Bus leader replaces a deleted follower target even when typing would succeed (exact handoff=${exactHandoff})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-stale-tab-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
  });
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "sendMessage" && body.message_thread_id === 12) {
        throw new Error("Bad Request: TOPIC_ID_INVALID");
      }
      if (method === "createForumTopic") {
        return { message_thread_id: 13 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 1000,
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-reloaded",
        ...(exactHandoff ? { previousInstanceId: "follower-a" } : {}),
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 1000,
      }),
      { chatId: 7, threadId: 13, slot: "F", threadName: "Ember" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      calls.map((call) => call.method),
      ["sendMessage", "createForumTopic", "sendMessage"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader rejects cross-session registration when visibility remains ambiguous", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-ambiguous-tab-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
  });
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (calls.length === 1) {
        throw new Error("Telegram send acknowledgement was lost");
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 1000,
  });
  try {
    await assert.rejects(
      provision({
        instanceId: "follower-reloaded",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 1000,
      }),
      /acknowledgement was lost/,
    );
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    const preserved = store.getByProfileKey("manual:owner-a");
    assert.equal(preserved?.status, "active");
    assert.equal(preserved?.instanceId, "follower-a");

    assert.deepEqual(
      await provision({
        instanceId: "follower-reloaded",
        profileKey: "manual:owner-a",
        connectedAtMs: 1100,
      }),
      { chatId: 7, threadId: 12, slot: "E", threadName: "Ember" },
    );
    assert.deepEqual(calls.map((call) => call.method), [
      "sendMessage",
      "sendMessage",
    ]);
    assert.equal(
      store.getByProfileKey("manual:owner-a")?.instanceId,
      "follower-reloaded",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader registers a confirmed retained active binding through a typed HTTP 429 visibility notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-visibility-429-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 500,
  });
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
    lastSyncObservedAtMs: 400,
    lastSyncProbeAtMs: 400,
    lastReconcileAction: "follower-register",
  });
  const originalFetch = globalThis.fetch;
  const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
  process.env.PI_TELEGRAM_NETWORK_FAMILY = "ipv4";
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({
      ok: false,
      error_code: 429,
      description: "Too Many Requests: retry after 1",
      parameters: { retry_after: 1 },
    }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
    });
  };
  const restoreFetch = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let typedRateLimitErrors = 0;
  const client = createTelegramApiClient(() => "123:fixture");
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      calls.push({ method, body });
      try {
        return await client.call<TResponse>(method, body, options);
      } catch (error) {
        assert.equal(isRetryableTelegramApiError(error), true, "Fixture must emit a typed retryable HTTP error");
        assert.equal(getTelegramApiRetryAfterMs(error), 1000, "Typed 429 must preserve retry_after");
        assert.match(error instanceof Error ? error.message : String(error), /HTTP 429/);
        typedRateLimitErrors += 1;
        throw error;
      }
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-reloaded",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        slot: "E",
        connectedAtMs: 1000,
      }),
      { chatId: 7, threadId: 12, slot: "E", threadName: "Ember" },
    );
    assert.equal(typedRateLimitErrors, 1, "The deferred notice was deferred by the exact typed HTTP 429");
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    assert.equal(calls[0]?.body.chat_id, 7);
    assert.equal(calls[0]?.body.message_thread_id, 12);
    assert.equal(requests.length, 1, "A deferred notice probe is not repeated inside its retry window");
    assert.ok(requests.every((request) => request.url.endsWith("/sendMessage")), "No new Thread was provisioned");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1, "Registration completion does not issue another probe in the background");
    assert.equal(requests.length, 1, "Registration completion does not provision or probe again");
    const records = store.list();
    assert.equal(records.length, 1, "The confirmed retained binding is reused without a duplicate record");
    const retained = records[0]!;
    assert.deepEqual(retained.target, { chatId: 7, threadId: 12 });
    assert.equal(retained.status, "active", "The failed notice grants no fresh visibility claim or downgrade");
    assert.equal(retained.slot, "E");
    assert.equal(retained.threadName, "Ember");
    assert.equal(retained.instanceId, "follower-reloaded", "Registration transfers the confirmed retained binding");
    assert.equal(retained.lastSyncObservedAtMs, 400, "The deferred notice grants no new visibility observation timestamp");
    assert.equal(retained.lastSyncProbeAtMs, 400, "The deferred notice grants no new visibility probe timestamp");
    assert.equal(retained.lastReconcileAction, "follower-register", "The deferred notice claims no recovery or notice success");
  } finally {
    restoreFetch();
    globalThis.fetch = originalFetch;
    if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["success", "duplicate", "supersession", "in-flight-429", "in-flight-unknown", "stale-successor", "stop"] as const)
test(`Bus leader deferred connected notice wake (${scenario})`, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), `pi-telegram-deferred-wake-${scenario}-`));
  const path = join(dir, "state.json");
  const socketPath = join(dir, "bus.sock");
  const target = { chatId: 7, threadId: 12 };
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => 500 });
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target,
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
    lastSyncObservedAtMs: 400,
    lastSyncProbeAtMs: 400,
    lastReconcileAction: "follower-register",
  });
  await store.persist();
  const originalFetch = globalThis.fetch;
  const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
  process.env.PI_TELEGRAM_NETWORK_FAMILY = "ipv4";
  const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
  let rateLimited = true;
  const heldWake = Promise.withResolvers<Response>();
  const holdWake = scenario === "in-flight-429" || scenario === "in-flight-unknown";
  globalThis.fetch = async (input, init) => {
    const method = String(input).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ method, body });
    if (method === "sendMessage" && requests.length === 2 && holdWake) return heldWake.promise;
    if (method === "sendMessage" && rateLimited) {
      rateLimited = false;
      return new Response(JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 1",
        parameters: { retry_after: 1 },
      }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      result: method === "sendMessage" ? { message_id: 90 } : true,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const restoreFetch = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const client = createTelegramApiClient(() => "123:fixture");
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const registry = createTelegramBusFollowerRegistry();
  const events: Array<{ phase?: string; message: string }> = [];
  let allowedUserId: number | undefined;
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: {
      socketPath,
      followerRegistry: registry,
      authSecret: "fixture",
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      followerStaleAfterMs: 1_000_000,
      followerPruneIntervalMs: 1_000_000,
      startPolling() {},
      stopPolling() {},
    },
    instanceId: "leader",
    getTelegramProfile: () => "default",
    getAllowedUserId: () => allowedUserId,
    getCurrentLeaderEpoch: () => 1,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      calls.push({ method, body });
      return client.call<TResponse>(method, body, options);
    },
    callMultipart: async () => true,
    downloadFile: async () => undefined,
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget() {},
    recordRuntimeEvent(_category, error, details) {
      events.push({
        message: error instanceof Error ? error.message : String(error),
        phase: details?.phase as string | undefined,
      });
    },
  });
  const register = (instanceId: string, generation: string) =>
    sendTelegramBusLocalEnvelope({
      socketPath,
      timeoutMs: 2000,
      envelope: {
        kind: "follower.register",
        requestId: generation,
        auth: "fixture",
        registration: {
          instanceId,
          profileKey: "manual:owner-a",
          target,
          slot: "E",
          registrationGeneration: generation,
          connectedAtMs: 1000,
          protocol: TEST_BUS_PROTOCOL_IDENTITY,
        },
      },
    });
  const flush = async () => {
    for (let index = 0; index < 10; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
  };
  let stopped = false;
  try {
    await runtime.startPolling("ctx");
    allowedUserId = 7;
    const first = await register("follower-reloaded", "follower-reloaded:1");
    assert.equal(first?.kind === "bus.ack" && first.ok, true, first?.kind === "bus.ack" ? first.message : "missing ack");
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    assert.equal(requests.length, 1, "The first visibility probe is the only request inside retry_after");

    let elapsedInsideRetryWindowMs = 0;
    if (scenario === "duplicate") {
      t.mock.timers.tick(400);
      elapsedInsideRetryWindowMs = 400;
      const again = await register("follower-reloaded", "follower-reloaded:2");
      assert.equal(again?.kind === "bus.ack" && again.ok, true);
      const third = await register("follower-reloaded", "follower-reloaded:3");
      assert.equal(third?.kind === "bus.ack" && third.ok, true);
      assert.equal(calls.length, 1, "Repeated registration inside retry_after never retries early");
    }
    if (scenario === "supersession") {
      t.mock.timers.tick(400);
      elapsedInsideRetryWindowMs = 400;
      const successor = await register("follower-b", "follower-b:1");
      assert.equal(successor?.kind === "bus.ack" && successor.ok, true);
      assert.equal(calls.length, 1, "A successor registration inside retry_after never retries early");
      assert.equal(store.getByProfileKey("manual:owner-a")?.instanceId, "follower-b");
    }
    if (scenario === "stale-successor") {
      registry.register({
        ...registry.get("follower-reloaded")!,
        registrationGeneration: "follower-reloaded:2",
      });
      const recordBefore = structuredClone(store.getByProfileKey("manual:owner-a"));
      const fileBefore = readFileSync(path, "utf8");
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(calls.length, 1, "A stale superseded registration cannot send its deferred notice");
      assert.equal(requests.length, 1);
      assert.deepEqual(store.getByProfileKey("manual:owner-a"), recordBefore);
      assert.equal(readFileSync(path, "utf8"), fileBefore, "A stale wake grants no state or visibility mutation");
      assert.ok(events.some((event) => event.phase === "connected-notice-deferred-stale"));
    }
    if (scenario === "stop") {
      const recordBefore = structuredClone(store.getByProfileKey("manual:owner-a"));
      await runtime.stopPolling();
      stopped = true;
      const fileBefore = readFileSync(path, "utf8");
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(calls.length, 1, "Stopped leader cancels its deferred wake");
      assert.equal(requests.length, 1);
      assert.deepEqual(store.getByProfileKey("manual:owner-a"), recordBefore);
      assert.equal(readFileSync(path, "utf8"), fileBefore, "Stopped wake grants no late state mutation");
    } else if (scenario !== "stale-successor") {
      t.mock.timers.tick(999 - elapsedInsideRetryWindowMs);
      await flush();
      assert.equal(calls.length, 1, "No deferred send is issued before retry_after elapses");
      assert.equal(requests.length, 1);
      t.mock.timers.tick(1);
      await flush();
      assert.deepEqual(calls.map((call) => call.method), ["sendMessage", "sendMessage"]);
      assert.equal(requests.length, 2, "Exactly one fresh authorized wake is issued at the deadline");
      assert.equal(calls[1]?.body.chat_id, 7);
      assert.equal(calls[1]?.body.message_thread_id, 12);
      if (holdWake) {
        const successor = await register("follower-b", "follower-b:1");
        assert.equal(successor?.kind === "bus.ack" && successor.ok, true);
        assert.equal(store.getByProfileKey("manual:owner-a")?.instanceId, "follower-b");
        t.mock.timers.tick(1);
        await flush();
        assert.equal(calls.length, 2, "The successor cannot send while the issued wake is unsettled");
        heldWake.resolve(scenario === "in-flight-429" ? new Response(JSON.stringify({
          ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 },
        }), { status: 429, headers: { "content-type": "application/json" } }) : new Response("", { status: 502 }));
        await flush();
        t.mock.timers.tick(2999);
        await flush();
        assert.equal(calls.length, 2, "The successor must honor the new retry window");
        t.mock.timers.tick(1);
        await flush();
        if (scenario === "in-flight-429") {
          assert.equal(requests.length, 3, "The successor gets one wake after the extended retry_after");
          assert.equal(requests[2]?.body.message_thread_id, target.threadId);
        }
      }
      const expectedAttempts = scenario === "in-flight-429" ? 3 : 2;
      t.mock.timers.tick(5000);
      await flush();
      assert.equal(calls.length, expectedAttempts, "No replay after success or unknown commit");
      assert.equal(requests.length, expectedAttempts);
    }
  } finally {
    if (!stopped) await runtime.stopPolling();
    restoreFetch();
    globalThis.fetch = originalFetch;
    if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const evidence of ["absent", "probe-required"] as const) {
  test(`Bus leader still refuses typed HTTP 429 visibility probes for ${evidence} carried target evidence`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `pi-telegram-follower-visibility-429-${evidence}-`));
    const store = createTelegramTopicTargetStore({
      path: join(dir, "state.json"),
      getNowMs: () => 1000,
    });
    if (evidence === "probe-required") {
      store.upsert({
        profileKey: "manual:owner-a",
        owner: { kind: "manual-follower", instanceId: "owner-a" },
        target: { chatId: 7, threadId: 12 },
        status: "probe-required",
        createdAtMs: 500,
        updatedAtMs: 500,
        instanceId: "follower-a",
        slot: "E",
        threadName: "Ember",
      });
    }
    const originalFetch = globalThis.fetch;
    const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    process.env.PI_TELEGRAM_NETWORK_FAMILY = "ipv4";
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 1",
        parameters: { retry_after: 1 },
      }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      });
    };
    const restoreFetch = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
    const client = createTelegramApiClient(() => "123:fixture");
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const provision = createTelegramBusFollowerTargetProvisioner({
      getAllowedUserId: () => 7,
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
        calls.push({ method, body });
        return client.call<TResponse>(method, body, options);
      },
      getSyncState: () => ({}),
      setSyncState: () => undefined,
      recordRuntimeEvent() {},
      getNowMs: () => 1000,
    });
    try {
      await assert.rejects(
        provision({
          instanceId: "follower-reloaded",
          profileKey: "manual:owner-a",
          target: { chatId: 7, threadId: 12 },
          slot: "E",
          connectedAtMs: 1000,
        }),
        (error: unknown) => {
          assert.equal(isRetryableTelegramApiError(error), true, "Refusal is attributed to the exact typed HTTP 429");
          assert.equal(getTelegramApiRetryAfterMs(error), 1000);
          assert.match(error instanceof Error ? error.message : String(error), /HTTP 429/);
          return true;
        },
      );
      assert.equal(requests.length, 1, "Refused probe is issued once without fallback or duplicate provisioning");
      assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
      const records = store.list();
      assert.equal(records.length, 1);
      assert.deepEqual(records[0]?.target, { chatId: 7, threadId: 12 });
      assert.equal(records[0]?.status, "probe-required", `${evidence} evidence stays non-routable`);
    } finally {
      restoreFetch();
      globalThis.fetch = originalFetch;
      if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
      else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("Bus leader still refuses a typed HTTP 5xx visibility notice for an active retained binding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-visibility-5xx-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 500,
  });
  store.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
    lastSyncObservedAtMs: 400,
    lastReconcileAction: "follower-register",
  });
  const originalFetch = globalThis.fetch;
  const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
  process.env.PI_TELEGRAM_NETWORK_FAMILY = "ipv4";
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({
      ok: false,
      error_code: 500,
      description: "Internal Server Error",
    }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  };
  const restoreFetch = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const client = createTelegramApiClient(() => "123:fixture");
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      calls.push({ method, body });
      return client.call<TResponse>(method, body, options);
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await assert.rejects(
      provision({
        instanceId: "follower-reloaded",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        slot: "E",
        connectedAtMs: 1000,
      }),
      (error: unknown) => {
        assert.equal(error instanceof TelegramApiCommitUnknownError, true, "5xx sendMessage remains commit-unknown, not a 429 deferral");
        assert.equal(isRetryableTelegramApiError(error), false);
        assert.equal(getTelegramApiRetryAfterMs(error), undefined);
        assert.match(error instanceof Error ? error.message : String(error), /committed before transport failed/);
        return true;
      },
    );
    assert.equal(requests.length, 1, "Refused 5xx probe is issued once without fallback or duplicate provisioning");
    assert.deepEqual(calls.map((call) => call.method), ["sendMessage"]);
    const retained = store.getByProfileKey("manual:owner-a");
    assert.deepEqual(retained?.target, { chatId: 7, threadId: 12 });
    assert.equal(retained?.status, "active");
    assert.equal(retained?.instanceId, "follower-a", "5xx refusal cannot transfer the retained binding");
    assert.equal(retained?.lastSyncObservedAtMs, 400);
    assert.equal(retained?.lastReconcileAction, "follower-register");
  } finally {
    restoreFetch();
    globalThis.fetch = originalFetch;
    if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Reloaded bus leader reuses a surviving follower's persisted target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-leader-reload-follower-"));
  const path = join(dir, "state.json");
  const previousStore = createTelegramTopicTargetStore({ path });
  previousStore.upsert({
    profileKey: "manual:owner-a",
    owner: { kind: "manual-follower", instanceId: "owner-a" },
    target: { chatId: 7, threadId: 12 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "follower-a",
    slot: "E",
    threadName: "Ember",
  });
  await previousStore.persist();
  const reloadedStore = createTelegramTopicTargetStore({ path });
  const calls: unknown[] = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: reloadedStore,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-a",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 1000,
      }),
      { chatId: 7, threadId: 12, slot: "E", threadName: "Ember" },
    );
    assert.deepEqual(calls, []);
    assert.equal(reloadedStore.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader recovers a live follower target missing from persisted state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-live-target-recovery-"));
  const path = join(dir, "state.json");
  const store = createTelegramTopicTargetStore({
    path,
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "cwd:/leader",
    owner: { kind: "leader", cwd: "/leader" },
    target: { chatId: 7, threadId: 11 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "leader-a",
    slot: "E",
    threadName: "Atlas",
  });
  store.setStatusSnapshot({
    liveRoster: {
      busFollowers: [
        {
          instanceId: "follower-e",
          target: {
            chatId: 7,
            threadId: 12,
            slot: "E",
            threadName: "Eagle",
          },
        },
      ],
    },
  });
  await store.persist();
  await store.persistStatus();
  const reloadedStore = createTelegramTopicTargetStore({
    path,
    getNowMs: () => 2000,
  });
  const calls: unknown[] = [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: reloadedStore,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-e",
        profileKey: "manual:owner-e",
        target: { chatId: 7, threadId: 12 },
        threadName: "extensions",
        connectedAtMs: 1500,
      }),
      { chatId: 7, threadId: 12, slot: "F", threadName: "Eagle" },
    );
    assert.deepEqual(
      calls.map((call) =>
        (call as { method: string; body: Record<string, unknown> }).method,
      ),
      ["sendMessage"],
    );
    const recovered = reloadedStore.getByProfileKey("manual:owner-e");
    assert.deepEqual(recovered?.target, { chatId: 7, threadId: 12 });
    assert.equal(recovered?.instanceId, "follower-e");
    assert.equal(recovered?.threadName, "Eagle");
    assert.equal(recovered?.slot, "F");
    assert.equal(recovered?.lastReconcileAction, "follower-live-target-recovery");
    assert.equal(reloadedStore.getBotState().lastSlot, "F");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader reprobes an unresolved absent carried target on targetless retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-carried-probe-retry-"));
  const path = join(dir, "state.json");
  const store = createTelegramTopicTargetStore({
    path,
    getNowMs: () => 2000,
  });
  let attempts = 0;
  const callApi = async <TResponse>() => {
    attempts += 1;
    if (attempts === 1) throw new Error("acknowledgement lost");
    return { ok: true } as TResponse;
  };
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    callApi,
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await assert.rejects(
      provision({
        instanceId: "follower-recovered",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 2000,
      }),
      /acknowledgement lost/,
    );
    assert.equal(store.list()[0]?.status, "probe-required");

    const reloadedStore = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2100,
    });
    const retryProvision = createTelegramBusFollowerTargetProvisioner({
      getAllowedUserId: () => 7,
      topicTargetStore: reloadedStore,
      callApi,
      getSyncState: () => ({}),
      setSyncState: () => undefined,
      recordRuntimeEvent() {},
      getNowMs: () => 2100,
    });
    assert.deepEqual(
      await retryProvision({
        instanceId: "follower-recovered",
        profileKey: "manual:owner-a",
        connectedAtMs: 2100,
      }),
      {
        chatId: 7,
        threadId: 12,
        slot: "A",
        threadName: undefined,
      },
    );
    assert.equal(attempts, 2);
    assert.equal(reloadedStore.list()[0]?.status, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader keeps an absent carried target provisional until visibility succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-carried-probe-pending-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  let resolveProbe: (() => void) | undefined;
  let probeStarted = false;
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>() {
      probeStarted = true;
      await new Promise<void>((resolve) => {
        resolveProbe = resolve;
      });
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    const pending = provision({
      instanceId: "follower-recovered",
      profileKey: "manual:owner-a",
      target: { chatId: 7, threadId: 12 },
      connectedAtMs: 2000,
    });
    await waitForCondition(() => probeStarted);
    assert.equal(store.list().length, 0);
    resolveProbe?.();
    assert.deepEqual(await pending, {
      chatId: 7,
      threadId: 12,
      slot: "A",
      threadName: undefined,
    });
    assert.equal(store.list()[0]?.status, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader replaces a carried target proven deleted after disconnect acknowledgement loss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-disconnect-ack-loss-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "sendMessage" && body.message_thread_id === 12) {
        throw new Error("Bad Request: TOPIC_ID_INVALID");
      }
      if (method === "createForumTopic") {
        return { message_thread_id: 13 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    assert.deepEqual(
      await provision({
        instanceId: "follower-recovered",
        profileKey: "manual:owner-a",
        target: { chatId: 7, threadId: 12 },
        connectedAtMs: 2000,
      }),
      { chatId: 7, threadId: 13, slot: "A", threadName: "Atlas" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      calls.map((call) => call.method),
      ["sendMessage", "createForumTopic", "sendMessage"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader follower target provisioner restores an existing manual follower thread", async () => {
  const dir = mkdtempSync(
    join(tmpdir(), "pi-telegram-bus-follower-stale-provision-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:follower-a",
    owner: { kind: "manual-follower", instanceId: "follower-a" },
    target: { chatId: 7, threadId: 8 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "follower-a",
    slot: "A",
    threadName: "Amber",
  });
  await store.persist();
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const events: Array<{ category: string; details?: Record<string, unknown> }> =
    [];
  let syncState = {};
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return { message_thread_id: 13 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    recordRuntimeEvent(category, _error, details) {
      events.push({ category, details });
    },
    getNowMs: () => 2000,
  });
  try {
    assert.deepEqual(
      await provision({ instanceId: "follower-a", connectedAtMs: 0 }),
      { chatId: 7, threadId: 8, slot: "A", threadName: "Amber" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, []);
    assert.deepEqual(store.getByProfileKey("manual:follower-a")?.target, {
      chatId: 7,
      threadId: 8,
    });
    assert.equal(events.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader follower target provisioner coalesces concurrent follower registrations", async () => {
  const dir = mkdtempSync(
    join(tmpdir(), "pi-telegram-bus-follower-concurrent-provision-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let createTopicResolve:
    ((value: { message_thread_id: number }) => void) | undefined;
  const provision = createTelegramBusFollowerTargetProvisioner({
    getAllowedUserId: () => 7,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return (await new Promise<{ message_thread_id: number }>((resolve) => {
          createTopicResolve = resolve;
        })) as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState: () => undefined,
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    const first = provision({ instanceId: "follower-a", connectedAtMs: 0 });
    const second = provision({ instanceId: "follower-a", connectedAtMs: 1 });
    await waitForCondition(() => createTopicResolve !== undefined);
    assert.equal(
      calls.filter((call) => call.method === "createForumTopic").length,
      1,
    );
    createTopicResolve?.({ message_thread_id: 13 });
    assert.deepEqual(await first, {
      chatId: 7,
      threadId: 13,
      slot: "A",
      threadName: "Atlas",
    });
    assert.deepEqual(await second, {
      chatId: 7,
      threadId: 13,
      slot: "A",
      threadName: "Atlas",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader visibility-probes and reclaims a dormant Workspace Thread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-workspace-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity(
    "/repo/workspace", 0, "session-a",
  );
  assert.ok(workspaceIdentity);
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Cedar",
    slot: "C",
    updatedAtMs: 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let leaderTarget: unknown;
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "leader-new",
    getCwd: (ctx: { cwd: string }) => ctx.cwd,
    getSessionId: () => "session-a",
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        throw new Error("created a duplicate Thread");
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget: (input) => {
      leaderTarget = input;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await provision({ cwd: "/repo/workspace/" });
    assert.deepEqual(leaderTarget, {
      target: { chatId: 7, threadId: 42 },
      slot: "C",
      threadName: "Cedar",
    });
    assert.deepEqual(calls, [
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 42,
          text: "<b>📡 Instance <i>Cedar</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.equal(
      store.getByProfileKey("cwd:/repo/workspace")?.instanceId,
      "leader-new",
    );
    assert.equal(store.getWorkspaceBinding("/repo/workspace"), undefined);
    assert.equal(
      store.getWorkspaceBinding("/repo/workspace", "a", "session-a")?.target.threadId,
      42,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader keeps the Workspace Thread across follower promotion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-workspace-promotion-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity("/repo");
  assert.ok(workspaceIdentity);
  store.upsert({
    profileKey: "manual:shared",
    owner: { kind: "manual-follower", instanceId: "shared" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 900,
    updatedAtMs: 1000,
    threadName: "Cedar",
    instanceId: "shared",
    slot: "C",
  });
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Cedar",
    slot: "C",
    inactiveSinceMs: 500,
    updatedAtMs: 1000,
  });
  let leaderTarget: unknown;
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "shared",
    getCwd: (ctx: { cwd: string }) => ctx.cwd,
    topicTargetStore: store,
    async callApi() {
      throw new Error("promotion must not mutate Telegram");
    },
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget: (input) => {
      leaderTarget = input;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await provision({ cwd: "/repo" });
    assert.deepEqual(leaderTarget, {
      target: { chatId: 7, threadId: 42 },
      slot: "C",
      threadName: "Cedar",
    });
    const promoted = store.getByProfileKey("cwd:/repo");
    assert.equal(promoted?.owner?.kind, "leader");
    assert.equal(promoted?.instanceId, "shared");
    assert.equal(store.getWorkspaceBinding("/repo")?.target.threadId, 42);
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Former leader reopens restore-only after follower promotion without changing Workspace display identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-promotion-reopen-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 2000 });
  for (const [cwd, instanceId, ownerKind, slot, threadName, displayTitle, threadId] of [
    ["/alpha", "old-leader", "leader", "A", "Anchor", "A", 41],
    ["/beta", "new-leader", "manual-follower", "B", "Beacon", "B", 42],
  ] as const) {
    store.upsert({ profileKey: `${ownerKind}:${instanceId}`,
      owner: ownerKind === "leader" ? { kind: ownerKind, cwd, instanceId } : { kind: ownerKind, instanceId },
      instanceId, target: { chatId: 7, threadId }, slot, threadName,
      status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd)!,
      target: { chatId: 7, threadId }, slot, threadName, displayTitle, updatedAtMs: 1 });
  }
  const calls: Array<{ method: string; threadId?: unknown }> = [];
  const callApi = async <TResponse>(method: string, body: Record<string, unknown>) => {
    calls.push({ method, threadId: body.message_thread_id });
    if (method === "createForumTopic") throw new Error("restore-only reopen must not create a Thread");
    return { ok: true } as TResponse;
  };
  try {
    await store.persist();
    store.markOfflineByInstanceId("old-leader");
    await store.persist();
    let promoted: unknown;
    const promote = createTelegramBusLeaderTargetProvisioner({
      getAllowedUserId: () => 7, instanceId: "new-leader", getCwd: (ctx: { cwd: string }) => ctx.cwd,
      topicTargetStore: store, callApi, getSyncState: () => ({}), setSyncState() {},
      setLeaderTarget(target) { promoted = target; }, recordRuntimeEvent() {}, getNowMs: () => 2000,
    });
    await promote({ cwd: "/beta" });
    assert.deepEqual(promoted, { target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon" });
    const restore = createTelegramBusFollowerTargetProvisioner({
      getAllowedUserId: () => 7, topicTargetStore: store, callApi,
      getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {}, getNowMs: () => 3000,
    });
    const reopened = await restore({ instanceId: "old-reopened", profileKey: "manual:old-reopened",
      cwd: "/alpha", connectedAtMs: 3000 }, { existingWorkspaceBindingOnly: true });
    assert.deepEqual(reopened, { chatId: 7, threadId: 41, slot: "A", threadName: "Anchor" });
    assert.deepEqual(calls, [{ method: "sendMessage", threadId: 41 }]);
    assert.deepEqual(store.listWorkspaceBindings().map((binding) => ({
      cwd: binding.cwd, target: binding.target, slot: binding.slot,
      threadName: binding.threadName, displayTitle: binding.displayTitle,
    })), [
      { cwd: "/alpha", target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor", displayTitle: "A" },
      { cwd: "/beta", target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon", displayTitle: "B" },
    ]);
    assert.equal(store.list().find((record) => record.target.threadId === 42)?.owner?.kind, "leader");
    assert.equal(store.list().find((record) => record.target.threadId === 41)?.instanceId, "old-reopened");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader replaces a dormant Workspace Thread proven stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-workspace-stale-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity("/repo");
  assert.ok(workspaceIdentity);
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Cedar",
    displayTitle: "previous-title",
    slot: "C",
    updatedAtMs: 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "leader-new",
    getCwd: (ctx: { cwd: string }) => ctx.cwd,
    resolveInitialWorkspaceDisplayTitle: () => "repo",
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "sendMessage" && body.message_thread_id === 41) {
        throw new TelegramApiStaleTargetError("topic deleted", {
          chatId: 7,
          threadId: 41,
        });
      }
      if (method === "createForumTopic") {
        return { message_thread_id: 42 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget() {},
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await provision({ cwd: "/repo" });
    assert.deepEqual(calls.map((call) => call.method), [
      "sendMessage",
      "createForumTopic",
      "sendMessage",
    ]);
    assert.equal(store.getWorkspaceBinding("/repo")?.target.threadId, 42);
    assert.equal(store.getWorkspaceBinding("/repo")?.displayTitle, "repo");
    assert.equal(store.getWorkspaceBinding("/repo")?.threadName, "Cedar");
    assert.equal(calls[1].body.name, "repo");
    assert.equal(calls[2].body.text, "<b>📡 Instance <i>repo</i> connected.</b>");
    assert.equal(store.list().some((record) => record.target.threadId === 41), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Display-mode follower creation and stale replacement acknowledge the initial title without redundant edits", async () => {
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE] });
  for (const mode of ["letters", "names", "directories"] as const) {
    for (const replacing of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "pi-telegram-initial-follower-title-"));
      const socketPath = join(dir, "bus.sock");
      const path = join(dir, "state.json");
      const store = createTelegramTopicTargetStore({ path });
      if (replacing) store.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity(
          "/repo/extensions", 0, "session-a")!,
        target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor",
        displayTitle: "previous-title", showSlotSuffix: true, updatedAtMs: 1,
      });
      let allowedUserId: number | undefined;
      const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const errors: unknown[] = [];
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: createTelegramBusFollowerRegistry(),
          protocolIdentity: protocol, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => allowedUserId, instanceId: "leader", topicTargetStore: store,
        getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => mode,
        async callApi<TResponse>(method: string, body: Record<string, unknown>) {
          calls.push({ method, body });
          if (method === "sendMessage" && body.message_thread_id === 41) {
            throw new TelegramApiStaleTargetError("topic deleted", { chatId: 7, threadId: 41 });
          }
          return (method === "createForumTopic" ? { message_thread_id: 42 } : true) as TResponse;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
        recordRuntimeEvent(_category, error) { if (error instanceof Error) errors.push(error); },
      });
      try {
        await store.persist();
        await runtime.startPolling("ctx");
        allowedUserId = 7;
        const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
          kind: "follower.register", requestId: "follower:1",
          registration: { instanceId: "follower", registrationGeneration: "follower:1",
            cwd: "/repo/extensions", sessionId: "session-a",
            threadName: "Anchor", connectedAtMs: Date.now(), protocol },
        } });
        assert.equal(response?.kind, "bus.ack");
        if (response?.kind !== "bus.ack") throw new Error("missing ACK");
        assert.equal(response.ok, true, response.message);
        const expected = mode === "letters" ? "A" : mode === "names" ? "Anchor"
          : replacing ? "extensions_a" : "extensions";
        assert.equal((response.result as { displayTitle?: string }).displayTitle, expected);
        assert.equal((response.result as { threadName?: string }).threadName, "Anchor");
        assert.equal(calls.find((call) => call.method === "createForumTopic")?.body.name, expected);
        await waitForCondition(() => calls.some((call) =>
          call.method === "sendMessage" && call.body.message_thread_id === 42));
        assert.equal(calls.find((call) => call.method === "sendMessage" &&
          call.body.message_thread_id === 42)?.body.text,
          `<b>📡 Instance <i>${expected}</i> connected.</b>`);
        assert.deepEqual(await runtime.reconcileThreadDisplay!(), { changed: 0 });
        assert.equal(calls.filter((call) => call.method === "editForumTopic").length, 0);
        const restored = createTelegramTopicTargetStore({ path });
        await restored.load();
        assert.equal(restored.getWorkspaceBinding(
          "/repo/extensions", "a", "session-a")?.displayTitle, expected);
        assert.equal(restored.getWorkspaceBinding(
          "/repo/extensions", "a", "session-a")?.threadName, "Anchor");
        assert.deepEqual(errors, []);
      } finally {
        await runtime.stopPolling();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test("Bus leader target provisioner creates thread and announces connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-provision-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 1000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let syncState = {};
  let leaderTarget: unknown;
  let provisioning = 0;
  const provision = createTelegramBusLeaderTargetProvisioner({
    getAllowedUserId: () => 7,
    instanceId: "leader-a",
    getCwd: (ctx: { cwd: string }) => ctx.cwd,
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      if (method === "createForumTopic") {
        return { message_thread_id: 11 } as TResponse;
      }
      return { ok: true } as TResponse;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    setLeaderTarget: (input) => {
      leaderTarget = input;
    },
    onProvisioningStart: () => {
      provisioning += 1;
    },
    onProvisioningEnd: () => {
      provisioning -= 1;
    },
    recordRuntimeEvent() {},
    getNowMs: () => 2000,
  });
  try {
    await provision({ cwd: "/repo" });
    assert.equal(provisioning, 0);
    assert.deepEqual(leaderTarget, {
      target: { chatId: 7, threadId: 11 },
      slot: "A",
      threadName: "Atlas",
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
      {
        method: "sendMessage",
        body: {
          chat_id: 7,
          message_thread_id: 11,
          text: "<b>📡 Instance <i>Atlas</i> connected.</b>",
          parse_mode: "HTML",
        },
      },
    ]);
    assert.deepEqual(syncState, {
      "target-bindings": {
        status: "fresh",
        updatedAtMs: 2000,
        lastReconcileAction: "leader-startup",
      },
      reservations: {
        status: "fresh",
        updatedAtMs: 2000,
        lastReconcileAction: "leader-startup",
      },
      "topic-capability": {
        status: "fresh",
        updatedAtMs: 2000,
        lastReconcileAction: "leader-startup",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader builds connected lifecycle announcements with thread name before slot", () => {
  assert.deepEqual(
    createTelegramBusInstanceLifecycleAnnouncement({
      target: { chatId: 123, threadId: 45 },
      threadName: "Cedar",
      slot: "C",
      state: "connected",
    }),
    {
      target: { chatId: 123, threadId: 45 },
      text: "<b>📡 Instance <i>Cedar</i> connected.</b>",
      parseMode: "HTML",
    },
  );
});

test("Queue target discovery returns one bounded registration without granting activity or routing", async () => {
  const identity = (capabilities: string[]) => createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities });
  const protocol = identity([TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET]);
  const handoff = identity([TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF]);
  const target = { chatId: 7, threadId: 42 };
  const request = { kind: "follower.resolveQueueTarget" as const, requestId: "lookup", auth: "secret",
    instanceId: "donor", registrationGeneration: "donor-generation", target };
  const parse = (value: unknown) => parseTelegramBusEnvelope(JSON.stringify(value));
  assert.deepEqual(parse(request), request);
  for (const change of [{ auth: "" }, { registrationGeneration: "" }, { instanceId: "a".repeat(257) },
    { target: { chatId: 7 } }, { target: { ...target, threadId: 0 } }, { target: { ...target, extra: true } },
    { target: { ...target, chatId: -7 } }, { journalPath: "/foreign" }])
    assert.equal(parse({ ...request, ...change }), undefined);
  const recipient = { instanceId: "peer", pid: 12, sessionGeneration: 3, processBirthId: "12:start",
    registrationGeneration: "peer-generation", profileKey: "manual:peer", sessionId: "session", target, protocol: handoff };
  for (const change of [{ pid: 0 }, { processBirthId: "" }, { sessionGeneration: 0 }, { sessionId: "" },
    { registrationGeneration: "a".repeat(513) }, { busSocketPath: "/foreign" }, { protocol: identity([]) }])
    assert.equal(parseTelegramBusQueueTarget({ routeProof: "a".repeat(64), ...recipient, ...change }), undefined);
  for (const mode of ["ok", "unauthorized", "unknown", "stale", "self", "missing", "target-reassigned",
    "leader-cap", "sender-cap", "peer-cap", "no-owner", "lost", "sender-replaced", "peer-replaced"]) {
    const registry = createTelegramBusFollowerRegistry();
    const donor = { instanceId: "donor", registrationGeneration: "donor-generation", connectedAtMs: 1,
      target: { chatId: 7, threadId: 41 }, protocol: mode === "sender-cap" ? handoff : protocol };
    const peer = { ...recipient, connectedAtMs: 1, cwd: "/private", busSocketPath: "/socket",
      protocol: mode === "peer-cap" ? identity([]) : handoff };
    registry.register(donor);
    registry.register(peer);
    let checks = 0;
    const handle = createTelegramBusLeaderEnvelopeHandler({ authSecret: "secret", followerRegistry: registry,
      protocolIdentity: mode === "leader-cap" ? handoff : protocol,
      captureHandoffTransport: () => mode === "no-owner" ? undefined : () => {
        if (++checks === 2) {
          if (mode === "sender-replaced") registry.register(donor);
          if (mode === "peer-replaced") registry.register(peer);
          if (mode === "target-reassigned") registry.register({ ...peer, instanceId: "another", profileKey: "manual:another" });
          if (mode === "lost") return false;
        }
        return true;
      },
      verifyHandoffSource: () => assert.fail("Lookup must not inspect journal custody"),
      routeQueueHandoff: () => assert.fail("Lookup must not stage work"),
    });
    const ack = await handle({ ...request, auth: mode === "unauthorized" ? "wrong" : request.auth,
      instanceId: mode === "unknown" ? "other" : request.instanceId,
      registrationGeneration: mode === "stale" ? "old" : request.registrationGeneration,
      target: mode === "self" ? donor.target : mode === "missing" ? { ...target, chatId: 8 } : target });
    assert.ok(ack.kind === "bus.ack");
    assert.equal(ack.ok, mode === "ok", mode);
    if (mode === "ok") {
      const parsed = parseTelegramBusQueueTarget(ack.result);
      assert.ok(parsed);
      assert.deepEqual(ack.result, { ...recipient, routeProof: parsed.routeProof });
    } else assert.equal(ack.result, undefined, mode);
    assert.equal(registry.get("donor")?.lastHeartbeatMs, 1, mode);
  }
});

test("Bus leader routes authenticated queue handoff between exact follower generations", async () => {
  const registry = createTelegramBusFollowerRegistry();
  const routed: unknown[] = [];
  let now = 1000, proven = true;
  const identity = { pid: 101, processBirthId: "101:start:donor", sessionGeneration: 1 };
  registry.register({
    ...identity, instanceId: "donor",
    registrationGeneration: "donor-generation",
    protocol: TEST_BUS_PROTOCOL_IDENTITY,
    connectedAtMs: 1,
  });
  registry.register({
    instanceId: "recipient",
    registrationGeneration: "recipient-generation",
    protocol: TEST_BUS_PROTOCOL_IDENTITY,
    connectedAtMs: 1,
  });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    authSecret: "secret",
    getNowMs: () => ++now,
    verifyHandoffSource: donor => proven && donor.instanceId === "donor",
    routeQueueHandoff(follower, envelope) {
      assert.equal(follower.lastHeartbeatMs, 1001);
      routed.push({ follower, envelope });
      return { status: "staged", receiptId: "receipt-1", sourceUpdateIds: [1] };
    },
  });
  const payload = {
    kind: "prompt" as const,
    chatId: 7,
    replyToMessageId: 10,
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    statusSummary: "handoff",
    admissionReceipts: [
      {
        queueKind: "prompt" as const,
        receiptId: "receipt-1",
        sourceUpdateIds: [1],
      },
    ],
    sourceMessageIds: [10],
    queuedAttachments: [],
    content: [{ type: "text" as const, text: "handoff prompt" }],
    historyText: "handoff",
  };
  const envelope = {
    kind: "follower.offerQueueHandoff" as const,
    requestId: "handoff:1",
    auth: "secret",
    instanceId: "donor",
    registrationGeneration: "donor-generation",
    recipientInstanceId: "recipient",
    recipientRegistrationGeneration: "recipient-generation",
    donorProcessId: 101,
    donorProcessBirthId: "101:start:donor",
    donorSessionGeneration: 1,
    donorAcquisitionId: "donor-acquisition",
    donorAcquiredAtMs: 1000,
    handoffToken: "x".repeat(32),
    payload,
    sentAtMs: 2000,
  };
  assert.deepEqual(await handleEnvelope(envelope), {
    kind: "bus.ack",
    requestId: "handoff:1",
    ok: true,
    result: { status: "staged", receiptId: "receipt-1", sourceUpdateIds: [1] },
  });
  assert.equal(routed.length, 1);
  assert.equal((routed[0] as { follower: { instanceId: string } }).follower.instanceId, "donor");
  assert.equal(registry.get("donor")?.lastHeartbeatMs, 1001);
  assert.equal(registry.get("recipient")?.lastHeartbeatMs, 1);
  assert.deepEqual(
    await handleEnvelope({
      ...envelope,
      requestId: "handoff:2",
      registrationGeneration: "stale",
    }),
    {
      kind: "bus.ack",
      requestId: "handoff:2",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.deepEqual(
    await handleEnvelope({
      ...envelope,
      requestId: "handoff:3",
      recipientRegistrationGeneration: "stale",
    }),
    {
      kind: "bus.ack",
      requestId: "handoff:3",
      ok: false,
      message: "Stale Telegram queue handoff recipient registration generation.",
    },
  );
  assert.equal(routed.length, 1);
  assert.equal(registry.get("donor")?.lastHeartbeatMs, 1002, "Only the current sender is counted, even if its recipient is stale");
  assert.equal(registry.get("recipient")?.lastHeartbeatMs, 1);
  for (const change of [{ donorProcessId: 102 }, { donorProcessBirthId: "101:other" }, { donorSessionGeneration: 2 }]) {
    const reply = await handleEnvelope({ ...envelope, ...change });
    assert.ok(reply.kind === "bus.ack" && !reply.ok);
    assert.equal(registry.get("donor")?.lastHeartbeatMs, 1002);
  }
  for (const role of ["donor", "recipient", "missing", "same"]) {
    const peers = createTelegramBusFollowerRegistry();
    const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
      capabilities: [TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET] });
    const target = { chatId: 7, threadId: 42 };
    peers.register({ ...registry.get("donor")!, protocol });
    peers.register({ ...registry.get("recipient")!, target, profileKey: "manual:recipient", sessionId: "session",
      pid: 202, processBirthId: "202:start", sessionGeneration: 2, protocol });
    let verified = 0, forwarded = 0;
    const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: peers, authSecret: "secret",
      protocolIdentity: protocol, captureHandoffTransport: () => () => true,
      verifyHandoffSource() { verified++; return true; }, routeQueueHandoff() { forwarded++; } });
    const lookup = await handle({ kind: "follower.resolveQueueTarget", requestId: "lookup", auth: "secret",
      instanceId: "donor", registrationGeneration: "donor-generation", target });
    assert.ok(lookup.kind === "bus.ack" && lookup.ok);
    const candidate = parseTelegramBusQueueTarget(lookup.result)!;
    if (role === "donor" || role === "recipient") peers.register(peers.get(role)!);
    const reply = await handle({ ...envelope, payload: { ...payload, target },
      routeProof: role === "missing" ? undefined : candidate.routeProof });
    assert.ok(reply.kind === "bus.ack");
    assert.deepEqual([reply.ok, verified, forwarded], role === "same" ? [true, 1, 1] : [false, 0, 0], role);
  }
  proven = false;
  const refused = await handleEnvelope(envelope);
  assert.ok(refused.kind === "bus.ack" && !refused.ok);
  assert.equal(routed.length, 1);
  for (const role of ["donor", "recipient", "transport"]) {
    for (const phase of ["verify", "forward"]) {
      let live = true, forwards = 0;
      const replace = () => {
        if (role === "transport") live = false;
        else registry.register(registry.get(role)!); // Same generation, different lifetime.
      };
      const handler = createTelegramBusLeaderEnvelopeHandler({
        followerRegistry: registry, authSecret: "secret", captureHandoffTransport: () => () => live,
        verifyHandoffSource() { if (phase === "verify") replace(); return true; },
        async routeQueueHandoff() { forwards++; await Promise.resolve(); replace(); return { status: "staged" }; },
      });
      await assert.rejects(async () => handler(envelope), /forwarding authority changed/);
      assert.equal(forwards, phase === "verify" ? 0 : 1);
    }
  }
  const steerProtocol = createTelegramBusProtocolIdentity({ runtimeBuild: "steer", capabilities: [TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_QUEUE_STEER] });
  for (const missing of ["leader", "donor", "recipient", "none"] as const) {
    const peers = createTelegramBusFollowerRegistry();
    peers.register({ ...identity, instanceId: "donor", registrationGeneration: "donor-generation", connectedAtMs: 1,
      protocol: missing === "donor" ? TEST_BUS_PROTOCOL_IDENTITY : steerProtocol });
    peers.register({ instanceId: "recipient", registrationGeneration: "recipient-generation", connectedAtMs: 1,
      protocol: missing === "recipient" ? TEST_BUS_PROTOCOL_IDENTITY : steerProtocol });
    let stages = 0;
    const handler = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: peers, authSecret: "secret",
      protocolIdentity: missing === "leader" ? TEST_BUS_PROTOCOL_IDENTITY : steerProtocol,
      verifyHandoffSource: () => true,
      routeQueueHandoff: () => { stages += 1; return { status: "staged", receiptId: "receipt-1", sourceUpdateIds: [1] }; },
    });
    const result = await handler({ ...envelope, payload: { ...payload, queueLane: "steer" } });
    assert.equal(result.kind === "bus.ack" && result.ok, missing === "none");
    assert.equal(stages, missing === "none" ? 1 : 0, "Every participant must support Steer before forwarding");
  }
});

test("Heartbeat election slots include registered peers but exclude the current Worker host", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "host", connectedAtMs: 1000, registrationGeneration: "host:1",
    slot: "A", protocol: TEST_BUS_PROTOCOL_IDENTITY });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    leaderInstanceId: "host",
    followerRegistry: registry,
    getNowMs: () => 2000,
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-a:1",
      registration: {
        instanceId: "inst-a",
        cwd: "/repo",
        sessionId: "session-a",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:1",
        slot: "C",
      },
    }),
    { kind: "bus.ack", requestId: "inst-a:1", ok: true },
  );
  assert.deepEqual(registry.get("inst-a"), {
    instanceId: "inst-a",
    cwd: "/repo",
    connectedAtMs: 2000,
    lastHeartbeatMs: 2000,
    registrationIncarnation: registry.get("inst-a")?.registrationIncarnation,
    registrationGeneration: "inst-a:1",
    protocol: TEST_BUS_PROTOCOL_IDENTITY,
    sessionId: "session-a",
    target: undefined,
    slot: "C",
  });
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.heartbeat",
      requestId: "inst-a:2",
      instanceId: "inst-a",
      registrationGeneration: "inst-a:1",
      sentAtMs: 1500,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:2",
      ok: true,
      result: { eligibleElectionSlots: ["C"] },
    },
  );
  assert.equal(registry.get("inst-a")?.lastHeartbeatMs, 2000);
});

test("Bus leader generation-fences and commits follower Workspace Thread rename", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 1000,
    registrationGeneration: "inst-a:1",
    target: { chatId: 7, threadId: 42 },
    threadName: "Atlas",
    protocol: TEST_BUS_PROTOCOL_IDENTITY,
  });
  const renames: string[] = [];
  let now = 2000;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getNowMs: () => ++now,
    renameFollowerThread: async (follower, threadName) => {
      assert.equal(follower.lastHeartbeatMs, 2001);
      renames.push(threadName);
      return { threadName };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.renameThread",
      requestId: "inst-a:2",
      instanceId: "inst-a",
      registrationGeneration: "inst-a:1",
      target: { chatId: 7, threadId: 42 },
      threadName: "Navigator",
      sentAtMs: 2000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:2",
      ok: true,
      result: { threadName: "Navigator" },
    },
  );
  assert.equal(registry.get("inst-a")?.threadName, "Navigator");
  assert.equal(now, 2001);
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.renameThread",
      requestId: "inst-a:wrong-target",
      instanceId: "inst-a",
      registrationGeneration: "inst-a:1",
      target: { chatId: 7, threadId: 99 },
      threadName: "WrongTarget",
      sentAtMs: 2001,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:wrong-target",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.deepEqual(renames, ["Navigator"]);
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.renameThread",
      requestId: "inst-a:3",
      instanceId: "inst-a",
      registrationGeneration: "stale",
      target: { chatId: 7, threadId: 42 },
      threadName: "Voyager",
      sentAtMs: 2001,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:3",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.deepEqual(renames, ["Navigator"]);
});

for (const mode of ["once", "twice", "changed", "withdrawn", "unverified"] as const)
test(`Final Workspace reader proof after registration publication (${mode})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  let published = false, publications = 0, reads = 0, epoch = 1;
  const handle = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry, getCurrentLeaderEpoch: () => epoch,
    onFollowerRegistered() { publications++; published = true; },
    getRequiredWorkspaceReaderCapabilities() {
      if (!published) return [];
      if (++reads === 1 || mode === "twice") {
        if (mode === "withdrawn") epoch++;
        throw new TelegramRuntimeStateError("invalid", "Interrupted reader observation", {
          readCondition: mode === "unverified" ? "post-read-ctime-mismatch" : "post-read-inode-mismatch",
        });
      }
      return mode === "changed" ? ["unsupported-reader"] : [];
    },
  });
  const ack = await handle({ kind: "follower.register", requestId: "reader:1", registration: {
    instanceId: "reader", registrationGeneration: "reader:1", connectedAtMs: 1000,
  } });
  assert.equal(ack.kind === "bus.ack" && ack.ok, mode === "once");
  assert.equal(publications, 1);
  assert.equal(reads, mode === "withdrawn" || mode === "unverified" ? 1 : 2);
});

for (const mode of ["before", "during-provision", "supported", "leader-only-reader"] as const) {
  test(`Shared pre-dispatch evidence fences incompatible follower readers (${mode})`, async () => {
    const registry = createTelegramBusFollowerRegistry();
    let needed = mode !== "during-provision", provisions = 0;
    const protocolIdentity = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [
      ...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND,
    ] });
    const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity,
      getRequiredWorkspaceReaderCapabilities: () => needed ? [TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND] : [],
      async provisionFollowerTarget() { provisions++; needed = true; return undefined; },
    });
    const reply = await handle({ kind: "follower.register", requestId: "reader:1", registration: {
      instanceId: "reader", registrationGeneration: "reader:1", connectedAtMs: 1000,
      protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [
        ...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
        ...(mode === "supported" ? [TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND] : mode === "leader-only-reader" ? ["live-rebind-pre-dispatch-reader-v1"] : []),
      ] }),
    } });
    assert.equal(reply.kind === "bus.ack" && reply.ok, mode === "supported");
    assert.equal(registry.list().length, mode === "supported" ? 1 : 0);
    assert.equal(provisions, mode === "before" || mode === "leader-only-reader" ? 0 : 1);
  });
}

for (const artifact of ["source", "compiled"] as const) for (const kind of ["follower.register", "follower.restoreWorkspace"] as const) for (const codec of ["v1", "v2"] as const)
for (const mode of ["legacy-empty", "supported", "missing-remote", "missing-local", "during-admission", "during-provision", "during-publication", "combined-missing-pre", "combined-missing-orphan", "read-error"] as const)
test(`State-derived Workspace reader requirements fence registration (${artifact}/${kind}/${codec}/${mode})`, async () => {
  const M = artifact === "source" ? { createTelegramBusLeaderEnvelopeHandler: createRawTelegramBusLeaderEnvelopeHandler } : await import("../dist/lib/bus-leader.js");
  const orphan = codec === "v1" ? TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER : TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER, pre = TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND;
  const base = [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION, TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
    ...(codec === "v2" ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER] : [])];
  const local = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [...base, pre, ...(mode === "missing-local" ? [] : [orphan])] });
  const remote = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [...base,
    ...(["supported", "missing-local", "combined-missing-pre"].includes(mode) ? [orphan] : []),
    ...(["supported", "combined-missing-orphan"].includes(mode) ? [pre] : []),
  ] });
  let required: string[] = ["legacy-empty", "during-admission", "during-provision", "during-publication"].includes(mode) ? [] :
    mode.startsWith("combined-") ? [orphan, pre] : [orphan];
  let provisions = 0, publications = 0, observations = 0;
  const registry = createTelegramBusFollowerRegistry();
  const handle = M.createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: local,
    getRequiredWorkspaceReaderCapabilities() { observations++; if (mode === "read-error") throw new Error("Unreadable Workspace reader evidence"); return required; },
    runWorkspaceAdmission(_input, operation) { if (mode === "during-admission") required = [orphan]; return operation(); },
    async provisionFollowerTarget() { provisions++; if (mode === "during-provision") required = [orphan]; return { chatId: 7, threadId: 42, slot: "B" }; },
    async commitFollowerRegistration(_input, publish) { publications++; if (mode === "during-publication") required = [orphan]; publish(); },
  });
  const envelope = { kind, requestId: "reader:1", registration: { instanceId: "reader", registrationGeneration: "reader:1", connectedAtMs: 1000, protocol: remote } };
  if (mode === "read-error") await assert.rejects(async () => handle(envelope), /Unreadable Workspace reader evidence/u);
  else {
    const ack = await handle(envelope), accepted = mode === "legacy-empty" || mode === "supported";
    assert.equal(ack.kind === "bus.ack" && ack.ok, accepted);
    assert.equal(registry.list().length, accepted ? 1 : 0, "An incompatible reader never acquires live routing authority");
    assert.equal(provisions, accepted || mode === "during-provision" || mode === "during-publication" ? 1 : 0);
    assert.equal(publications, accepted || mode === "during-publication" ? 1 : 0);
  }
  assert.ok(observations > 0, "The compiled handler must actually consume the state-derived contract");
  if (mode === "read-error") { assert.equal(provisions, 0); assert.deepEqual(registry.list(), []); }
});

for (const artifact of ["source", "compiled"] as const)
test(`Native leader assembly carries cold orphan codec requirements into authenticated registration (${artifact})`, async () => {
  const createAssembly = (artifact === "source" ? createTelegramBusLeaderRuntimeAssembly : (await import("../dist/lib/bus-leader.js")).createTelegramBusLeaderRuntimeAssembly) as typeof createTelegramBusLeaderRuntimeAssembly;
  await withWorkspaceRestoreFixture(async ({ store, threads, auth, path }) => {
    const target = { chatId: 7, threadId: 55 }, input = { journalBindingKey: "orphan-source", updateIds: [300] };
    assert.ok(store.registerCancelledOrphanThread(input, target, "a".repeat(32), { ...auth, sessionGeneration: 1 }, id => ({
      journalBindingKey: input.journalBindingKey, updateId: id, operatorAuthorityId: "telegram-owner:7", retainedPath: join(dirname(path), "original.json"),
      originalTarget: { ...target, messageId: 11, sourceSha256: "a".repeat(64) },
    })));
    const before = readFileSync(path, "utf8"), protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build",
      capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION, TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER] });
    const registry = createTelegramBusFollowerRegistry(), socketPath = `${path}.sock`;
    let allowed: number | undefined, apiCalls = 0, observations = 0;
    const cold = createTelegramTopicTargetStore({ path });
    const runtime = createAssembly({
      runtime: { socketPath, followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret", startPolling() {}, stopPolling() {},
        getRequiredWorkspaceReaderCapabilities() { observations++; return cold.getWorkspaceReaderRequirements().cancelledOrphanIntent ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER] : []; } },
      getAllowedUserId: () => allowed, instanceId: "leader", topicTargetStore: threads,
      getCurrentLeaderEpoch: () => "epoch", getTelegramProfile: () => "default",
      async callApi<TResponse>(): Promise<TResponse> { apiCalls++; throw new Error("No Bot API issuance is permitted"); },
      async callMultipart() {}, async downloadFile() {}, getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
    });
    try {
      await runtime.startPolling("ctx"); allowed = 7;
      const ack = await sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 2000, envelope: { kind: "follower.register", requestId: "old-reader", auth: "secret",
        registration: { instanceId: "old-reader", registrationGeneration: "old-reader:1", connectedAtMs: 1000,
          protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }) } } });
      assert.ok(ack); assert.equal(ack.kind, "bus.ack");
      if (ack.kind !== "bus.ack") assert.fail("Expected correlated native ACK");
      assert.equal(ack.requestId, "old-reader"); assert.equal(ack.ok, false); assert.equal(ack.error?.code, "incompatible-protocol");
      assert.ok(observations > 0); assert.equal(apiCalls, 0); assert.deepEqual(registry.list(), []);
      assert.equal(readFileSync(path, "utf8"), before, "Reader negotiation never resets, migrates or repairs the retained Workspace state");
    } finally { await runtime.stopPolling(); }
  });
});

test("Explicit connect recovery refuses missing negotiated capability before provisioning", async () => {
  let provisions = 0;
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "no-recovery",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] });
  const handler = createRawTelegramBusLeaderEnvelopeHandler({
    followerRegistry: createTelegramBusFollowerRegistry(), protocolIdentity: protocol,
    provisionFollowerTarget() { provisions++; return { chatId: 7, threadId: 42 }; },
  });
  const ack = await handler({ kind: "follower.register", requestId: "recovery", recoverConnection: true,
    registration: { instanceId: "follower", registrationGeneration: "recovery", protocol, connectedAtMs: Date.now() } });
  assert.equal(ack.kind === "bus.ack" && ack.ok, false);
  assert.equal(provisions, 0);
});

test("Bus leader rejects incompatible protocol before follower provisioning", async () => {
  const registry = createTelegramBusFollowerRegistry();
  const protocolIdentity = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.27.12",
    capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  });
  let provisions = 0;
  const handleEnvelope = createRawTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    protocolIdentity,
    provisionFollowerTarget: () => {
      provisions += 1;
      return { chatId: 7, threadId: 42, slot: "A" };
    },
  });

  const missing = await handleEnvelope({
    kind: "follower.register",
    requestId: "missing:1",
    registration: {
      instanceId: "missing",
      registrationGeneration: "missing:1",
      connectedAtMs: 1000,
    },
  });
  assert.deepEqual(missing, {
    kind: "bus.ack",
    requestId: "missing:1",
    ok: false,
    protocol: protocolIdentity,
    error: { code: "incompatible-protocol" },
    message: "Incompatible Telegram bus protocol: missing-identity.",
  });

  const mismatched = await handleEnvelope({
    kind: "follower.register",
    requestId: "future:1",
    registration: {
      instanceId: "future",
      registrationGeneration: "future:1",
      protocol: {
        protocolVersion: protocolIdentity.protocolVersion + 1,
        runtimeBuild: "future",
        capabilities: [],
      },
      connectedAtMs: 1000,
    },
  });
  assert.equal(
    mismatched.kind === "bus.ack" ? mismatched.ok : true,
    false,
  );
  assert.equal(registry.list().length, 0);
  assert.equal(provisions, 0);

  const probe = await handleEnvelope({ kind: "bus.probe", requestId: "probe:1" });
  assert.deepEqual(probe, { kind: "bus.ack", requestId: "probe:1", ok: true, protocol: protocolIdentity },
    "A liveness probe is answered without registration");
  assert.equal(registry.list().length, 0);
  assert.equal(provisions, 0);

  const missingCapability = await handleEnvelope({
    kind: "follower.register",
    requestId: "legacy:1",
    registration: {
      instanceId: "legacy",
      registrationGeneration: "legacy:1",
      protocol: createTelegramBusProtocolIdentity({
        runtimeBuild: "0.28.0",
      }),
      connectedAtMs: 1000,
    },
  });
  assert.equal(
    missingCapability.kind === "bus.ack"
      ? missingCapability.message
      : undefined,
    "Incompatible Telegram bus protocol: missing-capability.",
  );
  assert.equal(registry.list().length, 0);
  assert.equal(provisions, 0);

  const compatible = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.28.1",
    capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  });
  const accepted = await handleEnvelope({
    kind: "follower.register",
    requestId: "compatible:1",
    registration: {
      instanceId: "compatible",
      registrationGeneration: "compatible:1",
      protocol: compatible,
      connectedAtMs: 1000,
    },
  });
  assert.equal(accepted.kind === "bus.ack" && accepted.ok, true);
  assert.deepEqual(
    accepted.kind === "bus.ack" ? accepted.protocol : undefined,
    protocolIdentity,
  );
  assert.deepEqual(registry.get("compatible")?.protocol, compatible);
  assert.equal(provisions, 1);
});

test("IPC v4 refuses incomplete local or remote API capabilities before Workspace admission", async () => {
  for (const kind of ["follower.register", "follower.restoreWorkspace"] as const)
    for (const side of ["leader", "follower"] as const) for (const missing of API_FLOOR) {
      const partial = { ...TEST_BUS_PROTOCOL_IDENTITY, capabilities: TEST_BUS_PROTOCOL_IDENTITY.capabilities.filter(c => c !== missing) };
      const registry = createTelegramBusFollowerRegistry();
      const handler = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry,
        protocolIdentity: side === "leader" ? partial : TEST_BUS_PROTOCOL_IDENTITY,
        runWorkspaceAdmission: async () => assert.fail("Cannot acquire Workspace admission"),
        provisionFollowerTarget: () => assert.fail("Cannot prepare a target"),
        onFollowerRegistered: () => assert.fail("Cannot publish registration"),
      });
      const ack = await handler({ kind, requestId: "original", registration: { instanceId: "peer",
        registrationGeneration: "original", connectedAtMs: 1, cwd: "/repo", sessionId: "session",
        protocol: side === "follower" ? partial : TEST_BUS_PROTOCOL_IDENTITY } });
      assert.ok(ack.kind === "bus.ack" && !ack.ok && ack.error?.code === "incompatible-protocol");
      assert.match(ack.message ?? "", /missing-capability/);
      assert.deepEqual(registry.list(), []);
    }
});

for (const kind of ["follower.register", "follower.restoreWorkspace"] as const)
test(`IPC v4 bootstrap generation mismatch retains the existing registration before admission (${kind})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  const registered = registry.register({ instanceId: "peer", registrationGeneration: "first", connectedAtMs: 1,
    target: { chatId: 7, threadId: 42 }, protocol: TEST_BUS_PROTOCOL_IDENTITY });
  const events: string[] = [];
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
    runWithWorkspaceCapacity: async operation => { events.push("capacity"); return operation(); },
    runWorkspaceAdmission: async (_input, operation) => { events.push("admission"); return operation(); },
    provisionFollowerTarget: () => { events.push("provision"); return { chatId: 7, threadId: 43, slot: "A" }; },
    onFollowerRegistered: () => { events.push("registered"); },
  });
  const ack = await handle({ kind, requestId: "attempt", registration: { instanceId: "peer", registrationGeneration: "different",
    connectedAtMs: 2, protocol: TEST_BUS_PROTOCOL_IDENTITY } });
  assert.ok(ack.kind === "bus.ack" && !ack.ok && ack.requestId === "attempt");
  assert.deepEqual(events, []);
  assert.deepEqual(registry.get("peer"), registered);
});

test("IPC v4 refuses v3 bootstrap before registration or provisioning, even with matching capabilities", async () => {
  assert.equal(TEST_BUS_PROTOCOL_IDENTITY.protocolVersion, 4);
  for (const kind of ["follower.register", "follower.restoreWorkspace"] as const) {
    const registry = createTelegramBusFollowerRegistry();
    const handler = createRawTelegramBusLeaderEnvelopeHandler({
      followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      provisionFollowerTarget: () => assert.fail("a rejected peer cannot provision"),
    });
    const ack = await handler({ kind, requestId: "bootstrap", registration: {
      instanceId: "old", registrationGeneration: "old:1", connectedAtMs: 1,
      cwd: "/repo", sessionId: "session", protocol: { ...TEST_BUS_PROTOCOL_IDENTITY, protocolVersion: 3 },
    } });
    assert.ok(ack.kind === "bus.ack" && !ack.ok && ack.error?.code === "incompatible-protocol");
    assert.match(ack.message ?? "", /version-mismatch/);
    assert.deepEqual(registry.list(), []);
  }
});

test("Session-native leader rejects a pre-session protocol follower", async () => {
  const registry = createTelegramBusFollowerRegistry();
  let provisionedSessionId: string | undefined = "not-called";
  const handleEnvelope = createRawTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
    provisionFollowerTarget(registration) {
      provisionedSessionId = registration.sessionId;
      return { chatId: 7, threadId: 42, slot: "A" };
    },
  });
  const legacyProtocol = {
    protocolVersion: 1,
    runtimeBuild: "0.45.11",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  };
  const response = await handleEnvelope({
    kind: "follower.register",
    requestId: "legacy:1",
    registration: {
      instanceId: "legacy",
      registrationGeneration: "legacy:1",
      protocol: legacyProtocol,
      cwd: "/repo",
      connectedAtMs: 1000,
    },
  });
  assert.equal(response.kind === "bus.ack" ? response.ok : true, false);
  assert.match(response.kind === "bus.ack" ? response.message ?? "" : "",
    /version-mismatch/u);
  assert.equal(provisionedSessionId, "not-called");
  assert.equal(registry.get("legacy"), undefined);
});

test("Non-default display modes reject incompatible followers before provisioning and live publication", async () => {
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE] });
  for (const scenario of ["names", "letters", "directories", "switching"] as const) {
    let mode: TelegramThreadDisplayMode = scenario === "switching" ? "names" : scenario;
    const registry = createTelegramBusFollowerRegistry();
    let provisions = 0;
    const handler = createRawTelegramBusLeaderEnvelopeHandler({
      followerRegistry: registry, protocolIdentity: protocol,
      getThreadDisplayMode: () => mode,
      provisionFollowerTarget() {
        provisions++;
        if (scenario === "switching") mode = "directories";
        return { chatId: 7, threadId: 42, slot: "A" };
      },
    });
    const response = await handler({
      kind: "follower.register", requestId: "legacy:1",
      registration: { instanceId: "legacy", registrationGeneration: "legacy:1",
        cwd: "/repo", sessionId: "session-a", connectedAtMs: 1,
        protocol: TEST_BUS_PROTOCOL_IDENTITY },
    });
    assert.ok(response.kind === "bus.ack");
    assert.equal(response.ok, scenario === "names", scenario);
    assert.equal(registry.list().length, scenario === "names" ? 1 : 0, scenario);
    assert.equal(provisions, scenario === "names" || scenario === "switching" ? 1 : 0, scenario);
  }
});

test("Directory formats require the format capability before provision and publication", async () => {
  const identity = (format: boolean) => createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
    capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE,
      ...(format ? [TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT] : [])] });
  for (const format of ["directory-snake", "directory-title"] as const)
    for (const scenario of ["ready", "missing-leader", "missing-peer", "before-provision", "after-provision"] as const) {
      let reads = 0, provisions = 0;
      const registry = createTelegramBusFollowerRegistry();
      const handler = createRawTelegramBusLeaderEnvelopeHandler({
        followerRegistry: registry, protocolIdentity: identity(scenario !== "missing-leader"),
        getThreadDisplayMode: () => (scenario === "before-provision" && reads++ === 0 ||
          scenario === "after-provision" && provisions === 0) ? "letters" : format,
        provisionFollowerTarget: () => { provisions++; return { chatId: 7, threadId: 42, slot: "A" }; },
      });
      const ack = await handler({ kind: "follower.register", requestId: "peer:1", registration: {
        instanceId: "peer", registrationGeneration: "peer:1", connectedAtMs: 1, cwd: "/repo", sessionId: "session",
        protocol: identity(scenario === "ready" || scenario === "missing-leader"),
      } });
      assert.ok(ack.kind === "bus.ack");
      assert.equal(ack.ok, scenario === "ready", scenario);
      assert.equal(provisions, Number(scenario === "ready" || scenario === "after-provision"), scenario);
      assert.equal(registry.list().length, Number(scenario === "ready"), scenario);
    }
});

test("Bus leader requires negotiated capability for Workspace auto-connect", async () => {
  let provisions = 0;
  const handleEnvelope = createRawTelegramBusLeaderEnvelopeHandler({
    followerRegistry: createTelegramBusFollowerRegistry(),
    protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
    provisionFollowerTarget: () => {
      provisions += 1;
      return { chatId: 7, threadId: 42 };
    },
  });

  const response = await handleEnvelope({
    kind: "follower.restoreWorkspace",
    requestId: "legacy:restore:1",
    registration: {
      instanceId: "legacy",
      registrationGeneration: "legacy:restore:1",
      cwd: "/repo",
      protocol: createTelegramBusProtocolIdentity({
        runtimeBuild: "legacy",
        capabilities: [
          TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
          TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
          TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
        ],
      }),
      connectedAtMs: 1000,
    },
  });

  assert.equal(response.kind === "bus.ack" ? response.ok : true, false);
  assert.equal(
    response.kind === "bus.ack" ? response.error?.code : undefined,
    "incompatible-protocol",
  );
  assert.equal(provisions, 0);
});

test("Bus leader rejects generationless registration and disconnect envelopes", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 1000,
    registrationGeneration: "inst-a:1",
  });
  let disconnects = 0;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    onFollowerDisconnected() {
      disconnects += 1;
    },
    async runWithWorkspaceCapacity() {
      throw new Error("Invalid registration must not enter rotation recovery.");
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-b:1",
      registration: { instanceId: "inst-b", connectedAtMs: 1000 },
    }),
    {
      kind: "bus.ack",
      requestId: "inst-b:1",
      ok: false,
      message: "Telegram follower registration requires an exact generation.",
    },
  );
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.disconnect",
      requestId: "inst-a:2",
      instanceId: "inst-a",
      sentAtMs: 2000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:2",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.equal(disconnects, 0);
  assert.equal(registry.get("inst-a")?.registrationGeneration, "inst-a:1");
});

test("Bus leader serializes disconnect cleanup before cross-session registration", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    profileKey: "manual:owner-a",
    connectedAtMs: 1000,
    registrationGeneration: "inst-a:A",
    target: { chatId: 7, threadId: 42 },
  });
  let releaseCleanup: (() => void) | undefined;
  let markCleanupStarted: (() => void) | undefined;
  const cleanupStarted = new Promise<void>((resolve) => {
    markCleanupStarted = resolve;
  });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    async onFollowerDisconnected() {
      markCleanupStarted?.();
      await new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
    },
  });

  const disconnect = handleEnvelope({
    kind: "follower.disconnect",
    requestId: "inst-a:disconnect",
    instanceId: "inst-a",
    registrationGeneration: "inst-a:A",
    sentAtMs: 2000,
  });
  await cleanupStarted;
  let replacementSettled = false;
  const replacement = Promise.resolve(
    handleEnvelope({
      kind: "follower.register",
      requestId: "inst-b:B",
      registration: {
        instanceId: "inst-b",
        profileKey: "manual:owner-a",
        connectedAtMs: 2100,
        registrationGeneration: "inst-b:B",
        target: { chatId: 7, threadId: 43 },
      },
    }),
  ).then((result) => {
    replacementSettled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(replacementSettled, false);
  releaseCleanup?.();

  assert.deepEqual(await disconnect, {
    kind: "bus.ack",
    requestId: "inst-a:disconnect",
    ok: true,
  });
  assert.deepEqual(await replacement, {
    kind: "bus.ack",
    requestId: "inst-b:B",
    ok: true,
    result: { chatId: 7, threadId: 43, apiRegistrationIncarnation: registry.get("inst-b")!.registrationIncarnation },
  });
  assert.equal(registry.get("inst-a"), undefined);
  assert.equal(registry.get("inst-b")?.registrationGeneration, "inst-b:B");
  assert.deepEqual(registry.get("inst-b")?.target, {
    chatId: 7,
    threadId: 43,
  });
});

test("Bus leader stamps follower liveness after slow target provisioning", async () => {
  const registry = createTelegramBusFollowerRegistry();
  let nowMs = 1000;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getNowMs: () => nowMs,
    provisionFollowerTarget() {
      nowMs = 21000;
      return { chatId: -1007, threadId: 42, slot: "A" };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-a:1",
      registration: {
        instanceId: "inst-a",
        cwd: "/repo",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:1",
      },
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:1",
      ok: true,
      result: { chatId: -1007, threadId: 42, slot: "A", apiRegistrationIncarnation: registry.get("inst-a")!.registrationIncarnation },
    },
  );

  assert.equal(registry.get("inst-a")?.lastHeartbeatMs, 21000);
  assert.deepEqual(registry.pruneStale(21001, 15000), []);
});

for (const capability of [true, false, undefined] as const)
test(`Bus leader relays its Thread capability on heartbeat acknowledgements (${capability})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getThreadCapability: () => capability,
    provisionFollowerTarget: () => ({ chatId: -1007, threadId: 42, slot: "A" }),
  });
  await handleEnvelope({ kind: "follower.register", requestId: "inst-a:1",
    registration: { instanceId: "inst-a", cwd: "/repo", connectedAtMs: 1000, registrationGeneration: "inst-a:1" } });
  const response = await handleEnvelope({ kind: "follower.heartbeat", requestId: "inst-a:2", instanceId: "inst-a",
    registrationGeneration: "inst-a:1", sentAtMs: 2000 });
  assert.equal(response?.kind === "bus.ack" && response.ok, true);
  const result = response?.kind === "bus.ack" ? (response.result as Record<string, unknown>) : {};
  assert.equal(Object.hasOwn(result, "threadCapability"), capability !== undefined, "An unknown capability is omitted so followers keep probing");
  assert.equal(result.threadCapability, capability);
  const rejected = await handleEnvelope({ kind: "follower.heartbeat", requestId: "x:1", instanceId: "missing", sentAtMs: 1 });
  assert.equal(rejected?.kind === "bus.ack" && "result" in rejected && rejected.result !== undefined, false, "Rejected heartbeats leak no capability");
});

test("Bus leader envelope handler rejects unknown follower heartbeats", async () => {
  const registry = createTelegramBusFollowerRegistry();
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.heartbeat",
      requestId: "missing:1",
      instanceId: "missing",
      sentAtMs: 1000,
    }),
    {
      kind: "bus.ack",
      requestId: "missing:1",
      ok: false,
      message: "Unknown Telegram bus follower instance.",
    },
  );
});

for (const drift of ["none", "acquire", "release", "replacement"] as const)
test(`Follower registration fences delayed State admission and acknowledgement (${drift})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-register-delay-"));
  try {
    const registry = createTelegramBusFollowerRegistry();
    const registration = { instanceId: "delayed", registrationGeneration: "delayed:1", connectedAtMs: 1, protocol: TEST_BUS_PROTOCOL_IDENTITY };
    let epoch = 1, provisions = 0, waits = 0;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "state.json"), stateProfile: "default",
      profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
      owner: { processId: process.pid, processBirthId: `${process.pid}:test` }, getProcessLiveness: () => "alive",
      stateTransaction(path, run, options) {
        if (waits === provisions) {
          waits++;
          queueMicrotask(() => {
            if (drift === (provisions ? "release" : "acquire")) epoch++;
            if (drift === "replacement" && provisions) registry.register({ ...registration, registrationGeneration: "delayed:2" });
          });
          throw new TelegramFileTransactionBusyError("held State");
        }
        return withTelegramRuntimeStateTransaction(path, run, options);
      } });
    const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry,
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, getCurrentLeaderEpoch: () => epoch,
      runWorkspaceAdmission: (input, operation) => runWithTelegramWorkspaceAdmissionsAsync({ ledger, ...input, operation }),
      provisionFollowerTarget() { provisions++; return { chatId: 7, threadId: 42, slot: "A" }; } });
    const ack = await handle({ kind: "follower.register", requestId: registration.registrationGeneration, registration });
    assert.equal(ack.kind === "bus.ack" && ack.ok, drift === "none");
    assert.equal(provisions, drift === "acquire" ? 0 : 1);
    assert.equal(waits, 1 + provisions);
    assert.deepEqual(ledger.read().leases, []);
    if (drift === "replacement") assert.equal(registry.get("delayed")?.registrationGeneration, "delayed:2");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Follower registration holds profile admission through provisioning and registry publication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-admission-"));
  try {
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "workspace-admission.json"),
      profileKey: "profile:bus",
      owner: {
        processId: process.pid,
        processBirthId: `${process.pid}:bus-admission-test`,
      },
      getProcessLiveness: () => "alive",
    });
    const registry = createTelegramBusFollowerRegistry();
    let provisions = 0;
    let blockedDuringProvision = false;
    let observedRegistryPublication = false;
    const handleEnvelope = createRawTelegramBusLeaderEnvelopeHandler({
      followerRegistry: registry,
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      runWorkspaceAdmission(input, operation) {
        assert.equal(input.operationKind, "workspace.register-follower");
        assert.deepEqual(input.scopes, [{ kind: "profile" }]);
        return runWithTelegramWorkspaceAdmissionsAsync({
          ledger: admission,
          ...input,
          operation,
        });
      },
      onFollowerRegistered() {
        observedRegistryPublication =
          registry.get("admitted")?.target?.threadId === 42 &&
          admission.read().leases.length === 1;
      },
      provisionFollowerTarget() {
        provisions += 1;
        assert.equal(admission.read().leases.length, 1);
        blockedDuringProvision =
          admission.acquireRetirementFence({
            operationId: "registration-race-fence",
            retirementIntentId: "registration-race-intent",
            bindingKey: "registration-race-binding",
            slot: "A",
            target: { chatId: 7, threadId: 42 },
            leaderEpoch: 1,
            retirementRequestedAtMs: 1,
          }).kind === "blocked";
        return { chatId: 7, threadId: 42, slot: "A" };
      },
    });
    const accepted = await handleEnvelope({
      kind: "follower.register",
      requestId: "admitted:1",
      registration: {
        instanceId: "admitted",
        registrationGeneration: "admitted:1",
        connectedAtMs: 1,
        protocol: TEST_BUS_PROTOCOL_IDENTITY,
      },
    });
    assert.equal(accepted.kind === "bus.ack" && accepted.ok, true);
    assert.equal(blockedDuringProvision, true);
    assert.equal(observedRegistryPublication, true);
    assert.equal(registry.get("admitted")?.target?.threadId, 42);
    assert.deepEqual(admission.read().leases, []);

    const fence = admission.acquireRetirementFence({
      operationId: "active-registration-fence",
      retirementIntentId: "active-registration-intent",
      bindingKey: "active-registration-binding",
      slot: "B",
      target: { chatId: 7, threadId: 43 },
      leaderEpoch: 1,
      retirementRequestedAtMs: 1,
    });
    assert.equal(fence.kind, "acquired");
    const rejected = await handleEnvelope({
      kind: "follower.register",
      requestId: "blocked:1",
      registration: {
        instanceId: "blocked",
        registrationGeneration: "blocked:1",
        connectedAtMs: 1,
        protocol: TEST_BUS_PROTOCOL_IDENTITY,
      },
    });
    assert.equal(rejected.kind === "bus.ack" && rejected.ok, false);
    assert.equal(
      rejected.kind === "bus.ack" ? rejected.message : undefined,
      "Telegram Workspace operation is blocked by retirement.",
    );
    assert.equal(provisions, 1);
    assert.equal(registry.get("blocked"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const fault of ["healthy", "artifact-only", "old-local", "old-peer", "display-rebind", "registered-rebind", "capture-provider"] as const)
test(`Bootstrap API identity comes from the original native registry owner (${fault})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  const local = createTelegramBusProtocolIdentity({ runtimeBuild: "issuer", capabilities: [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
    ...(fault === "artifact-only" ? [TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT] : fault === "old-local" ? [] : [TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY])] });
  const peer = createTelegramBusProtocolIdentity({ runtimeBuild: "peer", capabilities: [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
    ...(fault === "artifact-only" ? [TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT] : fault === "old-peer" ? [] : [TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY])] });
  const replace = () => { const row = registry.get("source"); assert.ok(row); registry.register(row); };
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: local,
    provisionFollowerTarget: () => ({ chatId: 7, threadId: 8, slot: "A" }), getFollowerDisplayTitle() {
      if (fault === "display-rebind") replace();
      if (fault === "capture-provider") { const original = registry.captureRegistration!; registry.captureRegistration = (...args) => original(...args); }
      return "Name";
    }, onFollowerRegistered() { if (fault === "registered-rebind") replace(); } });
  const response = await handle({ kind: "follower.register", requestId: "original", auth: "secret", registration: {
    instanceId: "source", connectedAtMs: 1, registrationGeneration: "original", protocol: peer } });
  assert.equal(response?.kind, "bus.ack"); if (response?.kind !== "bus.ack") assert.fail("No ACK");
  if (["display-rebind", "registered-rebind", "capture-provider"].includes(fault)) {
    assert.equal(response.ok, false); assert.match(response.message ?? "", /API registration changed before acknowledgement/u); return;
  }
  if (fault !== "healthy") {
    assert.equal(response.ok, false);
    assert.equal(response.error?.code, "incompatible-protocol");
    assert.equal(registry.list().length, 0);
    return;
  }
  assert.equal(response.ok, true);
  const result = response.result as { apiRegistrationIncarnation?: string; registrationIncarnation?: string };
  assert.equal(result.apiRegistrationIncarnation, registry.get("source")!.registrationIncarnation);
  assert.equal(result.registrationIncarnation, undefined, "Ordinary API identity is not an Artifact ACK");
});

for (const stale of [false, true])
test(`Deferred follower reconciliation reacquires profile admission through settlement (stale=${stale})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-background-admission-"));
  let releaseCleanup: (() => void) | undefined;
  try {
    let epoch = 1, probingRetirement = false;
    const delayed = delayedWorkspaceAdmission(dir, phase => {
      if (stale && phase === "acquire") epoch++;
    }, "default", "123:test", () => !probingRetirement);
    const admission = delayed.admission;
    const operationRuntime = createTelegramWorkspaceOperationRuntime({
      getWorkspaceAdmission: () => admission,
    });
    const store = createTelegramTopicTargetStore({
      path: join(dir, "state.json"),
      getNowMs: () => 2000,
    });
    store.upsertPendingProvision({
      id: "expired-provision",
      owner: "manual-follower",
      instanceId: "expired-owner",
      profileKey: "expired-profile",
      slot: "Z",
      startedAtMs: 1,
      expiresAtMs: 2,
      target: { chatId: 7, threadId: 99 },
    });
    await store.persist();
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanupEntered: (() => void) | undefined;
    const cleanupStarted = new Promise<void>((resolve) => {
      cleanupEntered = resolve;
    });
    const started = Promise.withResolvers<void>();
    let reconciliation: Promise<unknown> | undefined;
    const provision = createTelegramBusFollowerTargetProvisioner({
      getAllowedUserId: () => 7,
      topicTargetStore: store,
      getCurrentLeaderEpoch: () => epoch,
      getSyncState: () => ({}),
      setSyncState() {},
      getNowMs: () => 2000,
      runWorkspaceOperation(input, operation) {
        const run = operationRuntime.run(input, operation);
        if (input.operationKind === "workspace.reconcile-follower-provision") {
          reconciliation = run;
          started.resolve();
        }
        return run;
      },
      async callApi<TResponse>(
        method: string,
        body: Record<string, unknown>,
      ) {
        if (method === "createForumTopic") {
          return { message_thread_id: 12 } as TResponse;
        }
        if (
          method === "closeForumTopic" &&
          body.message_thread_id === 99
        ) {
          cleanupEntered?.();
          await cleanupGate;
        }
        return { ok: true } as TResponse;
      },
      recordRuntimeEvent() {},
    });

    assert.deepEqual(
      await provision({
        instanceId: "new-follower",
        profileKey: "new-profile",
        connectedAtMs: 1,
      }),
      { chatId: 7, threadId: 12, slot: "A", threadName: "Atlas" },
    );
    await waitForUnrefBackgroundTask(started.promise);
    if (stale) {
      await assert.rejects(reconciliation!, /authority changed/);
      assert.equal(delayed.attempts(), 2);
      assert.deepEqual(admission.read().leases, []);
      assert.equal(store.listPendingProvisions().length, 1);
      return;
    }
    await waitForUnrefBackgroundTask(cleanupStarted);
    probingRetirement = true;
    assert.equal(admission.read().leases.length, 1);
    assert.deepEqual(
      admission.acquireRetirementFence({
        operationId: "background-race-fence",
        retirementIntentId: "background-race-intent",
        bindingKey: "background-race-binding",
        slot: "Z",
        target: { chatId: 7, threadId: 99 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }),
      { kind: "blocked", reason: "admission-active" },
    );
    if (!releaseCleanup) throw new Error("Cleanup release was not captured.");
    probingRetirement = false;
    releaseCleanup();
    await reconciliation;
    assert.equal(delayed.attempts(), 4);
    assert.deepEqual(admission.read().leases, []);
    assert.deepEqual(store.listPendingProvisions(), []);
  } finally {
    releaseCleanup?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Retained fence blocks deferred follower reconciliation before cleanup mutation", async () => {
  for (const phase of ["fenced", "deletion-issued"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-background-fence-"));
    try {
      const admission = createTelegramWorkspaceAdmissionLedger({
        path: join(dir, "workspace-admission.json"),
        profileKey: `profile:background-${phase}`,
        owner: {
          processId: process.pid,
          processBirthId: `${process.pid}:background-${phase}-test`,
        },
        getProcessLiveness: () => "alive",
      });
      const operationRuntime = createTelegramWorkspaceOperationRuntime({
        getWorkspaceAdmission: () => admission,
      });
      const store = createTelegramTopicTargetStore({
        path: join(dir, "state.json"),
        getNowMs: () => 2000,
      });
      store.upsertPendingProvision({
        id: `expired-${phase}`,
        owner: "manual-follower",
        instanceId: "expired-owner",
        profileKey: "expired-profile",
        slot: "Z",
        startedAtMs: 1,
        expiresAtMs: 2,
        target: { chatId: 7, threadId: 99 },
      });
      await store.persist();
      let cleanupCalls = 0;
      const reconciliationStarted = Promise.withResolvers<void>();
      let reconciliationSettled: Promise<void> | undefined;
      const errors: unknown[] = [];
      const provision = createTelegramBusFollowerTargetProvisioner({
        getAllowedUserId: () => 7,
        topicTargetStore: store,
        getCurrentLeaderEpoch: () => 1,
        getSyncState: () => ({}),
        setSyncState() {},
        getNowMs: () => 2000,
        runWorkspaceOperation(input, operation) {
          const run = operationRuntime.run(input, operation);
          if (input.operationKind === "workspace.reconcile-follower-provision") {
            reconciliationSettled = run.then(
              () => undefined,
              () => undefined,
            );
            reconciliationStarted.resolve();
          }
          return run;
        },
        async callApi<TResponse>(
          method: string,
          body: Record<string, unknown>,
        ) {
          if (method === "createForumTopic") {
            return { message_thread_id: 12 } as TResponse;
          }
          if (
            (method === "closeForumTopic" || method === "deleteForumTopic") &&
            body.message_thread_id === 99
          ) {
            cleanupCalls += 1;
          }
          return { ok: true } as TResponse;
        },
        recordRuntimeEvent(category, error, details) {
          if (
            category === "telegram" &&
            details?.phase === "follower-register-background-reconcile"
          ) {
            errors.push(error);
          }
        },
      });
      await provision({
        instanceId: `new-${phase}`,
        profileKey: `new-profile-${phase}`,
        connectedAtMs: 1,
      });
      const acquired = admission.acquireRetirementFence({
        operationId: `background-fence:${phase}`,
        retirementIntentId: `background-intent:${phase}`,
        bindingKey: `background-binding:${phase}`,
        slot: "Z",
        target: { chatId: 7, threadId: 99 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      });
      assert.equal(acquired.kind, "acquired");
      if (acquired.kind !== "acquired") continue;
      if (phase === "deletion-issued") {
        assert.equal(admission.issueDeletionPermit(acquired.fence).kind, "issued");
      }
      await waitForUnrefBackgroundTask(reconciliationStarted.promise);
      await reconciliationSettled;

      assert.equal(cleanupCalls, 0);
      assert.equal(store.listPendingProvisions().length, 1);
      assert.deepEqual(admission.read().leases, []);
      assert.equal(errors.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Bus leader provisions targets before registering followers", async () => {
  const registry = createTelegramBusFollowerRegistry();
  const provisioned: unknown[] = [];
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    provisionFollowerTarget(registration) {
      provisioned.push(registration);
      return { chatId: -1007, threadId: 42, slot: "A" };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-a:1",
      registration: {
        instanceId: "inst-a",
        profileKey: "cwd:/repo",
        threadName: "repo",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:1",
      },
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:1",
      ok: true,
      result: { chatId: -1007, threadId: 42, slot: "A", apiRegistrationIncarnation: registry.get("inst-a")!.registrationIncarnation },
    },
  );
  assert.deepEqual(registry.get("inst-a")?.target, {
    chatId: -1007,
    threadId: 42,
    slot: "A",
  });
  assert.deepEqual(provisioned, [
    {
      instanceId: "inst-a",
      profileKey: "cwd:/repo",
      threadName: "repo",
      connectedAtMs: 1000,
      registrationGeneration: "inst-a:1",
      protocol: TEST_BUS_PROTOCOL_IDENTITY,
    },
  ]);
});

test("Bus leader does not acknowledge registration after ambiguous visibility failure", async () => {
  const registry = createTelegramBusFollowerRegistry();
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    async provisionFollowerTarget() {
      throw new Error("Telegram send acknowledgement was lost");
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-a:1",
      registration: {
        instanceId: "inst-a",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:1",
        target: { chatId: 7, threadId: 42 },
      },
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:1",
      ok: false,
      message: "Telegram send acknowledgement was lost",
    },
  );
  assert.equal(registry.get("inst-a"), undefined);
});

test("Bus leader rejects follower registration after provisioning loses epoch", async () => {
  const registry = createTelegramBusFollowerRegistry();
  let leaderEpoch: number | undefined = 1;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getCurrentLeaderEpoch: () => leaderEpoch,
    async provisionFollowerTarget() {
      leaderEpoch = undefined;
      return { chatId: -1007, threadId: 42 };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.register",
      requestId: "inst-a:lost",
      registration: {
        instanceId: "inst-a",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:lost",
      },
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:lost",
      ok: false,
      message: "Telegram follower registration lost leader ownership.",
    },
  );
  assert.equal(registry.get("inst-a"), undefined);
});

for (const threaded of [false, true])
test(`Retired Attachment publication refuses old requests before API issuance (Thread=${threaded})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-attachment-refusal-")), socketPath = join(dir, "bus.sock");
  const target = { chatId: 7, ...(threaded ? { threadId: 11 } : {}) };
  const registry = createTelegramBusFollowerRegistry();
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] });
  const peer = { instanceId: "attachment-follower", registrationGeneration: "g1", connectedAtMs: 1,
    profileKey: "manual:attachment", sessionId: "session-a", sessionGeneration: 1, pid: 101, processBirthId: "birth-a",
    cwd: "/repo", busSocketPath: "/caller", protocol, target, ...(threaded ? { slot: "A" as const } : {}) };
  registry.register(peer);
  let called = 0, authorized = 0, owned = 0;
  const handler = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: protocol, authSecret: "fixture-secret",
    authorizeFollowerApiCall() { authorized++; return true; },
    captureInputPublication() { assert.fail("A retired request must never acquire publication ownership"); },
    async callApi() { called++; return { message_id: 501 }; },
    recordFollowerMessageOwnership() { owned++; } });
  const server = createTelegramBusLocalServer({ socketPath, handleEnvelope: handler });
  const ordinary = { chat_id: target.chatId, text: "Question?", ...(threaded ? { message_thread_id: 11 } : {}) };
  const marked = { ...ordinary, reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tgattach:${"a".repeat(32)}:cancel` }]] } };
  const send = (requestId: string, method: string, args: unknown[], incarnation?: string) =>
    sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.callApi", auth: "fixture-secret", requestId,
      instanceId: peer.instanceId, registrationGeneration: "g1", method, args, sentAtMs: 1,
      ...(incarnation ? { attachmentRegistrationIncarnation: incarnation } : {}) } });
  try {
    await server.start();
    for (const [id, method, args, incarnation] of [
      ["old-wire", "call", ["sendMessage", marked], "b".repeat(48)],
      ["marker-only", "call", ["sendMessage", marked]],
      ["direct-method", "sendMessage", [marked]],
      ["multipart", "callMultipart", ["sendMessage", marked]],
      ["legacy-wire-only", "call", ["sendMessage", ordinary], "c".repeat(48)],
    ] as const) {
      const ack = await send(id, method, [...args], incarnation);
      assert.deepEqual(ack, { kind: "bus.ack", requestId: incarnation ? "invalid" : id, ok: false,
        message: incarnation ? "Invalid Telegram bus envelope." : "Attachment publication is unavailable." });
    }
    assert.deepEqual({ called, authorized, owned }, { called: 0, authorized: 0, owned: 0 });
    const ack = await send("ordinary", "call", ["sendMessage", ordinary]);
    assert.ok(ack?.kind === "bus.ack" && ack.ok);
    assert.deepEqual({ called, authorized, owned }, { called: 1, authorized: 1, owned: 1 });
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

for (const threaded of [false, true]) for (const readiness of ["ready", "missing", "unavailable", "invalid", "throws", "after-send", "bot-changed", "getter-swapped"] as const) {
test(`Follower Input publication requires ready matching bot identity (Thread=${threaded}, ${readiness})`, async () => {
  const target = { chatId: 7, ...(threaded ? { threadId: 11 } : {}) };
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "follower", connectedAtMs: 1, profileKey: "manual:recipient", registrationGeneration: "g1",
    sessionId: "session", sessionGeneration: 1, pid: 101, processBirthId: "birth", cwd: "/repo", busSocketPath: "/endpoint",
    protocol: TEST_BUS_PROTOCOL_IDENTITY, ...(threaded ? { target } : {}) });
  const ownership = createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => "default", listFollowers: registry.list });
  let botId: number | undefined = readiness === "unavailable" ? undefined : readiness === "invalid" ? 0 : 777, calls = 0;
  const deps: Parameters<typeof createTelegramBusLeaderEnvelopeHandler>[0] = {
    followerRegistry: registry, captureInputPublication: ownership.captureFollowerPublication,
    ...(readiness === "missing" ? {} : { getTextInputReceiverBotId(follower: Readonly<TelegramBusFollowerView>, candidate: Readonly<typeof target>) {
      assert.equal(follower.instanceId, "follower"); assert.deepEqual(candidate, target); assert.ok(Object.isFrozen(candidate));
      if (readiness === "throws") throw new Error("observer details"); return botId;
    } }),
    callApi() { calls++;
      if (readiness === "after-send") botId = undefined;
      if (readiness === "bot-changed") botId = 778;
      if (readiness === "getter-swapped") { botId = undefined; deps.getTextInputReceiverBotId = () => 777; }
      return { message_id: 501 };
    },
  };
  const handle = createTelegramBusLeaderEnvelopeHandler(deps);
  const ack = await handle({ kind: "follower.callApi", requestId: "readiness", instanceId: "follower", registrationGeneration: "g1", method: "call",
    args: ["sendMessage", { chat_id: 7, ...(threaded ? { message_thread_id: 11 } : {}), text: "Question?",
      reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tginput:${"a".repeat(32)}:cancel` }]] } }], sentAtMs: 1 });
  assert.ok(ack.kind === "bus.ack");
  assert.equal(ack.ok, readiness === "ready");
  assert.equal(calls, ["ready", "after-send", "bot-changed", "getter-swapped"].includes(readiness) ? 1 : 0);
  assert.equal(!!ownership.store.getOriginal(7, 501), readiness === "ready");
  if (!ack.ok && calls) assert.deepEqual(ack.error, { code: "commit-unknown", method: "sendMessage" });
  assert.doesNotMatch(ack.message ?? "", /observer details/);
});
}

for (const sdk of [false, true]) for (const requestIssued of [false, true]) {
test(`Follower authority errors retain SDK-only issuance uncertainty (SDK=${sdk}, issued=${requestIssued})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "follower", connectedAtMs: 1, profileKey: "manual:recipient", registrationGeneration: "g1",
    sessionId: "session", sessionGeneration: 1, pid: 101, processBirthId: "birth", cwd: "/repo", busSocketPath: "/endpoint",
    protocol: TEST_BUS_PROTOCOL_IDENTITY });
  const ownership = createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => "default", listFollowers: registry.list });
  const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, captureInputPublication: ownership.captureFollowerPublication, getTextInputReceiverBotId: () => 777,
    callApi() { throw new TelegramApiAuthorityError(requestIssued); } });
  const ack = await handle({ kind: "follower.callApi", requestId: "authority", instanceId: "follower", registrationGeneration: "g1",
    method: "call", args: ["sendMessage", { chat_id: 7, text: "Question?",
      ...(sdk ? { reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tginput:${"a".repeat(32)}:cancel` }]] } } : {}) }], sentAtMs: 1 });
  assert.ok(ack.kind === "bus.ack" && !ack.ok);
  assert.deepEqual(ack.error, sdk && requestIssued ? { code: "commit-unknown", method: "sendMessage" } : undefined);
  assert.deepEqual(ownership.store.entries(), []);
});
}

for (const threaded of [false, true]) for (const outcome of ["known", "missing-hook", "incomplete-peer", "descriptor-changed", "profile-lost", "registration-lost", "record-failed", "bad-receipt", "unknown-send", "mutable-envelope"] as const) {
test(`Follower Input publication pins authenticated origin before ACK (Thread=${threaded}, ${outcome})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  const target = { chatId: 7, ...(threaded ? { threadId: 11 } : {}) };
  const peer = { instanceId: "follower", connectedAtMs: 1, profileKey: "manual:recipient", registrationGeneration: "g1",
    sessionId: "session-a", sessionGeneration: 3, pid: 101 as number | undefined, processBirthId: "birth-a", cwd: "/a", busSocketPath: "/endpoint-a",
    ...(threaded ? { target } : {}), protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }) };
  if (outcome === "incomplete-peer") peer.pid = undefined;
  registry.register(peer);
  let profile = "default", sends = 0;
  const ownership = createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => profile, listFollowers: registry.list });
  const body: Record<string, unknown> = { chat_id: 7, text: "Question?", ...(threaded ? { message_thread_id: 11 } : {}),
    reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tginput:${"a".repeat(32)}:cancel` }]] } };
  const envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }> = { kind: "follower.callApi", requestId: "publication",
    instanceId: "follower", registrationGeneration: "g1", method: "call", args: ["sendMessage", body], sentAtMs: 1 };
  const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry,
    authorizeFollowerApiCall({ args }) { if (outcome === "descriptor-changed") args[0] = "editMessageText"; return true; },
    getTextInputReceiverBotId: () => 777,
    recordFollowerMessageOwnership() { assert.fail("SDK origin cannot be downgraded to ordinary ownership"); },
    ...(outcome === "missing-hook" ? {} : { captureInputPublication(follower: TelegramBusFollowerView, publicationTarget: { chatId: number; threadId?: number }) {
      const publish = ownership.captureFollowerPublication(follower, publicationTarget);
      return (id: number) => { if (outcome === "record-failed") throw new Error("Recorder refused"); publish(id); };
    } }),
    async callApi(_method, args) {
      sends++; assert.notEqual(args, envelope.args, "SDK data snapshots do not borrow the mutable incoming envelope");
      if (outcome === "mutable-envelope") { body.chat_id = 99; body.reply_markup = {}; }
      assert.equal((args[1] as Record<string, unknown>).chat_id, 7);
      if (outcome === "unknown-send") throw new TelegramApiCommitUnknownError("sendMessage", new Error("uncertain"));
      if (outcome === "profile-lost") profile = "other";
      if (outcome === "registration-lost") registry.register({ ...peer, registrationGeneration: "g2", sessionId: "session-b" });
      return outcome === "bad-receipt" ? [] : { message_id: 501 };
    },
  });
  const ack = await handle(envelope);
  assert.equal(ack.kind, "bus.ack"); if (ack.kind !== "bus.ack") return;
  if (outcome === "known" || outcome === "mutable-envelope") {
    assert.equal(ack.ok, true);
    const original = ownership.store.getOriginal(7, 501)!;
    assert.equal(original.recipient!.sessionId, "session-a"); assert.deepEqual(original.record.target, target);
    assert.equal(ownership.getOriginalForwardOwnership(7, 501)!.ownerGeneration, "g1");
  } else {
    assert.equal(ack.ok, false);
    if (outcome !== "missing-hook" && outcome !== "incomplete-peer" && outcome !== "descriptor-changed") assert.deepEqual(ack.error, { code: "commit-unknown", method: "sendMessage" });
    if (outcome === "registration-lost") {
      assert.equal(ownership.store.getOriginal(7, 501)!.record.ownerGeneration, "g1");
      assert.equal(ownership.getOriginalForwardOwnership(7, 501), undefined);
    } else { if (outcome === "profile-lost") profile = "default"; assert.equal(ownership.store.getOriginal(7, 501), undefined); }
  }
  assert.equal(sends, outcome === "missing-hook" || outcome === "incomplete-peer" || outcome === "descriptor-changed" ? 0 : 1);
});
}

test("Bus leader records ownership for follower-sent messages", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 1000,
    registrationGeneration: "generation-a",
    target: { chatId: 1, threadId: 42 },
  });
  const ownership: unknown[] = [];
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getNowMs: () => 4000,
    callApi() {
      return { message_id: 44 };
    },
    recordFollowerMessageOwnership(record) {
      ownership.push({
        instanceId: record.follower.instanceId,
        chatId: record.chatId,
        messageId: record.messageId,
        target: record.target,
      });
    },
  });

  await handleEnvelope({
    kind: "follower.callApi",
    requestId: "inst-a:4",
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    method: "call",
    args: ["sendMessage", { chat_id: 1, text: "Menu" }],
    sentAtMs: 4000,
  });

  assert.deepEqual(ownership, [
    {
      instanceId: "inst-a",
      chatId: 1,
      messageId: 44,
      target: { chatId: 1, threadId: 42 },
    },
  ]);
});

for (const method of ["call", "callMultipart"] as const)
for (const loss of [false, true])
test(`Unmarked API carries transport through native options (${method}/${loss})`, async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "follower", registrationGeneration: "same", target: { chatId: 7, threadId: 42 }, connectedAtMs: 1 });
  let current = true, effects = 0;
  const optionsIndex = method === "call" ? 2 : 5;
  const args: unknown[] = method === "call" ? ["sendMessage", { chat_id: 7, text: "Plain" }, { maxAttempts: 2 }]
    : ["sendDocument", { chat_id: "7" }, "document", "fixture.bin", "fixture.bin", { maxAttempts: 2 }];
  const original = structuredClone(args);
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: createTelegramBusProtocolIdentity({ runtimeBuild: "unmarked-options" }),
    captureApiTransport: () => () => current, authorizeFollowerApiCall: ({ args: wireArgs }) => {
      assert.deepEqual(structuredClone(wireArgs), original, "Authorization sees only the wire descriptor, never native authority callbacks");
      return true;
    },
    async callApi(_method, nativeArgs) {
      const options = nativeArgs[optionsIndex] as { maxAttempts: number; assertAuthority: () => void; onRequestIssued: () => void };
      assert.equal(options.maxAttempts, 2); assert.equal(typeof options.assertAuthority, "function");
      await Promise.resolve();
      if (loss) current = false;
      options.assertAuthority(); options.onRequestIssued(); effects++;
      return { message_id: 55 };
    } });
  const ack = await handle({ kind: "follower.callApi", requestId: "unmarked-options", auth: "secret", instanceId: "follower", registrationGeneration: "same", sentAtMs: 1, method, args });
  assert.equal(ack.kind === "bus.ack" && ack.ok, !loss); assert.equal(effects, loss ? 0 : 1);
  assert.deepEqual(args, original, "The incoming wire descriptor never receives process-local authority callbacks");
});

for (const fault of ["healthy", "missing", "authorize", "before-http", "issued", "provider"] as const)
test(`Unmarked follower API pins original native leader transport (${fault})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-unmarked-transport-")), ctx = { cwd: dir, sessionId: "original" };
  const lock = createTelegramLockRuntime({ locksPath: join(dir, "owners.json"), instanceId: "leader" });
  const sessions = createTelegramSessionContextStore<typeof ctx>(); sessions.set(ctx);
  const polling = createTelegramLockedPollingRuntime({ lock, hasBotToken: () => true, isContextCurrent: sessions.isCurrent, getSessionId: value => value.sessionId,
    startPolling() {}, async stopPolling() {}, updateStatus() {} });
  await polling.start(ctx);
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "follower", registrationGeneration: "same", target: { chatId: 7, threadId: 42 }, connectedAtMs: 1 });
  let effects = 0;
  const lose = () => sessions.set({ ...ctx, sessionId: "replacement" });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => {
    effects++; if (fault === "issued") lose();
    return new Response(JSON.stringify({ ok: true, result: { message_id: 55, chat: { id: 7 }, message_thread_id: 42 } }));
  };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const api = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:unmarked"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const proxy = createTelegramBusLeaderApiProxy(api);
  const deps = { followerRegistry: registry, authSecret: "secret", protocolIdentity: createTelegramBusProtocolIdentity({ runtimeBuild: "unmarked-transport" }),
    captureApiTransport: fault === "missing" ? () => undefined : polling.captureCurrentTransportAuthority,
    authorizeFollowerApiCall() {
      if (fault === "authorize") lose();
      if (fault === "provider") deps.captureApiTransport = () => polling.captureCurrentTransportAuthority();
      return true;
    }, callApi(method: string, args: unknown[]) {
      if (fault === "before-http") lose();
      return proxy(method, args);
    } };
  try {
    const ack = await createRawTelegramBusLeaderEnvelopeHandler(deps)({ kind: "follower.callApi", requestId: "unmarked", auth: "secret", instanceId: "follower", registrationGeneration: "same", sentAtMs: 1,
      method: "call", args: ["sendMessage", { chat_id: 7, message_thread_id: 42, text: "Unmarked" }] });
    assert.equal(ack.kind === "bus.ack" && ack.ok, fault === "healthy");
    assert.equal(effects, fault === "healthy" || fault === "issued" ? 1 : 0, "Only actual issued HTTP may have an effect after authority loss");
    if (ack.kind === "bus.ack" && !ack.ok) assert.notEqual(ack.error?.code, "follower-api-not-allowed", "Transport refusal is not a reusable no-effect policy certificate");
  } finally { await polling.stop(); restore(); globalThis.fetch = previous; rmSync(dir, { recursive: true, force: true }); }
});

function createGuardedBrokerProtocol() {
  return createTelegramBusProtocolIdentity({ runtimeBuild: "broker", capabilities: [
    TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  ] });
}

for (const phase of ["authorize", "http", "record"] as const)
for (const fault of ["healthy", "registration", "transport", "operator", "profile", "capture-provider", "call-provider", ...(phase === "authorize" ? ["no-transport", "policy-refused", "native-rejected", "wire-mutation"] as const : [])] as const)
test(`Scoped ordinary broker retains original native authority (${phase}/${fault})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-api-broker-scope-")), ctx = { cwd: dir, sessionId: "original" };
  const lock = createTelegramLockRuntime({ locksPath: join(dir, "owners.json"), instanceId: "leader" });
  const sessions = createTelegramSessionContextStore<typeof ctx>(); sessions.set(ctx);
  const polling = createTelegramLockedPollingRuntime({ lock, hasBotToken: () => true, isContextCurrent: sessions.isCurrent, getSessionId: value => value.sessionId,
    startPolling() {}, async stopPolling() {}, updateStatus() {} });
  await polling.start(ctx);
  const protocol = createGuardedBrokerProtocol();
  const registry = createTelegramBusFollowerRegistry(), registration = { instanceId: "follower", registrationGeneration: "same", target: { chatId: 7, threadId: 42 }, protocol, connectedAtMs: 1 };
  const { registrationIncarnation } = registry.register(registration);
  let user = 7, profile = "default", effects = 0, records = 0;
  const mutate = () => {
    if (fault === "registration") registry.register(registration);
    if (fault === "transport") sessions.set({ ...ctx, sessionId: "replacement" });
    if (fault === "operator") user = 8;
    if (fault === "profile") profile = "replacement";
    if (fault === "capture-provider") deps.captureApiTransport = () => polling.captureCurrentTransportAuthority();
    if (fault === "call-provider") deps.callApi = (method, args) => proxy(method, args);
  };
  const previous = globalThis.fetch;
  globalThis.fetch = async () => {
    effects++; if (phase === "http") mutate();
    if (fault === "native-rejected") return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }), { status: 400 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 55, chat: { id: 7 }, message_thread_id: 42 } }));
  };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const api = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:broker"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const proxy = createTelegramBusLeaderApiProxy(api);
  const deps = { followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol,
    captureApiTransport: fault === "no-transport" ? undefined : polling.captureCurrentTransportAuthority, getCurrentLeaderEpoch: lock.getOwnedLeaderEpoch,
    captureArtifactTransport() { assert.fail("Ordinary API scope cannot borrow Artifact authority"); },
    getAllowedUserId: () => user, getTelegramProfile: () => profile,
    authorizeFollowerApiCall() { if (phase === "authorize") mutate(); return fault !== "policy-refused"; },
    callApi: (method: string, args: unknown[]) => {
      if (fault === "wire-mutation") args[1] = { chat_id: 7, message_thread_id: 42, text: "Substituted" };
      return proxy(method, args);
    },
    recordFollowerMessageOwnership() { records++; if (phase === "record") mutate(); } };
  const handle = createRawTelegramBusLeaderEnvelopeHandler(deps);
  try {
    const ack = await handle({ kind: "follower.callApi", requestId: "original", auth: "secret", instanceId: "follower", registrationGeneration: "same", apiRegistrationIncarnation: registrationIncarnation, sentAtMs: 1,
      method: "call", args: ["sendMessage", { chat_id: 7, message_thread_id: 42, text: "Original" }, { maxAttempts: 1, retrySafety: "non-idempotent" }] });
    const success = fault === "healthy";
    assert.equal(ack.kind, "bus.ack"); assert.equal(ack.kind === "bus.ack" && ack.ok, success);
    assert.equal(effects, success || phase !== "authorize" || fault === "native-rejected" ? 1 : 0, "Original authority loss cannot start or repeat a native effect: " + JSON.stringify(ack));
    assert.equal(records, success || phase === "record" ? 1 : 0);
    const code = ack.kind === "bus.ack" ? ack.error?.code : undefined;
    if (fault === "policy-refused") assert.equal(code, "follower-api-not-allowed", "Original policy rejection keeps its proven pre-HTTP meaning");
    else if (fault === "native-rejected") assert.equal(code, "stale-target", "Native exact-method rejection stays rejection, not unknown");
    else {
      assert.equal(code === "commit-unknown", !success && phase !== "authorize");
      assert.notEqual(code, "follower-api-not-allowed", "Authority loss is not a reusable pre-HTTP policy refusal");
    }
  } finally { await polling.stop(); restore(); globalThis.fetch = previous; rmSync(dir, { recursive: true, force: true }); }
});

for (const fault of ["healthy", "wrong", "missing", "replaced", "heartbeat", "unmarked", "no-transport", "old-peer", "old-peer-no-token", "no-transport-no-token"] as const)
test(`Native ordinary API binding cannot adopt another registry incarnation (${fault})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-api-reg-origin-")), ctx = { cwd: dir, sessionId: "origin" };
  const lock = createTelegramLockRuntime({ locksPath: join(dir, "owners.json"), instanceId: "leader" }), sessions = createTelegramSessionContextStore<typeof ctx>(); sessions.set(ctx);
  const polling = createTelegramLockedPollingRuntime({ lock, hasBotToken: () => true, isContextCurrent: sessions.isCurrent, getSessionId: value => value.sessionId,
    startPolling() {}, async stopPolling() {}, updateStatus() {} });
  await polling.start(ctx);
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "native-origin", capabilities: [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY] });
  const peer = fault.startsWith("old-peer") ? createTelegramBusProtocolIdentity({ runtimeBuild: "old", capabilities: [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY] }) : protocol;
  const registry = createTelegramBusFollowerRegistry(), registration = { instanceId: "source", registrationGeneration: "same", target: { chatId: 7, threadId: 42 }, protocol: peer, connectedAtMs: 1 };
  registry.register(registration); const original = registry.get("source")!.registrationIncarnation;
  if (fault === "replaced") registry.register(registration);
  if (fault === "heartbeat") registry.heartbeat("source", 20);
  let effects = 0, records = 0, authorizations = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { effects++; return new Response(JSON.stringify({ ok: true, result: { message_id: 55, chat: { id: 7 }, message_thread_id: 42 } })); };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const api = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:api-origin"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol,
    getNowMs: () => 100, captureApiTransport: fault.startsWith("no-transport") ? undefined : polling.captureCurrentTransportAuthority, getCurrentLeaderEpoch: lock.getOwnedLeaderEpoch,
    getTelegramProfile: () => "default", getAllowedUserId: () => 7, authorizeFollowerApiCall() { authorizations++; return true; },
    captureArtifactTransport() { assert.fail("API registration is not Artifact authority"); }, callApi: createTelegramBusLeaderApiProxy(api), recordFollowerMessageOwnership() { records++; } });
  try {
    const heartbeat = registry.get("source")?.lastHeartbeatMs;
    const response = await handle({ kind: "follower.callApi", requestId: "original", auth: "secret", instanceId: "source", registrationGeneration: "same", sentAtMs: 1,
      ...(fault === "missing" || fault.endsWith("no-token") ? {} : { apiRegistrationIncarnation: fault === "wrong" ? "b".repeat(48) : original }), method: "call",
      args: ["sendMessage", { chat_id: 7, message_thread_id: 42, text: "Original" }, ...(fault === "unmarked" ? [] : [{ maxAttempts: 1, retrySafety: "non-idempotent" }])] });
    assert.equal(response.kind, "bus.ack"); if (response.kind !== "bus.ack") assert.fail("No ACK");
    const accepted = fault === "healthy" || fault === "heartbeat";
    assert.equal(response.ok, accepted); assert.equal(effects, accepted ? 1 : 0); assert.equal(records, accepted ? 1 : 0);
    if (!accepted) { assert.equal(registry.get("source")?.lastHeartbeatMs, heartbeat); assert.equal(authorizations, 0); assert.notEqual(response.error?.code, "follower-api-not-allowed", "Refused native origin cannot authorize weaker fallback"); }
  } finally { await polling.stop(); restore(); globalThis.fetch = previous; rmSync(dir, { recursive: true, force: true }); }
});

for (const apiMethod of ["sendMessage", "sendRichMessage"] as const)
for (const threaded of [false, true])
for (const echo of ["complete", "legacy", "business", "legacy-business", "foreign-chat", "foreign-thread", "foreign-namespace", "bad-chat", "bad-thread", "bad-id", "missing-id"] as const)
test(`Scoped first-send ACK must not contradict the original native carrier (${apiMethod}/${threaded}/${echo})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-api-carrier-")), ctx = { cwd: dir, sessionId: "carrier" };
  const lock = createTelegramLockRuntime({ locksPath: join(dir, "owners.json"), instanceId: "leader" });
  const sessions = createTelegramSessionContextStore<typeof ctx>(); sessions.set(ctx);
  const polling = createTelegramLockedPollingRuntime({ lock, hasBotToken: () => true, isContextCurrent: sessions.isCurrent, getSessionId: value => value.sessionId,
    startPolling() {}, async stopPolling() {}, updateStatus() {} });
  await polling.start(ctx);
  const registry = createTelegramBusFollowerRegistry(), target = { chatId: 7, ...(threaded ? { threadId: 42 } : {}) };
  const protocol = createGuardedBrokerProtocol();
  const { registrationIncarnation } = registry.register({ instanceId: "follower", registrationGeneration: "original", target, protocol, connectedAtMs: 1 });
  let requests = 0, records = 0;
  const message: Record<string, unknown> = { message_id: 55, chat: { id: 7 }, ...(threaded ? { message_thread_id: 42 } : {}) };
  const business = echo === "business" || echo === "legacy-business";
  if (echo === "legacy" || echo === "legacy-business") { delete message.chat; delete message.message_thread_id; }
  if (echo === "business") message.business_connection_id = "original-business";
  if (echo === "foreign-chat") message.chat = { id: 8 };
  if (echo === "foreign-thread") message.message_thread_id = 99;
  if (echo === "foreign-namespace") message.business_connection_id = "foreign-business";
  if (echo === "bad-chat") message.chat = null;
  if (echo === "bad-thread") message.message_thread_id = null;
  if (echo === "bad-id") message.message_id = "55";
  if (echo === "missing-id") delete message.message_id;
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { requests++; return new Response(JSON.stringify({ ok: true, result: message })); };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const api = createTelegramBridgeApiRuntime({ client: createTelegramApiClient(() => "123:carrier"), tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol,
    captureApiTransport: echo === "legacy-business" ? undefined : polling.captureCurrentTransportAuthority, getCurrentLeaderEpoch: lock.getOwnedLeaderEpoch,
    getAllowedUserId: () => 7, getTelegramProfile: () => "default", authorizeFollowerApiCall: () => true,
    callApi: createTelegramBusLeaderApiProxy(api), recordFollowerMessageOwnership(record) { records++; assert.deepEqual(record.target, target); } });
  try {
    const ack = await handle({ kind: "follower.callApi", requestId: "original", auth: "secret", instanceId: "follower", registrationGeneration: "original", sentAtMs: 1,
      ...(echo === "legacy-business" ? {} : { apiRegistrationIncarnation: registrationIncarnation }),
      method: "call", args: [apiMethod, { chat_id: 7, ...(threaded ? { message_thread_id: 42 } : {}), ...(business ? { business_connection_id: "original-business" } : {}),
        ...(apiMethod === "sendMessage" ? { text: "Original" } : { rich_message: { markdown: "Original" } }) },
        ...(echo === "legacy-business" ? [] : [{ maxAttempts: 1, retrySafety: "non-idempotent" }])] });
    const valid = echo === "complete" || echo === "legacy" || business;
    assert.equal(ack.kind, "bus.ack"); assert.equal(ack.kind === "bus.ack" && ack.ok, valid);
    assert.equal(ack.kind === "bus.ack" && ack.error?.code === "commit-unknown", !valid);
    assert.equal(records, valid && !business ? 1 : 0, "A foreign/malformed ACK or business namespace cannot manufacture bot-chat ownership");
    assert.equal(requests, 1, "Uncertain first-send acknowledgements never replay");
  } finally { await polling.stop(); restore(); globalThis.fetch = previous; rmSync(dir, { recursive: true, force: true }); }
});

test("Bus leader handles follower API call envelopes for registered followers", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    connectedAtMs: 1000,
  });
  const calls: unknown[] = [];
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    getNowMs: () => 4000,
    callApi(method, args) {
      calls.push({ method, args });
      return { message_id: 44 };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:4",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "sendRichMessage",
      args: [{ chat_id: 1 }],
      sentAtMs: 4000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:4",
      ok: true,
      result: { message_id: 44 },
    },
  );
  assert.deepEqual(calls, [
    { method: "sendRichMessage", args: [{ chat_id: 1 }] },
  ]);
  assert.equal(registry.get("inst-a")?.lastHeartbeatMs, 4000);
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "missing:1",
      instanceId: "missing",
      method: "sendRichMessage",
      args: [],
      sentAtMs: 5000,
    }),
    {
      kind: "bus.ack",
      requestId: "missing:1",
      ok: false,
      message: "Unknown Telegram bus follower instance.",
    },
  );
});

test("Bus leader returns exact stale-target evidence to the owning follower", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    connectedAtMs: 1000,
  });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    callApi() {
      throw new TelegramApiStaleTargetError(
        "Telegram API sendMessage failed: HTTP 400: Bad Request: message thread not found",
        { chatId: 1, threadId: 42 },
      );
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:stale:1",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "call",
      args: [
        "sendMessage",
        { chat_id: 1, message_thread_id: 42, text: "private" },
      ],
      sentAtMs: 4000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:stale:1",
      ok: false,
      message:
        "Telegram API sendMessage failed: HTTP 400: Bad Request: message thread not found",
      error: { code: "stale-target", chatId: 1, threadId: 42 },
    },
  );
});

test("Bus leader rejects delayed API calls from a replaced follower generation", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 2000,
    registrationGeneration: "generation-new",
  });
  let apiCalls = 0;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    callApi() {
      apiCalls += 1;
      return { ok: true };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:old:1",
      instanceId: "inst-a",
      registrationGeneration: "generation-old",
      method: "call",
      args: ["sendMessage", { chat_id: 1 }],
      sentAtMs: 3000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:old:1",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.equal(apiCalls, 0);
});

test("Bus leader encodes commit-unknown API failures structurally", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    connectedAtMs: 1000,
  });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    async callApi() {
      throw new TelegramApiCommitUnknownError(
        "sendMessage",
        new Error("response lost"),
      );
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:ambiguous:1",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "call",
      args: ["sendMessage", { chat_id: 1 }],
      sentAtMs: 4000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:ambiguous:1",
      ok: false,
      message:
        "Telegram API sendMessage may have committed before transport failed.",
      error: { code: "commit-unknown", method: "sendMessage" },
    },
  );
});

test("Bus leader proxies only exact-generation traffic and preserves durable receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-exact-proxy-"));
  const followerSocketPath = join(dir, "follower.sock");
  let forwarded = 0;
  const followerServer = createTelegramBusLocalServer({
    socketPath: followerSocketPath,
    handleEnvelope(envelope) {
      forwarded += 1;
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: envelope.requestId !== "leader:rejected",
        result:
          "delivery" in envelope && envelope.delivery
            ? {
                deliveryId: envelope.delivery.deliveryId,
                sourceUpdateId: envelope.delivery.sourceUpdateId,
              }
            : undefined,
      };
    },
  });
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    busSocketPath: followerSocketPath,
    connectedAtMs: 1000,
  });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
  });
  const delivery = (sourceUpdateId: number) =>
    createTelegramBusFollowerDeliveryIdentity({
      kind: "leader.forwardMessage",
      recipientBindingKey: "manual:owner-a",
      sourceUpdateId,
    });
  try {
    await followerServer.start();
    assert.deepEqual(
      await handleEnvelope({
        kind: "leader.forwardMessage",
        requestId: "leader:1",
        recipientInstanceId: "inst-a",
        recipientRegistrationGeneration: "generation-a",
        delivery: delivery(44),
        message: { message_id: 1 },
        sentAtMs: 2000,
      }),
      {
        kind: "bus.ack",
        requestId: "leader:1",
        ok: true,
        result: { deliveryId: delivery(44).deliveryId, sourceUpdateId: 44 },
      },
    );
    assert.deepEqual(
      await handleEnvelope({
        kind: "leader.forwardMessage",
        requestId: "leader:stale",
        recipientInstanceId: "inst-a",
        recipientRegistrationGeneration: "generation-old",
        delivery: delivery(45),
        message: { message_id: 2 },
        sentAtMs: 2001,
      }),
      {
        kind: "bus.ack",
        requestId: "leader:stale",
        ok: false,
        message: "Stale Telegram bus follower registration generation.",
      },
    );
    assert.deepEqual(
      await handleEnvelope({
        kind: "bus.ack",
        requestId: "nested-response",
        ok: true,
      }),
      {
        kind: "bus.ack",
        requestId: "nested-response",
        ok: false,
        message: "Telegram bus response envelope cannot be used as a request.",
      },
    );
    const rejected = await handleEnvelope({
      kind: "leader.forwardMessage",
      requestId: "leader:rejected",
      recipientInstanceId: "inst-a",
      recipientRegistrationGeneration: "generation-a",
      delivery: delivery(46),
      message: { message_id: 3 },
      sentAtMs: 2002,
    });
    assert.equal(rejected.kind === "bus.ack" && rejected.ok, false);
    assert.equal(forwarded, 2);
    assert.equal(registry.get("inst-a")?.lastHeartbeatMs, 1000);
  } finally {
    await followerServer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader rejects unauthenticated envelopes when a secret is configured", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "inst-a", registrationGeneration: "inst-a:1", connectedAtMs: 1000 });
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    authSecret: "secret",
    getNowMs: () => 2000,
  });
  const probe = await handleEnvelope({ kind: "bus.probe", requestId: "probe", auth: "secret" });
  assert.equal(probe.kind === "bus.ack" && probe.ok, true);

  for (const envelope of [
    {
      kind: "follower.register" as const,
      requestId: "inst-a:1",
      registration: {
        instanceId: "inst-a",
        connectedAtMs: 1000,
        registrationGeneration: "inst-a:1",
      },
    },
    {
      kind: "follower.heartbeat" as const,
      requestId: "inst-a:2",
      instanceId: "inst-a",
      registrationGeneration: "inst-a:1",
      sentAtMs: 2000,
    },
    {
      kind: "follower.callApi" as const,
      requestId: "inst-a:3",
      instanceId: "inst-a",
      method: "call",
      args: ["sendMessage", {}],
      sentAtMs: 3000,
    },
    {
      kind: "leader.forwardMessage" as const,
      requestId: "leader:4",
      recipientInstanceId: "inst-a",
      recipientRegistrationGeneration: "inst-a:1",
      delivery: createTelegramBusFollowerDeliveryIdentity({
        kind: "leader.forwardMessage",
        recipientBindingKey: "manual:owner-a",
        sourceUpdateId: 1,
      }),
      message: { message_id: 1 },
      sentAtMs: 4000,
    },
  ]) {
    assert.deepEqual(await handleEnvelope(envelope), {
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: false,
      message: "Unauthorized Telegram bus envelope.",
    });
  }
  assert.equal(registry.get("inst-a")?.lastHeartbeatMs, 1000);
});

test("Bus leader generation-fences agent message routing", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 1000,
    registrationGeneration: "generation-a",
    target: { chatId: 100, threadId: 42 },
  });
  const routed: unknown[] = [];
  const handle = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    resolveAgentTarget: (_follower, selector) =>
      selector.threadName === "Hazel"
        ? { chatId: 100, threadId: 99 }
        : undefined,
    routeAgentMessage: (follower, message) => {
      routed.push({ follower: follower.instanceId, message });
    },
  });
  assert.deepEqual(
    await handle({
      kind: "follower.resolveAgentTarget",
      requestId: "resolve",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      selector: { threadName: "Hazel" },
      sentAtMs: 2000,
    }),
    {
      kind: "bus.ack",
      requestId: "resolve",
      ok: true,
      result: { chatId: 100, threadId: 99 },
    },
  );
  const message = {
    target: { chatId: 100, threadId: 99 },
    messageId: 8,
    text: "Review",
  };
  assert.deepEqual(
    await handle({
      kind: "follower.routeAgentMessage",
      requestId: "route",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      message,
      sentAtMs: 3000,
    }),
    { kind: "bus.ack", requestId: "route", ok: true },
  );
  assert.deepEqual(routed, [{ follower: "inst-a", message }]);
  assert.deepEqual(
    await handle({
      kind: "follower.routeAgentMessage",
      requestId: "stale",
      instanceId: "inst-a",
      registrationGeneration: "old",
      message,
      sentAtMs: 4000,
    }),
    {
      kind: "bus.ack",
      requestId: "stale",
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    },
  );
  assert.equal(routed.length, 1);
});

test("Bus leader authorizes scoped follower API calls", async () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "inst-a",
    connectedAtMs: 1000,
    registrationGeneration: "generation-a",
    target: { chatId: 100, threadId: 42 },
  });
  const calls: unknown[] = [];
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    followerRegistry: registry,
    authorizeFollowerApiCall({ follower, method, args }) {
      const body = args[1] as Record<string, unknown> | undefined;
      return (
        follower.target?.chatId === 100 &&
        body?.chat_id === 100 &&
        body?.message_thread_id === 42 &&
        (
          (method === "call" && args[0] === "sendMessage") ||
          (method === "callMultipart" && args[0] === "sendVoice")
        )
      );
    },
    callApi(method, args) {
      calls.push({ method, args });
      return { ok: true };
    },
  });

  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:allowed",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "call",
      args: ["sendMessage", { chat_id: 100, message_thread_id: 42 }],
      sentAtMs: 2000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:allowed",
      ok: true,
      result: { ok: true },
    },
  );
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:voice",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "callMultipart",
      args: [
        "sendVoice",
        { chat_id: 100, message_thread_id: 42 },
        "voice",
        "C:\\Temp\\voice output.ogg",
        "voice output.ogg",
      ],
      sentAtMs: 2500,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:voice",
      ok: true,
      result: { ok: true },
    },
  );
  assert.deepEqual(
    await handleEnvelope({
      kind: "follower.callApi",
      requestId: "inst-a:denied",
      instanceId: "inst-a",
      registrationGeneration: "generation-a",
      method: "call",
      args: ["deleteMessage", { chat_id: 999 }],
      sentAtMs: 3000,
    }),
    {
      kind: "bus.ack",
      requestId: "inst-a:denied",
      ok: false,
      message: "Telegram bus API call is not allowed for this follower.",
      error: { code: "follower-api-not-allowed", method: "deleteMessage" },
    },
  );
  assert.deepEqual(calls, [
    {
      method: "call",
      args: ["sendMessage", { chat_id: 100, message_thread_id: 42 }],
    },
    {
      method: "callMultipart",
      args: [
        "sendVoice",
        { chat_id: 100, message_thread_id: 42 },
        "voice",
        "C:\\Temp\\voice output.ogg",
        "voice output.ogg",
      ],
    },
  ]);
});

test("Bus leader assembly wires provisioners, reconciliation, API, and runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-leader-assembly-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const events: string[] = [];
  let syncState = {};
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: {
      socketPath,
      followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling: () => {
        events.push("poll-start");
      },
      stopPolling: () => {
        events.push("poll-stop");
      },
    },
    getAllowedUserId: () => undefined,
    instanceId: "leader-a",
    topicTargetStore: store,
    callApi: async <TResponse>() => ({ ok: true }) as TResponse,
    callMultipart: async () => ({ ok: true }),
    downloadFile: async () => undefined,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    setLeaderTarget: () => undefined,
    recordRuntimeEvent: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await runtime.stopPolling();
    assert.deepEqual(events, ["poll-start", "poll-stop"]);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader assembly holds chat admission through leader target provisioning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-leader-admission-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const admission = createTelegramWorkspaceAdmissionLedger({
    path: join(dir, "workspace-admission.json"),
    profileKey: "profile:bus",
    owner: {
      processId: process.pid,
      processBirthId: `${process.pid}:bus-admission-test`,
    },
    getProcessLiveness: () => "alive",
  });
  let observedAdmission = false;
  let createdTitle: unknown;
  let displayEdits = 0;
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: {
      socketPath,
      followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {},
      stopPolling() {},
    },
    getAllowedUserId: () => 7,
    instanceId: "leader-admitted",
    getCwd: () => "/repo/extensions",
    getCurrentLeaderEpoch: () => 1,
    getThreadDisplayMode: () => "directories",
    topicTargetStore: store,
    getWorkspaceAdmission: () => admission,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      if (method === "createForumTopic") {
        createdTitle = body.name;
        const lease = admission.read().leases[0];
        observedAdmission =
          lease?.operationKind === "workspace.provision-leader" &&
          lease.scope.kind === "chat" &&
          lease.scope.chatId === 7;
        const fence = admission.acquireRetirementFence({
          operationId: "leader-provision-race-fence",
          retirementIntentId: "leader-provision-race-intent",
          bindingKey: "leader-provision-race-binding",
          slot: "A",
          target: { chatId: 7, threadId: 42 },
          leaderEpoch: 1,
          retirementRequestedAtMs: 1,
        });
        assert.deepEqual(fence, { kind: "blocked", reason: "admission-active" });
        return { message_thread_id: 42 } as TResponse;
      }
      if (method === "editForumTopic") displayEdits++;
      if (method === "sendMessage") {
        assert.equal(body.text, "<b>📡 Instance <i>extensions</i> connected.</b>");
      }
      return true as TResponse;
    },
    callMultipart: async () => true,
    downloadFile: async () => undefined,
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget() {},
    recordRuntimeEvent() {},
  });
  try {
    await runtime.startPolling("ctx");
    assert.equal(observedAdmission, true);
    assert.equal(createdTitle, "extensions");
    assert.equal(store.getWorkspaceBinding("/repo/extensions")?.displayTitle,
      "extensions");
    assert.deepEqual(await runtime.reconcileThreadDisplay?.(), { changed: 0 });
    assert.equal(displayEdits, 0);
    await assert.rejects(
      runtime.renameLeaderThreadAdmitted(
        "WrongTarget",
        { chatId: 7, threadId: 99 },
      ),
      /target changed/,
    );
    assert.equal(displayEdits, 0);
    await runtime.runWorkspaceOperation!(
      {
        operationId: "route-name-command",
        operationKind: "workspace.route-unbound-thread",
        scopes: [{ kind: "profile" }],
      },
      async () => {
        assert.equal(
          admission.read().leases.some(
            (lease) => lease.operationKind === "workspace.route-unbound-thread",
          ),
          true,
        );
        await runtime.renameLeaderThreadAdmitted(
          "Azure",
          { chatId: 7, threadId: 42 },
        );
      },
    );
    assert.equal(store.getWorkspaceBinding("/repo/extensions")?.manualThreadName, "Azure");
    assert.deepEqual(admission.read().leases, []);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader assembly blocks Workspace mutations behind a retained retirement fence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-leader-mutation-fence-"));
  const admission = createTelegramWorkspaceAdmissionLedger({
    path: join(dir, "workspace-admission.json"),
    profileKey: "profile:bus-mutations",
    owner: {
      processId: process.pid,
      processBirthId: `${process.pid}:bus-mutation-test`,
    },
    getProcessLiveness: () => "alive",
  });
  const fence = admission.acquireRetirementFence({
    operationId: "retained-mutation-fence",
    retirementIntentId: "retained-mutation-intent",
    bindingKey: "retained-mutation-binding",
    slot: "A",
    target: { chatId: 7, threadId: 42 },
    leaderEpoch: 1,
    retirementRequestedAtMs: 1,
  });
  assert.equal(fence.kind, "acquired");
  let mode: TelegramThreadDisplayMode = "names";
  let mutationRan = false;
  let apiCalls = 0;
  let stateReads = 0;
  const topicTargetStore = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const list = topicTargetStore.list.bind(topicTargetStore);
  topicTargetStore.list = () => { stateReads++; return list(); };
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: {
      socketPath: join(dir, "bus.sock"),
      followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {},
      stopPolling() {},
    },
    getAllowedUserId: () => 7,
    instanceId: "leader-fenced",
    getTelegramProfile: () => "default",
    getThreadDisplayMode: () => mode,
    async persistThreadDisplayMode(nextMode) {
      mode = nextMode;
    },
    getCurrentLeaderEpoch: () => 1,
    topicTargetStore,
    getWorkspaceAdmission: () => admission,
    async callApi<TResponse>() {
      apiCalls++;
      return true as TResponse;
    },
    callMultipart: async () => true,
    downloadFile: async () => undefined,
    getSyncState: () => ({}),
    setSyncState() {},
    setLeaderTarget() {},
    recordRuntimeEvent() {},
  });
  try {
    await assert.rejects(
      runtime.runWorkspaceOperation!(
        {
          operationId: "blocked-generic-mutation",
          operationKind: "workspace.test-mutation",
          scopes: [{ kind: "profile" }],
        },
        async () => {
          mutationRan = true;
        },
      ),
      /blocked by retirement/u,
    );
    await assert.rejects(
      runtime.renameLeaderThread!("Renamed"),
      /blocked by retirement/u,
    );
    assert.equal(stateReads, 0, "retirement admission refuses before reading Thread state");
    await assert.rejects(
      runtime.reconcileThreadDisplay!(),
      /blocked by retirement/u,
    );
    await assert.rejects(
      runtime.setThreadDisplayMode!("letters"),
      /blocked by retirement/u,
    );
    assert.equal(mutationRan, false);
    assert.equal(mode, "names");
    assert.equal(apiCalls, 0);
  } finally {
    if (fence.kind === "acquired") {
      admission.releaseUnissuedRetirementFence(fence.fence);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader assembly serializes follower provisioning through its shared Workspace gate", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-workspace-gate-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const startedAt = performance.now(), stages: Array<{ stage: string; elapsedMs: number }> = [];
  const trace = (stage: string) => {
    if (stages.length < 24) stages.push({ stage, elapsedMs: Math.round(performance.now() - startedAt) });
  };
  const persist = store.persist.bind(store);
  store.persist = async () => {
    trace("persist-start");
    try { await persist(); } finally { trace("persist-end"); }
  };
  let allowedUserId: number | undefined;
  const calls: string[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    getAllowedUserId: () => allowedUserId, instanceId: "leader", topicTargetStore: store,
    captureWorkspaceExternalProtection: () => ({ liveOwner: "clear",
      acceptedWork: "clear", deliveryAuthority: "unknown" }),
    async callApi<TResponse>(method: string) {
      calls.push(method);
      return (method === "createForumTopic" ? { message_thread_id: 42 } : { ok: true }) as TResponse;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  try {
    trace("start-polling");
    await runtime.startPolling("ctx");
    trace("polling-ready");
    assert.equal(typeof runtime.captureWorkspaceExternalProtection, "function");
    allowedUserId = 7;
    const blocker = runtime.runWorkspaceOperation!({
      operationId: "test-blocker",
      operationKind: "workspace.test-blocker",
      scopes: [{ kind: "profile" }],
    }, async () => {
      entered?.();
      await held;
    });
    await started;
    trace("blocker-entered");
    const registration = sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.register", requestId: "follower:1",
      registration: { instanceId: "follower", registrationGeneration: "follower:1",
        cwd: "/repo", sessionId: "session-a", connectedAtMs: 1,
        protocol: TEST_BUS_PROTOCOL_IDENTITY },
    } });
    trace("registration-started");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 0);
    trace("release-blocker");
    release?.();
    await blocker;
    trace("blocker-finished");
    const response = await registration;
    trace("registration-acknowledged");
    assert.ok(response?.kind === "bus.ack");
    assert.equal(response.ok, true);
    assert.equal(calls.includes("createForumTopic"), true);
  } catch (error) {
    throw new Error(`Workspace gate fixture failed. stages=${JSON.stringify(stages)}`, { cause: error });
  } finally {
    release?.();
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
    t.diagnostic(`Workspace gate fixture stages=${JSON.stringify(stages)}`);
  }
});

test("Workspace rotation integrates leader and follower allocation without bypassing admission", async (t) => {
  for (const scenario of ["leader", "followers", "private-unreachable", "recent", "unknown-delete", "old-reader",
    "registered-full", "registered-old", "detached-fallback", "pruned-oldest", "pruned-wait-replaced", "pruned-release-loss", "pruned-no-observation", "pruned-after-window", "pruned-writer-protected",
    "pruned-replaced", "pruned-at-cutoff", "cold-opaque-id", "cold-live-pid", "cold-successor", "cold-window",
    "independent-cycles", "independent-reverse-tie", "independent-detached-tie", "independent-future",
    "independent-reserved", "independent-all-held", "independent-claim-loss",
    "independent-queued", "independent-at-cutoff", "independent-heartbeat-cutoff", "independent-fresh-heartbeat", "independent-free-on-recheck",
    "independent-wait", "independent-acquire-session", "independent-release-session", "independent-acquire-epoch", "independent-release-epoch",
    "independent-after-create-busy", "independent-publish-busy",
    "independent-delete", "independent-delete-restored", "independent-pruned-old-reader"] as const) {
    await t.test(scenario, async (t) => {
      const rounds = scenario === "independent-cycles" ? 52 : scenario === "independent-reverse-tie" ? 1 : 0;
      let reconciled: ReturnType<typeof Promise.withResolvers<void>>;
      const pruned = scenario.startsWith("pruned-");
      const cold = scenario.startsWith("cold-");
      const registered = scenario === "registered-old" || scenario === "detached-fallback";
      const independent = scenario.startsWith("independent-");
      const failedCleanup = scenario === "unknown-delete" || scenario === "private-unreachable";
      const freeOnRecheck = scenario === "independent-free-on-recheck";
      const reservedZ = freeOnRecheck || scenario === "independent-reserved";
      const allHeld = scenario === "independent-all-held";
      const detachedTie = scenario === "independent-detached-tie";
      const incompatiblePruned = scenario === "independent-pruned-old-reader";
      const afterWindow = scenario === "pruned-after-window";
      const unobserved = scenario === "pruned-no-observation" || afterWindow;
      const mixed = cold || pruned || registered || independent || scenario === "registered-full";
      const coldInstanceId = scenario === "cold-live-pid" ? `${process.pid}:1` : "cold-owner";
      let leaderNow = Date.now();
      const cutoff = scenario === "independent-at-cutoff" || scenario === "independent-heartbeat-cutoff";
      const victimUse = leaderNow - (afterWindow ? 15_999 :
        scenario === "independent-at-cutoff" || scenario === "pruned-at-cutoff" ? 24_000 : 120_000);
      const olderAlternative = !cutoff && !incompatiblePruned && !afterWindow && scenario !== "pruned-wait-replaced" && scenario !== "independent-future";
      const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test", capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE, TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION, TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
        ...(scenario === "old-reader" ? [] : [TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT])] });
      const dir = mkdtempSync(join(tmpdir(), "pi-telegram-rotation-"));
      const socketPath = join(dir, "bus.sock");
      const delayed = ["pruned-oldest", "pruned-wait-replaced", "pruned-release-loss"].includes(scenario);
      const pressureWait = /^independent-(wait|(?:acquire|release)-(?:session|epoch))$/.test(scenario);
      let generation = 1, claims = 0, releases = 0, cleanups = 0, deferred = 0;
      let epoch = 1, pendingState: "acquire" | "release" | undefined;
      const waits: string[] = [];
      const admission = createTelegramWorkspaceAdmissionLedger({
        path: join(dir, "admission.json"), profileKey: "default",
        ...(delayed || pressureWait ? {
          stateProfile: "default", profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
          stateTransaction<T>(path: string, run: () => T, options?: { attempts?: number }) {
            if (pendingState) {
              waits.push(pendingState);
              const phase = pendingState;
              pendingState = undefined;
              if (scenario === `independent-${phase}-session`) queueMicrotask(() => { generation++; });
              if (scenario === `independent-${phase}-epoch` || (scenario === "pruned-release-loss" && phase === "release"))
                queueMicrotask(() => { epoch++; });
              if (scenario === "pruned-wait-replaced" && phase === "acquire") queueMicrotask(replaceVictim);
              return withTelegramRuntimeStateTransaction(path, () => withTelegramRuntimeStateTransaction(path, run, options));
            }
            return withTelegramRuntimeStateTransaction(path, run, options);
          },
        } : {}),
        owner: { processId: process.pid, processBirthId: `${process.pid}:rotation` },
        getProcessLiveness: () => "alive",
      });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => admission });
      const statePath = join(dir, "state.json");
      const lock = createTelegramLockRuntime({ statePath, key: () => "default", pid: process.pid,
        instanceId: "leader", runtimeGeneration: 1, isProcessAlive: () => true });
      if (pruned || independent) lock.acquire({ cwd: "/leader" });
      const storage = { path: statePath, ...(reservedZ ? { getNowMs: () => leaderNow } : {}),
        ...(pruned || independent ? { telegramProfile: "default", consolidated: {
        captureAuthority() {
          const epoch = lock.getOwnedLeaderEpoch();
          return epoch === undefined ? undefined : () => lock.owns() && lock.getOwnedLeaderEpoch() === epoch;
        },
        publishIfOwned: lock.publishStateSectionIfOwned!,
      } } : {}) };
      const store = createTelegramTopicTargetStore({ ...storage,
        getExternalReservedSlots: allHeld ? () => Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ") : admission.listReservedSlots,
        ...(rounds ? { getNowMs: () => leaderNow } : {}) });
      const hostProfileKey = rounds || cutoff ? "profile:default:manual:leader" : "default";
      const victimProfileKey = pruned || independent ? "profile:default:manual:victim-process" : "manual:victim-process";
      for (let seed = 0; seed < (reservedZ ? 25 : 26); seed++) {
        const index = scenario === "independent-reverse-tie" ? 25 - seed : seed;
        const cycleUse = index === 0 ? leaderNow - 240_000 : index < 3 ? victimUse : victimUse + index;
        // This stable identity ranks B ahead of C at the same timestamp, unlike the cycle fixture.
        const session = detachedTie && index === 1 ? "old-session-b" : independent && index !== 2 ? `old-session-${index}` : "old-session";
        store.upsertWorkspaceBinding({
          ...createTelegramWorkspaceBindingIdentity(`/old/${index}`, 0, session)!,
          target: { chatId: 7, threadId: 100 + index }, slot: String.fromCharCode(65 + index),
          ...(mixed && (index === 0 || index === 2) ? {} : { inactiveSinceMs: scenario === "recent" ? leaderNow - 1_000 : index === 1 ? 1 : index + 100 }),
          ...(mixed && !(scenario === "detached-fallback" && index === 1) ? {
            lastMeaningfulUseAtMs: rounds || detachedTie ? cycleUse :
              scenario === "independent-future" && index === 2 ? leaderNow + 1 : index === 0 && cutoff ? leaderNow - 120_000 :
              index === 2 ? victimUse : leaderNow - (index === 1 && olderAlternative ? 90_000 : 10_000),
          } : {}),
          updatedAtMs: 200,
          threadName: `Workspace${index}`, displayTitle: String.fromCharCode(65 + index),
          ...(mixed && index === 2 ? { journalSources: [
            { sessionId: "old-session", recipientBindingKey: victimProfileKey },
            ...(scenario === "pruned-writer-protected" ? [{ sessionId: "old-session", recipientBindingKey: "manual:unrelated" }] : []),
          ] } : {}),
          ...(rounds && index !== 2 ? { journalSources: [{ sessionId: `old-session-${index}`, recipientBindingKey: `source-${index}` }] } : {}),
          journalBindingKeys: [], journalBindingsComplete: true,
        });
      }
      const registry = createTelegramBusFollowerRegistry();
      const victimTarget = { chatId: 7, threadId: 102 };
      if (mixed) {
        store.upsert({ profileKey: hostProfileKey, instanceId: "leader", slot: "A",
          target: { chatId: 7, threadId: 100 }, status: "active", createdAtMs: 1, updatedAtMs: 1 });
        store.upsert({ profileKey: victimProfileKey, instanceId: cold ? coldInstanceId : "victim", slot: "C",
          target: victimTarget, status: "active", createdAtMs: 1, updatedAtMs: 1 });
      }
      if (reservedZ) store.reserveThread({ slot: "Z", target: { chatId: 7, threadId: 125 }, reason: "fixture",
        createdAtMs: leaderNow, updatedAtMs: leaderNow, expiresAtMs: leaderNow + 1_000 });
      await store.persist();
      let allowedUserId = scenario === "leader" ? 7 : undefined;
      let nextTarget = 1000;
      let replacements = 0;
      function replaceVictim() {
        registry.register({ instanceId: "successor", profileKey: "manual:successor", target: victimTarget,
          cwd: "/old/2", sessionId: "old-session", slot: "C", connectedAtMs: leaderNow, registrationGeneration: "successor:1", protocol });
        registry.remove("successor");
        replacements++;
      }
      const observedPrune = Promise.withResolvers<void>();
      const observedDeletion = Promise.withResolvers<void>();
      const allowCleanup = Promise.withResolvers<boolean>();
      let unconfirmed = 0;
      const effects: string[] = [];
      const victimReader = { instanceId: "victim", profileKey: victimProfileKey, sessionId: "old-session",
        cwd: "/old/2", target: victimTarget, slot: "C" };
      const emptyJournal = () => {
        const read = () => ({ entries: [] });
        return { journal: { read }, readForProtection: read };
      };
      const observer = createTelegramWorkspaceExternalProtectionCapture({
        listFollowers: registry.list, getActiveTurnTarget: () => undefined, getQueuedItems: () => [],
        resolveLeaderJournal: emptyJournal, createFollowerJournalResolver: () => emptyJournal,
        createSessionJournalResolver: () => emptyJournal,
        getJournalWriterProtection(key) {
          if (key !== victimReader.profileKey && key !== "manual:unrelated") return "unknown";
          process.kill(process.pid, 0);
          return "protected";
        },
        getDeliveryAuthorityProtection: () => "clear",
      });
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry,
          getNowMs: () => leaderNow, ...(cold || unobserved || scenario === "pruned-at-cutoff" ? { followerStaleAfterMs: 8000 } : {}),
          ...((pruned && !unobserved) || incompatiblePruned ? { followerPruneIntervalMs: 5 } : {}),
          ...(rounds ? { followerPruneIntervalMs: 60_000 } : {}),
          protocolIdentity: protocol, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => allowedUserId, instanceId: "leader",
        getCwd: () => scenario === "leader" ? "/fresh-leader" : undefined,
        getSessionId: () => "fresh-session",
        topicTargetStore: store, getCurrentLeaderEpoch: () => epoch, getSessionGeneration: () => generation,
        ...(scenario === "recent" ? { getThreadDisplayMode: () => "letters" as const } : {}),
        getWorkspaceAdmission: () => admission,
        runWorkspaceOperation(meta, action) {
          const result = operations.run(meta, action);
          if (rounds && meta.operationKind === "workspace.reconcile-follower-provision") {
            const pending = reconciled;
            void result.then(() => pending.resolve(), pending.reject);
          }
          return result;
        },
        captureWorkspaceExternalProtection: () => { throw new Error("Fresh assignment must not consult queue custody"); },
        workspaceRotation: {
          getAdmission() {
            if ((pressureWait || delayed) && claims && !waits.length) pendingState = "acquire";
            return admission;
          },
          runExclusive: operations.runExclusive,
          ...(failedCleanup ? { shouldDeleteReleasedThread: () => allowCleanup.promise } : {}),
          ...(independent && scenario !== "independent-queued" ? {
            settleReleasedJournalSources() {
              cleanups++;
              const error = new Error("Old journal is unreadable");
              if (scenario === "independent-delete") throw error;
              return Promise.reject(error);
            },
            shouldDeleteReleasedThread: () => scenario === "independent-delete" || scenario === "independent-delete-restored",
          } : {}),
          async deleteThread(authorize) {
            if (scenario === "independent-delete-restored") {
              const permit = admission.read().leases.find(lease => lease.operationKind === "workspace.delete-released-thread");
              assert.deepEqual(permit?.scope, { kind: "target", target: victimTarget });
              // Inject competing target ownership at the transport boundary. Normal
              // binding mutators refuse the old target while its tombstone is present.
              const bindings = store.listWorkspaceBindings();
              const probe = t.mock.method(store, "listWorkspaceBindings", () => [...bindings,
                { ...createTelegramWorkspaceBindingIdentity("/restored", 0, "restored")!, target: victimTarget, updatedAtMs: leaderNow }]);
              try { assert.throws(authorize, /lost its exact target/u); }
              finally { probe.mock.restore(); }
              return observedDeletion.resolve();
            }
            const target = authorize();
            const permit = admission.read().leases.find(lease => lease.operationKind === "workspace.delete-released-thread" &&
              lease.scope.kind === "target" && lease.scope.target.threadId === target.threadId);
            assert.deepEqual(permit?.scope, { kind: "target", target });
            assert.throws(authorize, /lost its exact target/u);
            assert.equal(store.isRetiredWorkspaceTarget(target), true);
            assert.equal(store.getWorkspaceBindingByTarget(target), undefined);
            effects.push(`delete:${target.threadId}`);
            if (independent) {
              assert.equal(scenario, "independent-delete");
              assert.deepEqual(target, victimTarget);
              return observedDeletion.resolve();
            }
            if (scenario === "unknown-delete") throw new Error("lost delete acknowledgement");
            if (scenario === "private-unreachable") throw Object.assign(
              new Error("Bad Request: message thread not found"), { status: 400, requestTarget: target },
            );
          },
        },
        async callApi<TResponse>(method: string, body: Record<string, unknown>) {
          if (method === "editForumTopic" && Number(body.message_thread_id) < 126) {
            assert.ok(admission.read().leases.length > 0, "display repair uses fresh profile admission");
            effects.push(`edit:${body.message_thread_id}:${body.name}`);
          }
          if (method === "createForumTopic") {
            assert.equal(admission.read().fence, undefined);
            assert.ok(admission.read().leases.length > 0);
            effects.push("create");
            return { message_thread_id: nextTarget++ } as TResponse;
          }
          return true as TResponse;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
        recordRuntimeEvent(_zone, _event, details) {
          if (details?.phase === "follower-pruned") observedPrune.resolve();
          if (details?.phase === "pressure-journal-cleanup") deferred++;
          if (failedCleanup && details?.phase === "pressure-cleanup" && ++unconfirmed === 2) observedDeletion.resolve();
        },
      });
      const register = (instanceId: string, options: { restore?: boolean; cwd?: string; sessionId?: string; demandNewConnection?: boolean } = {}) => {
        const { restore = false, cwd = `/fresh/${instanceId}`, sessionId = "fresh-session", demandNewConnection = false } = options;
        return sendTelegramBusLocalEnvelope({ socketPath, envelope: {
          kind: restore ? "follower.restoreWorkspace" : "follower.register", requestId: `${instanceId}:1`,
          ...(demandNewConnection && !restore ? { demandNewConnection: true as const } : {}),
          registration: { instanceId, cwd, sessionId, registrationGeneration: `${instanceId}:1`,
            ...(rounds ? { profileKey: `profile:default:manual:${instanceId}` } : {}),
            connectedAtMs: 1, protocol },
        } });
      };
      try {
        if (scenario === "leader") {
          const claim = t.mock.method(store, "claimWorkspaceIdentity");
          const activate = t.mock.method(store, "markWorkspaceBindingActiveByTarget");
          await assert.rejects(runtime.startPolling("ctx"), /capacity|slot/iu);
          await assert.rejects(runtime.startPolling("ctx", "exact-thread", true), /remembered session binding/iu);
          assert.deepEqual(effects, []);
          assert.ok(claim.mock.calls.every(({ arguments: args }) => args[3]?.explicitReconnect !== true));
          await runtime.startPolling("ctx", undefined, true);
          assert.equal(claim.mock.calls.at(-1)?.arguments[3]?.explicitReconnect, true);
          assert.equal(activate.mock.calls.at(-1)?.arguments[1]?.explicitReconnect, true);
        } else {
          await runtime.startPolling("ctx");
        }
        allowedUserId = 7;
        if (pressureWait || delayed) {
          const claim = store.claimWorkspaceIdentity.bind(store);
          t.mock.method(store, "claimWorkspaceIdentity", (...args: Parameters<typeof claim>) => {
            claims++;
            return claim(...args);
          });
          const release = store.releaseWorkspaceSlot.bind(store);
          t.mock.method(store, "releaseWorkspaceSlot", async (...args: Parameters<typeof release>) => {
            assert.deepEqual(admission.read().leases.map(row => [row.operationKind, row.scope]),
              [["workspace.release-inactive-slot", { kind: "profile" }]]);
            releases++;
            const result = await release(...args);
            pendingState = "release";
            return result;
          });
        }
        if (independent) {
          if (cutoff || rounds) {
            // The registered Worker host stays excluded even when it is the oldest assignment.
            registry.register({ instanceId: "leader", profileKey: hostProfileKey, slot: "A", target: { chatId: 7, threadId: 100 },
              cwd: "/old/0", sessionId: "old-session-0", connectedAtMs: leaderNow - (rounds ? 240_000 : 120_000), registrationGeneration: "host:1", protocol });
          }
          registry.register({ instanceId: "victim", profileKey: victimProfileKey, target: victimTarget,
            cwd: "/old/2", sessionId: "old-session", slot: "C", pid: process.pid,
            connectedAtMs: cutoff ? leaderNow - 120_000 : victimUse, registrationGeneration: "victim:1", protocol: incompatiblePruned
              ? createTelegramBusProtocolIdentity({ runtimeBuild: "old", capabilities: protocol.capabilities.filter(value => value !== TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT) })
              : protocol });
          if (incompatiblePruned) {
            registry.heartbeat("victim", victimUse);
            await waitForUnrefBackgroundTask(observedPrune.promise, "old reader pruning", 2_000);
            assert.equal(registry.get("victim"), undefined);
          }
          assert.equal(store.hasPublishedFollowerBinding(victimReader), true);
          if (rounds) {
            // A is oldest but owns the leader. Registered C ties detached B and wins in either input order.
            const host = registry.get("leader")!;
            const letters = "CBDEFGHIJKLMNOPQRSTUVWXYZ";
            const history: TelegramWorkspaceJournalSource[] = [];
            const deadline = performance.now() + 20_000;
            for (let i = 0; i < rounds; i++) {
              const slot = letters[i % letters.length]!;
              const before = store.listWorkspaceBindings();
              const victim = before.find(row => row.slot === slot)!;
              const old = registry.list().find(row => row.slot === slot);
              const source = victim.journalSources![0]!;
              if (i >= letters.length) assert.ok(old, "second lap must replace registered holders");
              if (old) assert.deepEqual(source, { sessionId: old.sessionId, recipientBindingKey: old.profileKey });
              if (i % letters.length === 0) {
                for (const restore of [false, true]) {
                  const ack = await register(`ordinary-${i}-${restore}`, { restore });
                  assert.ok(ack?.kind === "bus.ack" && !ack.ok);
                }
                assert.deepEqual(store.listWorkspaceBindings(), before);
                assert.equal(effects.length, i);
              }
              assert.equal(store.canReplayWorkspaceJournalSource(source), true);
              reconciled = Promise.withResolvers<void>();
              const id = `cycle-${i}`;
              const ack = await register(id, { sessionId: `session-${i}`, demandNewConnection: true });
              assert.ok(ack?.kind === "bus.ack" && ack.ok, `rotation ${i}: ${JSON.stringify(ack)}`);
              await waitForUnrefBackgroundTask(reconciled.promise, `rotation ${i} reconciliation`, deadline - performance.now());
              const fresh = registry.get(id)!;
              const reopened = createTelegramTopicTargetStore(storage);
              await reopened.load();
              const rows = reopened.listWorkspaceBindings();
              assert.equal(rows.length, 26);
              assert.equal(new Set(rows.map(row => row.slot)).size, 26);
              assert.equal(fresh.slot, slot);
              assert.equal(fresh.target?.threadId, 1000 + i);
              assert.equal(reopened.getWorkspaceBindingByTarget(fresh.target!)?.slot, slot);
              assert.equal(reopened.getWorkspaceBindingByTarget(victim.target), undefined);
              assert.ok(reopened.isRetiredWorkspaceTarget(victim.target));
              assert.ok(reopened.isRetiredWorkspaceJournalSource(source, admission.getProfileKey()));
              assert.equal(reopened.canReplayWorkspaceJournalSource(source), false);
              assert.deepEqual(registry.get("leader"), host);
              assert.equal(reopened.getWorkspaceBindingByTarget(host.target!)?.slot, "A");
              if (old) assert.equal(registry.get(old.instanceId), undefined);
              assert.deepEqual(effects, Array(i + 1).fill("create"));
              history.push(source);
              leaderNow += 1_100; // Each of the 25 nonleaders ages past 24 seconds before its next lap.
            }
            for (const source of history) assert.equal(store.canReplayWorkspaceJournalSource(source), false);
            return;
          }
          if (scenario === "independent-claim-loss") {
            const claim = store.claimWorkspaceIdentity.bind(store);
            t.mock.method(store, "claimWorkspaceIdentity", (...args: Parameters<typeof claim>) => {
              const result = claim(...args);
              if (!result) epoch++;
              return result;
            });
          }
          if (scenario === "independent-fresh-heartbeat") {
            const releaseSlot = store.releaseWorkspaceSlot.bind(store);
            t.mock.method(store, "releaseWorkspaceSlot", (...args: Parameters<typeof releaseSlot>) => {
              registry.heartbeat("victim", leaderNow);
              return releaseSlot(...args);
            });
          }
          if (freeOnRecheck) {
            const capture = store.captureWorkspaceSlotOccupancy.bind(store);
            t.mock.method(store, "captureWorkspaceSlotOccupancy", (...args: Parameters<typeof capture>) => {
              assert.ok(admission.read().leases.some(lease => lease.operationKind === "workspace.release-inactive-slot"));
              leaderNow += 1_000;
              return capture(...args);
            });
          }
          const busy = scenario === "independent-after-create-busy" || scenario === "independent-publish-busy";
          let blocked = 0;
          if (busy) {
            // Hold the real State mutex only for the synchronous entry attempt, never across the wait.
            const contend = (run: () => void | Promise<void>) => {
              if (blocked || !effects.includes("create")) return run();
              assert.equal(registry.get("fresh"), undefined);
              assert.equal(store.isRetiredWorkspaceTarget(victimTarget), true);
              blocked++;
              return withTelegramRuntimeStateTransaction(statePath, run);
            };
            if (scenario === "independent-after-create-busy") {
              const check = store.assertWorkspaceRestoreRegistration;
              store.assertWorkspaceRestoreRegistration = (...args) => contend(() => check(...args));
            } else {
              const commit = store.commitWorkspaceRestoreRegistration;
              store.commitWorkspaceRestoreRegistration = (...args) => contend(() => commit(...args));
            }
          }
          const source = { sessionId: "old-session", recipientBindingKey: victimProfileKey };
          if (cutoff) {
            // Either recorded use or a newer heartbeat sets the same strict cutoff.
            if (scenario === "independent-heartbeat-cutoff") registry.heartbeat("victim", leaderNow - 24_000);
            const refused = await register("at-limit", { demandNewConnection: true });
            assert.ok(refused?.kind === "bus.ack" && !refused.ok, JSON.stringify(refused));
            assert.equal(store.hasPublishedFollowerBinding(victimReader), true);
            assert.equal(store.canReplayWorkspaceJournalSource(source), true);
            assert.deepEqual(effects, []);
            leaderNow++;
          }
          const response = await register("fresh", { demandNewConnection: true });
          if (busy) {
            assert.equal(blocked, 1);
            assert.deepEqual(effects, ["create"]);
            assert.deepEqual(admission.read().leases, []);
          }
          if (pressureWait) {
            const committed = !scenario.startsWith("independent-acquire-");
            assert.deepEqual(waits, committed ? ["acquire", "release"] : ["acquire"]);
            assert.deepEqual(admission.read().leases, []);
            assert.equal(releases, Number(committed));
            assert.equal(claims, scenario === "independent-wait" ? 2 : 1);
            assert.equal(cleanups, scenario === "independent-wait" ? 1 : 0);
            if (scenario !== "independent-wait") {
              assert.ok(response?.kind === "bus.ack" && !response.ok, JSON.stringify(response));
              assert.equal(registry.get("fresh"), undefined);
              assert.equal(registry.get("victim")?.slot, committed ? undefined : "C");
              const reopened = createTelegramTopicTargetStore(storage);
              await reopened.load();
              assert.equal(reopened.isRetiredWorkspaceTarget(victimTarget), committed);
              assert.equal(reopened.canReplayWorkspaceJournalSource(source), !committed);
              assert.deepEqual(effects, []);
              return;
            }
          }
          if (freeOnRecheck) {
            assert.ok(response?.kind === "bus.ack" && response.ok, JSON.stringify(response));
            assert.equal(registry.get("fresh")?.slot, "Z");
            assert.equal(registry.get("victim")?.slot, "C");
            assert.equal(store.canReplayWorkspaceJournalSource(source), true);
            assert.deepEqual(effects, ["create"]);
            return;
          }
          if (detachedTie) {
            assert.ok(response?.kind === "bus.ack" && response.ok);
            assert.equal(registry.get("fresh")?.slot, "B");
            assert.equal(registry.get("victim")?.slot, "C");
            assert.ok(store.isRetiredWorkspaceTarget({ chatId: 7, threadId: 101 }));
            assert.equal(store.canReplayWorkspaceJournalSource(source), true);
            assert.deepEqual(effects, ["create"]);
            return;
          }
          if (allHeld || scenario === "independent-claim-loss" || scenario === "independent-future") {
            if (scenario === "independent-claim-loss") assert.equal(epoch, 2);
            const reopened = createTelegramTopicTargetStore(storage);
            await reopened.load();
            assert.equal(reopened.listWorkspaceBindings().length, 26);
            assert.ok(reopened.hasPublishedFollowerBinding(victimReader));
            assert.equal(reopened.canReplayWorkspaceJournalSource(source), true);
            assert.deepEqual(effects, []);
            assert.ok(response?.kind === "bus.ack" && !response.ok);
            return;
          }
          if (scenario === "independent-fresh-heartbeat" || incompatiblePruned) {
            assert.equal(store.hasPublishedFollowerBinding(victimReader), true);
            assert.ok(response?.kind === "bus.ack" && !response.ok, JSON.stringify(response));
            assert.equal(store.canReplayWorkspaceJournalSource(source), true);
            assert.deepEqual(effects, []);
            return;
          }
          assert.ok(response?.kind === "bus.ack" && response.ok, JSON.stringify(response));
          assert.equal(registry.get("fresh")?.slot, "C");
          assert.equal(registry.get("victim"), undefined);
          if (scenario === "independent-delete" || scenario === "independent-delete-restored") {
            await waitForUnrefBackgroundTask(observedDeletion.promise, "released target authorization", 2_000);
            assert.deepEqual([cleanups, deferred], [1, 1]);
            assert.deepEqual(effects, scenario === "independent-delete" ? ["create", "delete:102"] : ["create"]);
          } else assert.deepEqual(effects, ["create"]);
          const reopened = createTelegramTopicTargetStore(storage);
          await reopened.load();
          assert.equal(reopened.canReplayWorkspaceJournalSource(source), false);
          assert.equal(reopened.isRetiredWorkspaceJournalSource(source, admission.getProfileKey()), true);
          if (reservedZ) {
            assert.equal(reopened.listWorkspaceBindings().length, 25);
            assert.deepEqual(reopened.listReservations().map(row => row.slot), ["Z"]);
          }
          assert.equal(reopened.isRetiredWorkspaceJournalSource(source, "different-bot-scope"), false);
          assert.ok(reopened.listWorkspaceSessionIdsForSweep().includes(source.sessionId));
          assert.equal(reopened.isRetiredWorkspaceTarget(victimTarget), true);
          const retryOld = await register("victim", { demandNewConnection: true, cwd: "/old/2", sessionId: "old-session" });
          assert.ok(retryOld?.kind === "bus.ack" && !retryOld.ok, JSON.stringify(retryOld));
          return;
        }
        if (scenario === "registered-full") {
          for (let i = 1; i < 26; i++) registry.register({ instanceId: `peer-${i}`,
            slot: String.fromCharCode(65 + i), connectedAtMs: leaderNow, target: { chatId: 7, threadId: 100 + i }, protocol });
          const response = await register("fresh", { demandNewConnection: true });
          assert.ok(response?.kind === "bus.ack" && !response.ok);
          assert.match(response.message ?? "", /All 26 Telegram Workspace slots/);
          assert.deepEqual(effects, [], "Live capacity must not consult or mutate a journal to make room");
          return;
        }
        if (cold) {
          const unmarked = await register("unmarked");
          assert.equal(unmarked?.kind === "bus.ack" && unmarked.ok, false);
          assert.equal(store.getActiveByInstanceId(coldInstanceId)?.slot, "C");
          assert.deepEqual(effects, []);
          leaderNow += scenario === "cold-window" ? 7999 : 8001;
          if (scenario === "cold-successor") {
            const capture = store.captureWorkspaceSlotOccupancy.bind(store);
            t.mock.method(store, "captureWorkspaceSlotOccupancy", (...args: Parameters<typeof capture>) => {
              const snapshot = capture(...args);
              registry.register({ instanceId: "successor", profileKey: victimProfileKey, target: victimTarget,
                cwd: "/old/2", sessionId: "old-session", slot: "C", connectedAtMs: leaderNow, registrationGeneration: "successor:1", protocol });
              return snapshot;
            });
          }
          const response = await register("fresh", { demandNewConnection: true });
          assert.equal(response?.kind === "bus.ack" && response.ok, true, JSON.stringify(response));
          const keptOwner = scenario === "cold-successor" || scenario === "cold-window";
          assert.deepEqual(effects, ["create"]);
          assert.equal(registry.get("fresh")?.slot, keptOwner ? "B" : "C");
          assert.equal(store.isRetiredWorkspaceTarget(victimTarget), !keptOwner);
          assert.equal(store.getWorkspaceBinding("/old/2", "a", "old-session")?.slot, keptOwner ? "C" : undefined);
          assert.equal(store.getActiveByInstanceId(coldInstanceId)?.slot, keptOwner ? "C" : undefined);
          if (scenario === "cold-successor") assert.ok(registry.get("successor"));
        } else if (registered || pruned) {
          const victimIncarnation = registry.register({ instanceId: "victim", profileKey: victimProfileKey, target: victimTarget,
            cwd: "/old/2", sessionId: "old-session", slot: "C", pid: process.pid,
            connectedAtMs: victimUse, registrationGeneration: "victim:1", protocol }).registrationIncarnation;
          registry.heartbeat("victim", victimUse);
          if (pruned) {
            assert.ok(victimIncarnation);
            if (unobserved) registry.pruneStale(leaderNow, 8_000);
            else await waitForUnrefBackgroundTask(observedPrune.promise, "prune observation", 2_000);
            assert.equal(registry.get("victim"), undefined);
            process.kill(process.pid, 0);
            assert.equal(store.hasPublishedFollowerBinding(victimReader), true);
            const victimBinding = store.getWorkspaceBinding("/old/2", "a", "old-session");
            assert.ok(victimBinding);
            assert.deepEqual(observer(victimBinding), { liveOwner: "protected", acceptedWork: "clear", deliveryAuthority: "clear" });
            assert.equal(observer.getPrunedWriterProtection?.(victimBinding, {
              ...victimReader, bindingKey: victimBinding.bindingKey,
              registrationGeneration: "victim:1", registrationIncarnation: victimIncarnation,
            }), scenario === "pruned-writer-protected" ? "protected" : "clear");
          }
          if (afterWindow) {
            // Cold-start protection has ended, but the binding's recorded use is exactly 24 seconds old.
            leaderNow += 8_001;
            const early = await register("at-limit", { demandNewConnection: true });
            assert.ok(early?.kind === "bus.ack" && !early.ok, JSON.stringify(early));
            assert.equal(store.hasPublishedFollowerBinding(victimReader), true);
            assert.deepEqual(effects, []);
            leaderNow++;
          }
          if (scenario === "pruned-replaced") {
            const release = store.releaseWorkspaceSlot.bind(store);
            t.mock.method(store, "releaseWorkspaceSlot", (...args: Parameters<typeof release>) => {
              // A replacement spends the observation even when the roster is empty again at commit.
              assert.equal(args[0].slot, "C");
              replaceVictim();
              return release(...args);
            });
          }
          const response = await register("fresh", { demandNewConnection: true });
          const replaced = scenario === "pruned-replaced" || scenario === "pruned-wait-replaced";
          const refused = replaced || scenario === "pruned-release-loss";
          const kept = replaced || scenario === "pruned-no-observation" || scenario === "pruned-at-cutoff" || scenario === "detached-fallback";
          assert.equal(replacements, Number(replaced));
          assert.ok(response?.kind === "bus.ack");
          assert.equal(response.ok, !refused, JSON.stringify(response));
          assert.deepEqual(effects, refused ? [] : ["create"]);
          assert.equal(registry.get("fresh")?.slot, refused ? undefined : kept ? "B" : "C");
          if (delayed) {
            assert.deepEqual(waits, replaced ? ["acquire"] : ["acquire", "release"]);
            assert.equal(releases, Number(!replaced));
            assert.equal(claims, refused ? 1 : 2);
          }
          // A successful registration can already be reconciling under its own profile lease.
          assert.deepEqual(admission.read().leases.filter(row => refused || row.operationKind !== "workspace.reconcile-follower-provision"), []);
          assert.equal(admission.read().fence, undefined);
          assert.equal(registry.get("victim")?.registrationIncarnation, registered && kept ? victimIncarnation : undefined);
          const reopened = createTelegramTopicTargetStore(storage);
          await reopened.load();
          assert.equal(reopened.getActiveByInstanceId("victim")?.slot, kept ? "C" : undefined);
          assert.equal(reopened.getWorkspaceBindingByTarget(victimTarget)?.slot, kept ? "C" : undefined);
          assert.equal(reopened.isRetiredWorkspaceTarget(victimTarget), !kept);
          assert.equal(reopened.getWorkspaceBinding("/old/1", "a", "old-session")?.slot, kept && !refused ? undefined : "B");
          if (pruned) {
            assert.equal(reopened.hasPublishedFollowerBinding(victimReader), kept);
            assert.equal(reopened.canReplayWorkspaceJournalSource({ sessionId: "old-session", recipientBindingKey: victimProfileKey }), kept);
          }
          assert.equal(store.getWorkspaceBinding("/old/0", "a", "old-session")?.slot, "A");
        } else if (scenario === "leader") {
          assert.deepEqual(effects, ["create"]);
          assert.equal(store.getWorkspaceBinding("/fresh-leader", "a", "fresh-session")?.slot, "B");
        } else {
          const restore = await register("startup", { restore: true });
          assert.equal(restore?.kind === "bus.ack" && restore.ok, false);
          assert.deepEqual(effects, []);
          const reuse = await register("reuse", { cwd: "/old/25", sessionId: "old-session" });
          assert.equal(reuse?.kind === "bus.ack" && reuse.ok, true, JSON.stringify(reuse));
          assert.deepEqual(effects, []);
          // An ordinary unmarked registration is not explicit new-connection demand and never rotates capacity.
          const unmarked = await register("unmarked");
          assert.equal(unmarked?.kind === "bus.ack" && unmarked.ok, false);
          assert.deepEqual(effects, []);
          assert.equal(store.getWorkspaceBinding("/fresh/unmarked", "a", "fresh-session"), undefined);
          const responses = await Promise.all([
            register("first", { demandNewConnection: true }),
            register("second", { demandNewConnection: true }),
          ]);
          if (scenario !== "recent" && scenario !== "old-reader") {
            assert.equal(admission.read().fence, undefined);
            assert.ok(responses.every((response) => response?.kind === "bus.ack" && response.ok));
            assert.deepEqual(effects, ["create", "create"]);
            if (failedCleanup) {
              // Neither allocation waits for the cleanup decision, let alone Telegram's answer.
              // An overlapping background provision lease legitimately vetoes best-effort deletion.
              const deadline = performance.now() + 2_000;
              await waitForCondition(() => admission.read().leases.length === 0);
              allowCleanup.resolve(true);
              await waitForUnrefBackgroundTask(observedDeletion.promise, "both cleanup outcomes", deadline - performance.now());
              assert.deepEqual(effects.slice(2).sort(), ["delete:100", "delete:101"]);
              assert.equal(unconfirmed, 2);
              assert.deepEqual(admission.read().leases, []);
            }
            assert.equal(store.getWorkspaceBinding("/fresh/first", "a", "fresh-session")?.slot, "B");
            assert.equal(store.getWorkspaceBinding("/fresh/second", "a", "fresh-session")?.slot, "A");
          } else {
            assert.ok(responses.every((response) => response?.kind === "bus.ack" && !response.ok));
            assert.ok(responses.every((response) => response?.kind === "bus.ack" && /No inactive slot/u.test(response.message ?? "")));
            assert.deepEqual(effects, []);
            for (let index = 0; index < 26; index++) {
              const binding = store.getWorkspaceBinding(`/old/${index}`, "a", "old-session");
              assert.equal(binding?.slot, String.fromCharCode(65 + index));
              assert.equal(binding?.displayTitle, String.fromCharCode(65 + index));
            }
            assert.equal(store.getWorkspaceBinding("/fresh/first", "a", "fresh-session"), undefined);
            assert.equal(store.getWorkspaceBinding("/fresh/second", "a", "fresh-session"), undefined);
            assert.equal(admission.read().fence, undefined);
          }
        }
        // Losing the epoch after release leaves a free letter, not a replacement allocation.
        assert.equal(store.listWorkspaceBindings().length, scenario === "pruned-release-loss" ? 25 : 26);
      } finally {
        await runtime.stopPolling();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test("Follower provisioning without rotation reports pressure without deleting or reusing retained slots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-pressure-disabled-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  for (const [index, slot] of Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity(`/old/${index}`)!,
      target: { chatId: 7, threadId: 100 + index }, slot,
      inactiveSinceMs: index + 1, updatedAtMs: index + 1,
      journalBindingKeys: [], journalBindingsComplete: true,
    });
  }
  let allowedUserId: number | undefined;
  const calls: string[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    getAllowedUserId: () => allowedUserId, instanceId: "leader", topicTargetStore: store,
    getCurrentLeaderEpoch: () => 1, getTelegramProfile: () => undefined,
    captureWorkspaceExternalProtection: () => ({ liveOwner: "clear",
      acceptedWork: "clear", deliveryAuthority: "clear" }),
    async callApi<TResponse>(method: string) { calls.push(method); return true as TResponse; },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await runtime.startPolling("ctx");
    allowedUserId = 7;
    for (const [instanceId, cwd] of [["fresh", "/fresh"], ["legacy", undefined]] as const) {
      const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
        kind: "follower.register", requestId: `${instanceId}:1`,
        registration: { instanceId, registrationGeneration: `${instanceId}:1`,
          ...(cwd ? { cwd, sessionId: "session-a" } : {}), connectedAtMs: 1,
          protocol: TEST_BUS_PROTOCOL_IDENTITY },
      } });
      assert.ok(response?.kind === "bus.ack");
      assert.equal(response.ok, false);
      assert.equal(response.message, "Telegram Workspace slot reservation is unavailable.");
    }
    const carried = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.register", requestId: "carried:1",
      registration: { instanceId: "carried", registrationGeneration: "carried:1",
        target: { chatId: 7, threadId: 900 }, slot: "A",
        connectedAtMs: 1, protocol: TEST_BUS_PROTOCOL_IDENTITY },
    } });
    assert.ok(carried?.kind === "bus.ack");
    assert.equal(carried.ok, false);
    assert.equal(carried.message, "Telegram Workspace slot reservation is unavailable.");
    assert.deepEqual(calls, []);
    assert.equal(store.listWorkspaceBindings().length, 26);
    assert.equal(store.getWorkspaceBinding("/old/0")?.slot, "A");
    assert.equal(store.getWorkspaceBinding("/fresh"), undefined);
    assert.deepEqual(store.listWorkspaceRetirementIntents(), []);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const action of ["reconcile", "mode", "rename", "reset", "peer-rename", "peer-reset"] as const) {
  test(`Display admission fences delayed ${action} without replay`, async () => {
    for (const loss of ["none", "acquire", "release"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "pt-display-wait-"));
      const socketPath = join(dir, "bus.sock"), peer = action.startsWith("peer-");
      const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
      const registry = createTelegramBusFollowerRegistry();
      const target = { chatId: 7, threadId: 41 }, instanceId = peer ? "peer" : "leader";
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!, target,
        slot: "A", threadName: "Anchor", updatedAtMs: 1, displayTitle: "Previous",
        ...(action.endsWith("reset") ? { manualThreadName: "Manual" } : {}) });
      store.upsert({ instanceId, target, slot: "A", profileKey: "cwd:/repo", threadName: "Anchor",
        status: "active", createdAtMs: 1, updatedAtMs: 1 });
      const registration = { instanceId, target, registrationGeneration: "peer:1", connectedAtMs: Date.now(),
        protocol: TEST_BUS_PROTOCOL_IDENTITY, slot: "A", threadName: "Anchor" };
      if (peer) registry.register(registration);
      let armed = false, generation = 1, edits = 0, writes = 0;
      let mode: TelegramThreadDisplayMode = "letters";
      const delayed = delayedWorkspaceAdmission(dir, phase => {
        if (phase !== loss) return;
        if (peer) registry.register({ ...registration, target: { ...target, threadId: 99 } });
        else generation++;
      }, "default", "123:test", () => armed);
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
        instanceId: "leader", getAllowedUserId: () => undefined, getCurrentLeaderEpoch: () => 1,
        getSessionGeneration: () => generation, topicTargetStore: store, getWorkspaceAdmission: () => delayed.admission,
        getThreadDisplayMode: () => mode, async persistThreadDisplayMode(value) { mode = value; writes++; },
        async callApi<T>(method: string, body: Record<string, unknown>) {
          assert.equal(method, "editForumTopic"); assert.equal(body.message_thread_id, 41); edits++; return true as T;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      try {
        await store.persist(); await runtime.startPolling("ctx"); armed = true;
        if (peer) {
          const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
            ...(action === "peer-rename" ? { kind: "follower.renameThread" as const, threadName: "Changed" } : { kind: "follower.resetThreadName" as const }),
            requestId: action, instanceId, registrationGeneration: "peer:1", target, sentAtMs: 2,
          } });
          assert.ok(response?.kind === "bus.ack"); assert.equal(response.ok, loss === "none", JSON.stringify(response));
        } else {
          const attempt = action === "mode" ? runtime.setThreadDisplayMode!("names") : action === "reconcile" ? runtime.reconcileThreadDisplay!()
            : action === "rename" ? runtime.renameLeaderThread("Changed", target) : runtime.resetLeaderThreadName(target);
          if (loss === "none") await attempt;
          else await assert.rejects(attempt, /authority|ownership/);
        }
        assert.equal(delayed.attempts(), loss === "acquire" ? 2 : 4);
        assert.equal(edits, loss === "acquire" ? 0 : 1);
        assert.equal(writes, action === "mode" && loss !== "acquire" ? 1 : 0);
        assert.deepEqual(delayed.admission.read().leases, []);
      } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
}

test("Leader assembly applies display titles and publishes them through heartbeat ACKs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-display-assembly-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const registry = createTelegramBusFollowerRegistry();
  for (const [cwd, instanceId, slot, threadName, threadId] of [
    ["/leader", "leader", "A", "Anchor", 41],
    ["/follower", "follower", "B", "Beacon", 42],
  ] as const) {
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity(cwd)!,
      slot, threadName, target: { chatId: 7, threadId }, updatedAtMs: 1,
    });
    if (instanceId === "leader") store.upsert({
      profileKey: "cwd:/leader", owner: { kind: "leader", cwd, instanceId },
      instanceId, slot, threadName, target: { chatId: 7, threadId },
      status: "active", createdAtMs: 1, updatedAtMs: 1,
    });
  }
  registry.register({
    instanceId: "follower", target: { chatId: 7, threadId: 42 },
    registrationGeneration: "follower:1", connectedAtMs: Date.now(),
    protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "test",
      capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE] }),
    threadName: "Beacon", slot: "B",
  });
  const titles: unknown[] = [];
  let displayMode: TelegramThreadDisplayMode = "letters";
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {}, stopPolling() {} },
    getAllowedUserId: () => undefined,
    instanceId: "leader",
    getCurrentLeaderEpoch: () => 2,
    getThreadDisplayMode: () => displayMode,
    async persistThreadDisplayMode(mode, isCurrent) {
      assert.equal(isCurrent(), true);
      displayMode = mode;
    },
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      assert.equal(method, "editForumTopic");
      titles.push(body.name);
      return true as TResponse;
    },
    callMultipart: async () => true,
    downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await store.persist();
    await runtime.startPolling("ctx");
    await runtime.reconcileThreadDisplay?.();
    assert.deepEqual(titles, ["A", "B"]);
    const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.heartbeat", requestId: "follower:2", instanceId: "follower",
      registrationGeneration: "follower:1", sentAtMs: Date.now(),
    } });
    assert.ok(response?.kind === "bus.ack");
    assert.equal((response.result as { displayTitle: string }).displayTitle, "B");
    assert.equal(store.getWorkspaceBinding("/follower")?.threadName, "Beacon");
    assert.equal(registry.get("follower")?.threadName, "Beacon");
    await runtime.setThreadDisplayMode?.("names");
    assert.deepEqual(titles, ["A", "B", "Anchor", "Beacon"]);
    registry.register({ ...registry.get("follower")!, protocol: TEST_BUS_PROTOCOL_IDENTITY });
    await assert.rejects(runtime.setThreadDisplayMode!("letters"), /all connected followers/);
    assert.equal(displayMode, "names");
    await runtime.setThreadDisplayMode?.("names");
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const drift of ["current", "recipient", "epoch", "operator", "profile", "session", "slot", "owner", "binding", "admission", "attempt-during-admission", "persistence"] as const) {
  test(`Guarded leader manual rename retains exact recipient authority (${drift})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-guarded-leader-name-"));
    const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
    const target = { chatId: 7, threadId: 41 };
    const record = { profileKey: "cwd:/repo", owner: { kind: "leader" as const, cwd: "/repo", instanceId: "leader" },
      instanceId: "leader", target, slot: "A", threadName: "Atlas", status: "active" as const, createdAtMs: 1, updatedAtMs: 1 };
    const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!, target, slot: "A", threadName: "Atlas", updatedAtMs: 1 };
    store.upsert(record); store.upsertWorkspaceBinding(binding);
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 1, "other-session")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Briar", updatedAtMs: 1 });
    await store.persist();
    const unrelated = store.listWorkspaceBindings().find(value => value.sessionId === "other-session");
    let current = true, epoch = 1, user = 7, profile = "default", edits = 0, persistence = 0;
    const persist = store.persist.bind(store);
    const publishName = store.renameByTargetAndPersist.bind(store);
    store.renameByTargetAndPersist = async (...args) => {
      persistence++;
      if (drift === "persistence") current = false;
      return publishName(...args);
    };
    const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
        protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
      getAllowedUserId: () => user, getTelegramProfile: () => profile,
      instanceId: "leader", getCurrentLeaderEpoch: () => epoch, topicTargetStore: store,
      runWorkspaceOperation: async (input, operation) => {
        assert.equal(input.operationKind, "workspace.rename-leader");
        if (drift === "admission") epoch++;
        if (drift === "attempt-during-admission") { waiting.resolve(); await release.promise; }
        return operation();
      },
      async callApi<TResponse>(_method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
        edits++;
        assert.deepEqual(body, { chat_id: 7, message_thread_id: 41, name: "Azure" });
        assert.equal(typeof options?.assertAuthority, "function");
        options!.assertAuthority!();
        if (drift === "recipient") current = false;
        if (drift === "epoch") epoch++;
        if (drift === "operator") user++;
        if (drift === "profile") profile = "other";
        if (drift === "session" || drift === "binding") {
          store.upsertWorkspaceBinding({ ...binding, target: { chatId: 7, threadId: 99 } });
          store.upsertWorkspaceBinding({ ...binding,
            ...createTelegramWorkspaceBindingIdentity("/repo", drift === "binding" ? 2 : 0,
              drift === "session" ? "replacement" : "session")!,
          });
        }
        if (drift === "slot") store.upsert({ ...record, slot: "C" });
        if (drift === "owner") store.upsert({ ...record, owner: { ...record.owner, cwd: "/replacement" } });
        return true as TResponse;
      },
      callMultipart: async () => true, downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
    });
    try {
      const assertCurrent = () => { if (!current) throw new Error("Recipient authority lost."); };
      const pending = drift === "admission" || drift === "attempt-during-admission"
        ? runtime.renameLeaderThread("Azure", target, assertCurrent)
        : runtime.renameLeaderThreadAdmitted("Azure", target, assertCurrent);
      if (drift === "attempt-during-admission") {
        await waiting.promise;
        current = false;
        release.resolve();
      }
      if (drift === "current") {
        const renamed = await pending;
        assert.equal(renamed.manualThreadName, "Azure");
        const reopened = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
        await reopened.load();
        assert.equal(reopened.getWorkspaceBindingByTarget(target, "session")?.manualThreadName, "Azure");
      } else await assert.rejects(pending, /authority|changed|ownership/);
      assert.equal(edits, drift === "admission" || drift === "attempt-during-admission" ? 0 : 1);
      assert.equal(persistence, drift === "current" || drift === "persistence" ? 1 : 0);
      assert.deepEqual(store.listWorkspaceBindings().find(value => value.sessionId === "other-session"), unrelated);
      if (drift === "persistence") {
        store.setBotState({ threadMode: "enabled" });
        await persist();
        const reopened = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
        await reopened.load();
        assert.equal(reopened.getWorkspaceBindingByTarget(target, "session")?.manualThreadName, undefined,
          "An ordinary persist cannot borrow refused manual-name publication authority");
        assert.equal(reopened.getActiveByInstanceId("leader")?.manualThreadName, undefined);
        assert.equal(reopened.getBotState()?.threadMode, "enabled", "Unrelated local work still publishes");
      }
    } finally {
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const boundary of ["current", "response-loss", "binding-renewal"] as const) {
  test(`Guarded command rename binding reaches native staged leader publication (${boundary})`, async () => {
    await withWorkspaceRestoreFixture(async f => {
      const command = createTelegramThreadDisplayNameRenameBinding();
      let current = true, edits = 0, publications = 0;
      const publish = f.threads.renameByTargetAndPersist.bind(f.threads);
      f.threads.renameByTargetAndPersist = async (...args) => {
        publications++;
        if (boundary === "binding-renewal") command.bind(rename);
        return publish(...args);
      };
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath: join(f.path, "..", "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
          protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => 7, getTelegramProfile: () => "default",
        instanceId: "old", getCurrentLeaderEpoch: () => 1, topicTargetStore: f.threads,
        async callApi<TResponse>(_method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
          edits++;
          assert.deepEqual(body, { chat_id: 7, message_thread_id: 10, name: "Azure" });
          options?.assertAuthority?.();
          await Promise.resolve();
          if (boundary === "response-loss") current = false;
          return true as TResponse;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      const rename: Parameters<typeof command.bind>[0] = async (target, name, options) => {
        if (typeof target.threadId !== "number") return { ok: false };
        const result = await runtime.renameLeaderThreadAdmitted(name, { chatId: target.chatId, threadId: target.threadId }, options?.assertAuthority);
        return { ok: true, threadName: result.manualThreadName };
      };
      command.bind(rename);
      try {
        const pending = command.rename({ chatId: 7, threadId: 10 }, "Azure", {
          assertAuthority() { if (!current) throw new Error("Recipient authority lost."); },
        });
        if (boundary === "current") assert.deepEqual(await pending, { ok: true, threadName: "Azure" });
        else await assert.rejects(pending, /authority|binding.*changed/i);
        f.threads.setBotState({ threadMode: "enabled" });
        await f.threads.persist();
        const reopened = createTelegramTopicTargetStore({ path: f.path });
        await reopened.load();
        assert.equal(reopened.getWorkspaceBindingByTarget({ chatId: 7, threadId: 10 }, "session")?.manualThreadName,
          boundary === "current" ? "Azure" : "My workspace",
          "A later ordinary persist cannot borrow a refused guarded command candidate");
        assert.equal(edits, 1);
        assert.equal(publications, boundary === "response-loss" ? 0 : 1);
      } finally { await runtime.stopPolling(); }
    });
  });
}

for (const layout of ["standalone", "consolidated"] as const) {
  for (const boundary of ["current", "entry-loss", "admission-loss", "api-entry-loss", "response-loss", "epoch", "profile", "operator", "owner", "binding", "mode", "newer-name", "publication-loss", "post-publication-loss", "late-name", "lost-api", "lost-publication", "captured-ports"] as const) {
    test(`Guarded leader reset composes captured API and staged publication (${layout}, ${boundary})`, async () => {
      await withWorkspaceRestoreFixture(async fixture => {
        const dir = join(fixture.path, "..");
        const rootPath = join(dir, "consolidated.json");
        const owner = createTelegramLockRuntime({ statePath: rootPath, key: () => "default", pid: 10,
          instanceId: "owner", runtimeGeneration: 1, isProcessAlive: () => true });
        owner.acquire({ cwd: "/repo" });
        const f = { dir, consolidated: {
          captureAuthority() {
            const epoch = owner.getOwnedLeaderEpoch();
            return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
          },
          publishIfOwned: owner.publishStateSectionIfOwned!,
        } };
        const path = layout === "consolidated" ? rootPath : join(f.dir, "reset.json");
        const store = createTelegramTopicTargetStore({ path, telegramProfile: "default",
          ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}) });
        await store.load();
        const target = { chatId: 7, threadId: 41 };
        const record = { owner: { kind: "leader" as const, cwd: "/repo", instanceId: "leader" }, profileKey: "cwd:/repo",
          instanceId: "leader", target, slot: "A", threadName: "Anchor", status: "active" as const, createdAtMs: 1, updatedAtMs: 1 };
        const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
          target, slot: "A", threadName: "Anchor", updatedAtMs: 1 };
        store.upsert(record); store.upsertWorkspaceBinding(binding); store.renameByTarget(target, "Retained");
        store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other-session")!,
          target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon", updatedAtMs: 1 });
        await store.persist();
        const neighbor = store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "other-session");
        let current = boundary !== "entry-loss", epoch = 1, user = 7, profile = "default";
        let mode: TelegramThreadDisplayMode = "letters";
        let edits = 0, publications = 0, admissions = 0;
        const persist = store.persist.bind(store), publish = store.clearManualNameByTargetAndPersist.bind(store);
        store.clearManualNameByTargetAndPersist = async (...args) => {
          publications++;
          if (boundary === "publication-loss") current = false;
          const result = await publish(...args);
          if (boundary === "post-publication-loss") current = false;
          if (boundary === "late-name") store.renameByTarget({ chatId: 7, threadId: 41 }, "Newer");
          if (boundary === "lost-publication") throw new Error("Reset publication reply lost");
          return result;
        };
        const deps: Parameters<typeof createTelegramBusLeaderRuntimeAssembly>[0] = {
          runtime: { socketPath: join(f.dir, "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
            protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
          instanceId: "leader", getAllowedUserId: () => user, getTelegramProfile: () => profile,
          getCurrentLeaderEpoch: () => epoch, getThreadDisplayMode: () => mode, topicTargetStore: store,
          runWorkspaceOperation: async (_input, operation) => {
            admissions++;
            if (boundary === "admission-loss") current = false;
            if (boundary === "captured-ports") {
              target.threadId = 99;
              deps.callApi = async () => assert.fail("Replacement API cannot lend authority");
              store.clearManualNameByTargetAndPersist = async () => assert.fail("Replacement publication cannot lend authority");
            }
            return operation();
          },
          async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
            edits++;
            assert.equal(method, "editForumTopic");
            assert.deepEqual(body, { chat_id: 7, message_thread_id: 41, name: "A" });
            assert.equal(typeof options?.assertAuthority, "function");
            if (boundary === "api-entry-loss") current = false;
            options!.assertAuthority!();
            if (boundary === "response-loss") current = false;
            if (boundary === "epoch") epoch++;
            if (boundary === "profile") profile = "other";
            if (boundary === "operator") user++;
            if (boundary === "owner") store.upsert({ ...store.getActiveByInstanceId("leader")!, owner: { ...record.owner, cwd: "/replacement" } });
            if (boundary === "binding") store.upsertWorkspaceBinding({ ...binding, target: { chatId: 7, threadId: 99 } });
            if (boundary === "mode") mode = "names";
            if (boundary === "newer-name") store.renameByTarget({ chatId: 7, threadId: 41 }, "Newer");
            if (boundary === "lost-api") throw new Error("Reset API reply lost");
            return true as TResponse;
          },
          callMultipart: async () => true, downloadFile: async () => undefined,
          getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
        };
        const runtime = createTelegramBusLeaderRuntimeAssembly(deps);
        try {
          const pending = runtime.resetLeaderThreadName(target, () => { if (!current) throw new Error("Recipient authority lost"); });
          if (boundary === "current" || boundary === "captured-ports") assert.deepEqual(await pending, { threadName: "A" });
          else await assert.rejects(pending, /authority|ownership|changed|reply lost/i);
          const issued = !["entry-loss", "admission-loss"].includes(boundary);
          const committed = ["current", "captured-ports", "post-publication-loss", "late-name", "lost-publication"].includes(boundary);
          assert.equal(edits, issued ? 1 : 0);
          assert.equal(admissions, boundary === "entry-loss" ? 0 : 1);
          assert.equal(publications, committed || boundary === "publication-loss" ? 1 : 0);
          const reopen = () => createTelegramTopicTargetStore({ path, telegramProfile: "default",
            ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}) });
          const canonical = reopen(); await canonical.load();
          assert.equal(canonical.getWorkspaceBindingByTarget({ chatId: 7, threadId: 41 }, "session")?.manualThreadName,
            committed ? undefined : "Retained");
          assert.deepEqual(canonical.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "other-session"), neighbor);
          store.setBotState({ threadMode: "enabled" });
          await persist();
          const later = reopen(); await later.load();
          assert.equal(later.getBotState()?.threadMode, "enabled");
          assert.equal(later.getActiveByInstanceId("leader")?.manualThreadName,
            boundary === "newer-name" || boundary === "late-name" ? "Newer" : committed ? undefined : "Retained",
            "Refused reset candidates never leak into ordinary persistence or erase newer work");
          assert.deepEqual(later.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "other-session"), neighbor);
        } finally { await runtime.stopPolling(); }
      });
    });
  }
}

for (const boundary of ["current", "entry", "response", "parsing", "retry-wait", "admission-fence"] as const) {
  test(`Guarded leader reset retains native admission and direct client fences (${boundary})`, async () => {
    await withWorkspaceRestoreFixture(async f => {
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(f.path, "..", "admission.json"), profileKey: "reset",
        owner: { processId: process.pid, processBirthId: `${process.pid}:reset-birth` }, getProcessLiveness: () => "alive" });
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
      let current = boundary !== "entry", requests = 0, sleeps = 0, publications = 0;
      const publish = f.threads.clearManualNameByTargetAndPersist.bind(f.threads);
      f.threads.clearManualNameByTargetAndPersist = (...args) => {
        publications++;
        assert.equal(ledger.read().leases.length, 1, "Admission spans native store publication");
        return publish(...args);
      };
      globalThis.fetch = async (input, init) => {
        requests++;
        assert.equal(ledger.read().leases.length, 1, "Admission spans awaited HTTP");
        assert.ok(String(input).endsWith("/editForumTopic"));
        assert.deepEqual(JSON.parse(String(init?.body)), { chat_id: 7, message_thread_id: 10, name: "A" });
        if (boundary === "response") current = false;
        if (boundary === "retry-wait") return new Response(JSON.stringify({ ok: false, description: "Too Many Requests" }), { status: 429 });
        const response = new Response(JSON.stringify({ ok: true, result: true }));
        if (boundary === "parsing") response.text = async () => { current = false; return JSON.stringify({ ok: true, result: true }); };
        return response;
      };
      const client = createTelegramApiClient(() => "123:fixture");
      const direct = createTelegramBridgeApiRuntime({ client: { ...client,
        call(method, body, options) {
          assert.equal(typeof options?.assertAuthority, "function");
          return client.call(method, body, { ...options, sleep: async () => { sleeps++; current = false; } });
        } }, tempDir: "/unused", maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath: join(f.path, "..", "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
          protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => 7, getTelegramProfile: () => "default", getWorkspaceAdmission: () => ledger,
        instanceId: "old", getCurrentLeaderEpoch: () => 1, topicTargetStore: f.threads, callApi: direct.call,
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      try {
        if (boundary === "admission-fence") assert.equal(ledger.acquireRetirementFence({ operationId: "fence",
          retirementIntentId: "retirement", bindingKey: "unrelated", slot: "B", target: { chatId: 7, threadId: 99 },
          leaderEpoch: 1, retirementRequestedAtMs: 1 }).kind, "acquired");
        const pending = runtime.resetLeaderThreadName({ chatId: 7, threadId: 10 }, () => {
          if (!current) throw new Error("Reset recipient revoked");
        });
        if (boundary === "current") assert.deepEqual(await pending, { threadName: "A" });
        else if (boundary === "entry" || boundary === "admission-fence") await assert.rejects(pending, /revoked|fenced|retirement/i);
        else await assert.rejects(pending, { name: "TelegramApiAuthorityError", requestIssued: true });
        assert.equal(requests, boundary === "entry" || boundary === "admission-fence" ? 0 : 1);
        assert.equal(sleeps, boundary === "retry-wait" ? 1 : 0);
        assert.equal(publications, boundary === "current" ? 1 : 0);
        assert.deepEqual(ledger.read().leases, [], "Every settled path releases its exact admission");
        f.threads.setBotState({ threadMode: "enabled" }); await f.threads.persist();
        const reopened = createTelegramTopicTargetStore({ path: f.path }); await reopened.load();
        assert.equal(reopened.getWorkspaceBindingByTarget({ chatId: 7, threadId: 10 }, "session")?.manualThreadName,
          boundary === "current" ? undefined : "My workspace");
      } finally {
        globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
        await runtime.stopPolling();
      }
    });
  });
}

for (const boundary of ["current", "response-loss", "binding-renewal"] as const) {
  test(`Guarded command reset binding reaches admitted staged leader publication (${boundary})`, async () => {
    await withWorkspaceRestoreFixture(async f => {
      const command = createTelegramThreadDisplayNameResetBinding();
      let current = true, edits = 0, publications = 0;
      const publish = f.threads.clearManualNameByTargetAndPersist.bind(f.threads);
      f.threads.clearManualNameByTargetAndPersist = async (...args) => {
        publications++;
        if (boundary === "binding-renewal") command.bind(reset);
        return publish(...args);
      };
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath: join(f.path, "..", "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
          protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => 7, getTelegramProfile: () => "default",
        instanceId: "old", getCurrentLeaderEpoch: () => 1, topicTargetStore: f.threads,
        async callApi<TResponse>(_method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
          edits++;
          assert.deepEqual(body, { chat_id: 7, message_thread_id: 10, name: "A" });
          options?.assertAuthority?.();
          if (boundary === "response-loss") current = false;
          return true as TResponse;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      const reset: Parameters<typeof command.bind>[0] = async (target, options) => {
        if (typeof target.threadId !== "number") return { ok: false };
        const result = await runtime.resetLeaderThreadName(
          { chatId: target.chatId, threadId: target.threadId }, options?.assertAuthority);
        return { ok: true, threadName: result.threadName };
      };
      command.bind(reset);
      try {
        const pending = command.reset({ chatId: 7, threadId: 10 }, {
          assertAuthority() { if (!current) throw new Error("Recipient authority lost"); },
        });
        if (boundary === "current") assert.deepEqual(await pending, { ok: true, threadName: "A" });
        else await assert.rejects(pending, /authority|binding.*changed|changed binding/i);
        f.threads.setBotState({ threadMode: "enabled" }); await f.threads.persist();
        const reopened = createTelegramTopicTargetStore({ path: f.path }); await reopened.load();
        assert.equal(reopened.getWorkspaceBindingByTarget({ chatId: 7, threadId: 10 }, "session")?.manualThreadName,
          boundary === "current" ? undefined : "My workspace");
        assert.equal(edits, 1);
        assert.equal(publications, boundary === "response-loss" ? 0 : 1);
      } finally { await runtime.stopPolling(); }
    });
  });
}

test("Rename and reset reject target replacement during Bot API mutation", async () => {
  for (const operation of [
    "leader-rename", "leader-reset", "follower-rename", "follower-reset",
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `pi-telegram-name-race-${operation}-`));
    const socketPath = join(dir, "bus.sock");
    const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
    const leaderRecord = {
      profileKey: "cwd:/leader",
      owner: { kind: "leader" as const, cwd: "/leader", instanceId: "leader" },
      instanceId: "leader", target: { chatId: 7, threadId: 41 }, slot: "A",
      threadName: "Anchor", status: "active" as const, createdAtMs: 1, updatedAtMs: 1,
    };
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/leader")!,
      target: leaderRecord.target, slot: "A", threadName: "Anchor",
      manualThreadName: "Manual Leader", updatedAtMs: 1 });
    store.upsert(leaderRecord);
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/follower")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon",
      manualThreadName: "Manual Follower", updatedAtMs: 1 });
    const registry = createTelegramBusFollowerRegistry();
    registry.register({ instanceId: "follower", target: { chatId: 7, threadId: 42 },
      registrationGeneration: "follower:1", connectedAtMs: 1,
      protocol: TEST_BUS_PROTOCOL_IDENTITY, slot: "B", threadName: "Beacon" });
    let editCalls = 0;
    let raceArmed = false;
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath, followerRegistry: registry,
        protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
      getAllowedUserId: () => undefined,
      instanceId: "leader",
      getCwd: () => "/leader",
      getCurrentLeaderEpoch: () => 1,
      getThreadDisplayMode: () => "letters",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        const operationTitle = operation.endsWith("rename")
          ? "Changed" : operation === "leader-reset" ? "A" : "B";
        if (method === "editForumTopic" && raceArmed && body.name === operationTitle) {
          editCalls++;
          if (operation.startsWith("leader")) {
            store.upsertWorkspaceBinding({
              ...createTelegramWorkspaceBindingIdentity("/leader")!,
              target: { chatId: 7, threadId: 99 }, slot: "A", threadName: "Anchor",
              manualThreadName: "Replacement", updatedAtMs: 2,
            });
            store.upsert({ ...leaderRecord, target: { chatId: 7, threadId: 99 }, updatedAtMs: 2 });
          } else {
            registry.register({ ...registry.get("follower")!,
              target: { chatId: 7, threadId: 99 },
              registrationGeneration: "follower:2" });
          }
        }
        return true as TResponse;
      },
      callMultipart: async () => true,
      downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
    });
    try {
      await runtime.startPolling("ctx");
      editCalls = 0;
      raceArmed = true;
      if (operation === "leader-rename") {
        await assert.rejects(runtime.renameLeaderThreadAdmitted(
          "Changed", { chatId: 7, threadId: 41 }), /target changed/);
      } else if (operation === "leader-reset") {
        await assert.rejects(runtime.resetLeaderThreadName(
          { chatId: 7, threadId: 41 }), /target changed/);
      } else {
        const envelope = operation === "follower-rename" ? {
          kind: "follower.renameThread" as const,
          requestId: operation,
          instanceId: "follower",
          registrationGeneration: "follower:1",
          target: { chatId: 7, threadId: 42 },
          threadName: "Changed",
          sentAtMs: 2,
        } : {
          kind: "follower.resetThreadName" as const,
          requestId: operation,
          instanceId: "follower",
          registrationGeneration: "follower:1",
          target: { chatId: 7, threadId: 42 },
          sentAtMs: 2,
        };
        const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope });
        assert.ok(response?.kind === "bus.ack" && !response.ok);
        assert.match(response.message ?? "", /target changed/);
      }
      assert.equal(editCalls, 1);
      if (operation.startsWith("leader")) {
        assert.equal(store.getWorkspaceBinding("/leader")?.manualThreadName, "Replacement");
      } else {
        assert.equal(store.getWorkspaceBinding("/follower")?.manualThreadName, "Manual Follower");
      }
    } finally {
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Leader startup defers display contraction until the follower roster settles", async (t) => {
  for (const scenario of ["returns", "absent", "stopped", "stopped-during-start"] as const) {
    await t.test(scenario === "returns" ? "same-cwd follower returns" :
      scenario === "absent" ? "same-cwd follower stays absent" :
      scenario === "stopped" ? "leader stops before roster settlement" :
      "leader stops while its startup is still awaiting", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const dir = mkdtempSync(join(tmpdir(), "pi-telegram-display-startup-roster-"));
      const socketPath = join(dir, "bus.sock");
      const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
      const cwd = "/repo/Extensions";
      const leaderIdentity = store.claimWorkspaceIdentity(cwd, "leader", undefined,
        { sessionId: "leader-session" });
      assert.ok(leaderIdentity);
      const leaderBinding = store.upsertWorkspaceBinding({ ...leaderIdentity,
        target: { chatId: 7, threadId: 41 }, threadName: "Anchor", updatedAtMs: 1 }, "leader");
      assert.ok(leaderBinding);
      const followerIdentity = store.claimWorkspaceIdentity(cwd, "follower", undefined,
        { sessionId: "follower-session" });
      assert.ok(followerIdentity);
      const followerBinding = store.upsertWorkspaceBinding({ ...followerIdentity,
        target: { chatId: 7, threadId: 42 }, threadName: "Briar", updatedAtMs: 1 }, "follower");
      assert.ok(followerBinding);
      const currentLeaderBinding = store.listWorkspaceBindings().find(
        (binding) => binding.bindingKey === leaderIdentity.bindingKey);
      const currentFollowerBinding = store.listWorkspaceBindings().find(
        (binding) => binding.bindingKey === followerIdentity.bindingKey);
      assert.ok(currentLeaderBinding && currentFollowerBinding);
      assert.equal(store.setWorkspaceDisplayTitle(
        currentFollowerBinding, `Extensions ${followerIdentity.slot}`), true);
      const leaderAfterFollowerTitle = store.listWorkspaceBindings().find(
        (binding) => binding.bindingKey === leaderIdentity.bindingKey);
      assert.ok(leaderAfterFollowerTitle);
      assert.equal(store.setWorkspaceDisplayTitle(
        leaderAfterFollowerTitle, `Extensions ${leaderIdentity.slot}`), true);
      store.upsert({ profileKey: "cwd:/repo/extensions",
        owner: { kind: "leader", cwd, instanceId: "leader" }, instanceId: "leader",
        target: { chatId: 7, threadId: 41 }, slot: leaderIdentity.slot,
        threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
      const registry = createTelegramBusFollowerRegistry();
      const titles: string[] = [];
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry,
          protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, followerStaleAfterMs: 25,
          followerPruneIntervalMs: 1000,
          async startPolling() { if (scenario === "stopped-during-start") await startGate; },
          stopPolling() {} },
        instanceId: "leader", getAllowedUserId: () => undefined,
        getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => "directory-title",
        topicTargetStore: store,
        async callApi<TResponse>(method: string, body: Record<string, unknown>) {
          assert.equal(method, "editForumTopic");
          titles.push(String(body.name));
          return true as TResponse;
        },
        callMultipart: async () => true, downloadFile: async () => undefined,
        getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      let stopped = false;
      try {
        assert.equal(store.listWorkspaceBindings().find(
          (binding) => binding.bindingKey === leaderIdentity.bindingKey)?.displayTitle,
        `Extensions ${leaderIdentity.slot}`);
        await store.persist();
        if (scenario === "stopped-during-start") {
          const starting = runtime.startPolling("ctx");
          await new Promise((resolve) => setImmediate(resolve));
          // The stop is issued while the start still awaits; the inner stop then waits for that start to finish.
          const stopping = runtime.stopPolling();
          stopped = true;
          releaseStart();
          await starting;
          await stopping;
        } else await runtime.startPolling("ctx");
        assert.deepEqual(titles, [], "Startup must not contract an acknowledged suffix immediately");
        if (scenario === "returns") registry.register({
          instanceId: "follower", target: { chatId: 7, threadId: 42 },
          registrationGeneration: "follower:1", connectedAtMs: Date.now(),
          protocol: TEST_BUS_PROTOCOL_IDENTITY, slot: followerIdentity.slot,
          threadName: "Extensions B",
        });
        if (scenario === "stopped") {
          await runtime.stopPolling();
          stopped = true;
        }
        t.mock.timers.tick(25);
        for (let index = 0; index < 3; index++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        // A startup the leader stopped mid-await must not arm a stabilization timer that later renames tabs.
        assert.deepEqual(titles, scenario === "absent" ? ["Extensions"] : [], JSON.stringify({
          bindings: store.listWorkspaceBindings().map((binding) => ({
            bindingKey: binding.bindingKey, target: binding.target,
            displayTitle: binding.displayTitle, slot: binding.slot,
          })),
          followers: registry.list(),
        }));
      } finally {
        if (!stopped) await runtime.stopPolling();
        // A detached state write can land after stop. rmSync's own retries block the event loop, so that write
        // could never finish between them; yield (setTimeout is mocked here) and retry instead.
        for (let attempt = 0; ; attempt += 1) {
          try {
            rmSync(dir, { recursive: true, force: true });
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" || attempt >= 100) throw error;
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      }
    });
  }
});

for (const mode of ["directory-title", "directory-snake"] as const)
for (const role of ["leader", "follower"] as const)
for (const sibling of ["live", "offline", "lost-during-edit", "unknown-ack", "replaced-owner"] as const)
test(`Directory name reset uses current owners (${mode}/${role}/${sibling})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-reset-suffix-")), socketPath = join(dir, "bus.sock");
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path });
  const registry = createTelegramBusFollowerRegistry(), cwd = "/repo/api-tools";
  const leaderTarget = { chatId: 7, threadId: 41 }, followerTarget = { chatId: 7, threadId: 42 };
  const target = role === "leader" ? leaderTarget : followerTarget;
  for (const [index, instanceId, address, slot] of [[0, "leader", leaderTarget, "A"], [1, "follower", followerTarget, "B"]] as const) {
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd, index, instanceId)!, target: address,
      slot, threadName: slot === "A" ? "Anchor" : "Briar", updatedAtMs: 1 });
    store.upsert({ profileKey: instanceId, instanceId, target: address, slot, status: "active", createdAtMs: 1, updatedAtMs: 1,
      owner: instanceId === "leader" ? { kind: "leader", cwd, instanceId } : { kind: "manual-follower", instanceId } });
  }
  registry.register({ instanceId: "follower", registrationGeneration: "follower:1", connectedAtMs: 1,
    protocol: TEST_BUS_PROTOCOL_IDENTITY, target: followerTarget });
  assert.ok(store.renameByTarget(target, "Navigator"));
  const loseSibling = () => role === "leader" ? registry.remove("follower") : store.markOfflineByInstanceId("leader");
  const slot = role === "leader" ? "A" : "B";
  const title = mode === "directory-title" ? `Api Tools${sibling === "offline" ? "" : ` ${slot}`}` :
    `api_tools${sibling === "offline" ? "" : `_${slot.toLowerCase()}`}`;
  const edits: unknown[] = [];
  const remoteTitles = new Map<number, string>([[target.threadId, "Navigator"]]);
  const runtime = createTelegramBusLeaderRuntimeAssembly({ instanceId: "leader", getAllowedUserId: () => 7,
    getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => mode, topicTargetStore: store,
    runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      assert.equal(method, "editForumTopic"); options?.assertAuthority?.(); options?.onRequestIssued?.();
      edits.push(body); remoteTitles.set(Number(body.message_thread_id), String(body.name));
      if (edits.length === 1) {
        if (sibling === "lost-during-edit") loseSibling();
        if (sibling === "unknown-ack") throw new Error("Reset API reply lost");
        if (sibling === "replaced-owner") {
          if (role === "follower") registry.register({ ...registry.get("follower")! });
          else store.upsert({ ...store.getActiveByInstanceId("leader")!, target: { ...target, threadId: 99 } });
        }
      }
      return true as TResponse;
    }, callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}),
    setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await store.persist(); await runtime.startPolling("ctx");
    if (sibling === "offline") loseSibling();
    const reset = async () => {
      if (role === "leader") return runtime.resetLeaderThreadName(target);
      const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.resetThreadName",
        requestId: "reset", instanceId: "follower", registrationGeneration: "follower:1", target, sentAtMs: 1 } });
      if (response?.kind !== "bus.ack") assert.fail("Missing reset acknowledgement");
      if (!response.ok) throw new Error(response.message);
      return response.result;
    };
    const uncertain = sibling === "lost-during-edit" || sibling === "unknown-ack";
    if (uncertain || sibling === "replaced-owner") await assert.rejects(reset, /policy changed|reply lost|target changed/);
    else assert.deepEqual(await reset(), { threadName: title });
    assert.deepEqual(edits, [{ chat_id: 7, message_thread_id: target.threadId, name: title }]);
    if (uncertain || sibling === "replaced-owner") {
      await runtime.reconcileThreadDisplay!();
      const targetEdits = edits.filter(value => (value as Record<string, unknown>).message_thread_id === target.threadId);
      if (uncertain) assert.deepEqual(targetEdits.slice(1), [{ chat_id: 7, message_thread_id: target.threadId, name: "Navigator" }]);
      else assert.equal(targetEdits.length, 1, "A replacement owner must not inherit the repair");
      assert.equal(remoteTitles.get(target.threadId), uncertain ? "Navigator" : title);
    }
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    const retained = cold.getWorkspaceBindingByTarget(target, role);
    const keptManual = uncertain || sibling === "replaced-owner";
    assert.ok(retained); assert.equal(retained.manualThreadName, keptManual ? "Navigator" : undefined);
    assert.equal(retained.displayTitle, keptManual ? "Navigator" : title);
  } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
});

test("Follower reset edits only the follower's original connected notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-follower-reset-notice-")), socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test", capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities,
    TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE, TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT] });
  const registry = createTelegramBusFollowerRegistry();
  let nextThreadId = 41;
  const messages: unknown[] = [], noticeEdits: unknown[] = [];
  const connectedNotice = Promise.withResolvers<void>();
  const renamedNotice = Promise.withResolvers<void>(), resetNotice = Promise.withResolvers<void>();
  const runtime = createTelegramBusLeaderRuntimeAssembly({ instanceId: "leader", getAllowedUserId: () => 7,
    getCwd: () => "/repo/alpha", getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => "directory-title",
    runtime: { socketPath, authSecret: "fixture", followerRegistry: registry, protocolIdentity: protocol, startPolling() {}, stopPolling() {} },
    topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      options?.assertAuthority?.();
      if (method === "createForumTopic") return { message_thread_id: nextThreadId++ } as TResponse;
      if (method === "sendMessage") {
        messages.push(body);
        if (Number(body.message_thread_id) === 42) connectedNotice.resolve();
        return { message_id: Number(body.message_thread_id) + 100 } as TResponse;
      }
      if (method === "editMessageText") {
        noticeEdits.push(body);
        if (String(body.text).includes("Navigator")) renamedNotice.resolve();
        if (String(body.text).includes("Beta")) resetNotice.resolve();
      } else assert.equal(method, "editForumTopic");
      return true as TResponse;
    }, callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}),
    setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await runtime.startPolling("ctx");
    const registered = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.register", requestId: "follower:1", auth: "fixture",
      registration: { instanceId: "follower", registrationGeneration: "follower:1", cwd: "/repo/beta", sessionId: "session-beta",
        connectedAtMs: 1, protocol } } });
    assert.ok(registered?.kind === "bus.ack" && registered.ok, JSON.stringify(registered));
    const target = { chatId: 7, threadId: 42 }, request = { auth: "fixture", instanceId: "follower", registrationGeneration: "follower:1", target, sentAtMs: 1 };
    assert.equal(registry.get("follower")?.target?.threadId, target.threadId);
    await waitForUnrefBackgroundTask(connectedNotice.promise, "follower connected notice");
    const renamed = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { ...request, kind: "follower.renameThread", requestId: "rename", threadName: "Navigator" } });
    assert.ok(renamed?.kind === "bus.ack" && renamed.ok, JSON.stringify(renamed));
    await waitForUnrefBackgroundTask(renamedNotice.promise, "follower rename edit");
    const result = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { ...request, kind: "follower.resetThreadName", requestId: "reset" } });
    assert.ok(result?.kind === "bus.ack" && result.ok, JSON.stringify(result));
    assert.deepEqual(result.result, { threadName: "Beta" });
    await waitForUnrefBackgroundTask(resetNotice.promise, "follower reset edit");
    assert.deepEqual(messages.map(body => (body as Record<string, unknown>).message_thread_id), [41, 42]);
    assert.deepEqual(noticeEdits, ["Navigator", "Beta"].map(name => ({ chat_id: 7, message_id: 142,
      text: `<b>📡 Instance <i>${name}</i> connected.</b>`, parse_mode: "HTML" })));
  } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
});

test("Live same-cwd suffixes coexist with a manual override that resets in Names mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-display-same-cwd-"));
  const socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const cwd = "/repo/extensions";
  const leaderIdentity = store.claimWorkspaceIdentity(cwd, "leader");
  assert.ok(leaderIdentity);
  store.upsertWorkspaceBinding({ ...leaderIdentity, target: { chatId: 7, threadId: 41 },
    threadName: "Anchor", updatedAtMs: 1 }, "leader");
  store.upsert({ profileKey: "cwd:/repo/extensions", owner: { kind: "leader", cwd, instanceId: "leader" },
    instanceId: "leader", target: { chatId: 7, threadId: 41 }, slot: leaderIdentity.slot,
    threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
  const followerIdentity = store.claimWorkspaceIdentity(`${cwd}/`, "follower");
  assert.ok(followerIdentity);
  store.upsertWorkspaceBinding({ ...followerIdentity, target: { chatId: 7, threadId: 42 },
    threadName: "Briar", updatedAtMs: 1 }, "follower");
  store.upsert({ profileKey: "manual:follower", owner: { kind: "manual-follower", instanceId: "follower" },
    instanceId: "follower", target: { chatId: 7, threadId: 42 }, slot: followerIdentity.slot,
    threadName: "Briar", status: "active", createdAtMs: 1, updatedAtMs: 1 });
  const registry = createTelegramBusFollowerRegistry();
  const followerProtocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE,
      TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT] });
  registry.register({ instanceId: "follower", target: { chatId: 7, threadId: 42 },
    registrationGeneration: "follower:1", connectedAtMs: 1, protocol: followerProtocol,
    slot: followerIdentity.slot, threadName: "Briar" });
  let mode: TelegramThreadDisplayMode = "names";
  const titles: string[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
      startPolling() {}, stopPolling() {} }, instanceId: "leader", getAllowedUserId: () => undefined,
    getCurrentLeaderEpoch: () => 1, getTelegramProfile: () => "default",
    getThreadDisplayMode: () => mode,
    async persistThreadDisplayMode(nextMode) { mode = nextMode; }, topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      assert.equal(method, "editForumTopic"); titles.push(String(body.name)); return true as TResponse;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await store.persist();
    await runtime.startPolling("ctx");
    await runtime.setThreadDisplayMode!("directory-snake");
    assert.deepEqual(titles, ["extensions_a", "extensions_b"]);
    assert.ok(store.listWorkspaceBindings().every(binding => binding.showSlotSuffix === undefined));
    const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.renameThread", requestId: "follower:rename", instanceId: "follower",
      registrationGeneration: "follower:1",
      target: { chatId: 7, threadId: 42 },
      threadName: "Navigator", sentAtMs: 2,
    } });
    assert.ok(response?.kind === "bus.ack");
    assert.equal(response.requestId, "follower:rename");
    assert.equal(response.ok, true);
    assert.deepEqual(response.result, { threadName: "Navigator" });
    assert.deepEqual(titles, ["extensions_a", "extensions_b", "Navigator"]);
    const renamed = store.getWorkspaceBinding(cwd, followerIdentity.instanceSlot);
    assert.equal(renamed?.threadName, "Briar");
    assert.equal(renamed?.manualThreadName, "Navigator");
    assert.equal(renamed?.displayTitle, "Navigator");
    assert.equal(registry.get("follower")?.threadName, "Navigator");
    await runtime.setThreadDisplayMode!("names");
    assert.deepEqual(titles, ["extensions_a", "extensions_b", "Navigator", "Anchor"]);
    assert.equal(renamed?.target.threadId, 42);
    assert.equal(renamed?.slot, "B");
    const resetResponse = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.resetThreadName",
        requestId: "follower:reset-name",
        instanceId: "follower",
        registrationGeneration: "follower:1",
        target: { chatId: 7, threadId: 42 },
        sentAtMs: 3,
      },
    });
    assert.ok(resetResponse?.kind === "bus.ack" && resetResponse.ok);
    assert.deepEqual(resetResponse.result, { threadName: "Briar" });
    assert.equal(
      store.getWorkspaceBinding(cwd, followerIdentity.instanceSlot)
        ?.manualThreadName,
      undefined,
    );
    assert.equal(
      store.getWorkspaceBinding(cwd, followerIdentity.instanceSlot)
        ?.displayTitle,
      "Briar",
    );
    assert.equal(registry.get("follower")?.threadName, "Briar");
    assert.equal(titles.at(-1), "Briar");
    assert.ok(store.listWorkspaceBindings().every(binding => binding.showSlotSuffix === undefined));
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ["directory-title", "directory-snake"] as const)
test(`Automatic same-cwd display skips dormant slotless tabs before updating the live leader (${mode})`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "pt-display-dormant-slotless-")), socketPath = join(dir, "bus.sock");
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") }), cwd = "/repo/extensions";
  const dormant = store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd)!,
    target: { chatId: 7, threadId: 10 }, threadName: "Cedar", displayTitle: "Extensions", updatedAtMs: 1 });
  assert.ok(dormant); assert.equal(dormant.slot, undefined);
  const leader = store.claimWorkspaceIdentity(cwd, "leader", undefined, { sessionId: "leader-session" }); assert.ok(leader);
  const follower = store.claimWorkspaceIdentity(cwd, "follower", undefined, { sessionId: "follower-session" }); assert.ok(follower);
  const title = (slot?: string) => mode === "directory-title" ? `Extensions${slot ? ` ${slot}` : ""}` : `extensions${slot ? `_${slot.toLowerCase()}` : ""}`;
  store.upsertWorkspaceBinding({ ...leader, target: { chatId: 7, threadId: 41 }, threadName: "Anchor", displayTitle: title(), updatedAtMs: 1 }, "leader");
  store.upsertWorkspaceBinding({ ...follower, target: { chatId: 7, threadId: 42 }, threadName: "Briar", displayTitle: title(follower.slot), updatedAtMs: 1 }, "follower");
  store.upsert({ profileKey: "leader-key", owner: { kind: "leader", cwd, instanceId: "leader" }, instanceId: "leader",
    target: { chatId: 7, threadId: 41 }, slot: leader.slot, threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
  const registry = createTelegramBusFollowerRegistry(), calls: { target: unknown; title: unknown }[] = [], errors: unknown[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, followerStaleAfterMs: 25,
      followerPruneIntervalMs: 1000, startPolling() {}, stopPolling() {} }, instanceId: "leader", getAllowedUserId: () => undefined,
    getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => mode, persistThreadDisplayMode: async () => {}, topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      assert.equal(method, "editForumTopic"); calls.push({ target: body.message_thread_id, title: body.name });
      if (body.message_thread_id === 10) throw new Error("TOPIC_ID_INVALID: dormant tab");
      return true as TResponse;
    }, callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}), setSyncState() {},
    setLeaderTarget() {}, recordRuntimeEvent(_category, error, details) { if (error instanceof Error || details?.phase === "thread-display-reconcile") errors.push(error); },
  });
  try {
    await store.persist(); await runtime.startPolling("ctx");
    registry.register({ instanceId: "follower", registrationGeneration: "follower:1", target: { chatId: 7, threadId: 42 },
      protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "test", capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT] }),
      slot: follower.slot, threadName: "Briar", connectedAtMs: Date.now() });
    t.mock.timers.tick(25);
    // The title is visible only after the asynchronous snapshot commit, not at API acknowledgement.
    const deadline = performance.now() + 1000;
    while (!errors.length && store.getWorkspaceBinding(cwd, undefined, "leader-session")?.displayTitle !== title(leader.slot) && performance.now() < deadline)
      await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [{ target: 41, title: title(leader.slot) }], "A historical slotless tab must not block a live suffix update");
    assert.deepEqual(errors, []);
    assert.equal(store.listWorkspaceBindings().find(b => b.bindingKey === leader.bindingKey)?.displayTitle, title(leader.slot));
    assert.equal(store.listWorkspaceBindings().find(b => b.bindingKey === dormant.bindingKey)?.displayTitle, "Extensions");
    await runtime.setThreadDisplayMode!(mode);
    assert.deepEqual(calls, [{ target: 41, title: title(leader.slot) }], "Mode application also skips dormant slotless repair");
    assert.equal(store.list().some(record => record.target.threadId === 10), false);
  } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
});

for (const loss of ["disconnect", "replacement"] as const)
test(`Live slotless title repair retains the follower registration fence (${loss})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-display-live-slotless-")), store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const binding = store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo/follower")!, target: { chatId: 7, threadId: 42 },
    threadName: "Briar", displayTitle: "B", updatedAtMs: 1 }); assert.ok(binding); assert.equal(binding.slot, undefined);
  const registry = createTelegramBusFollowerRegistry(), registration = { instanceId: "follower", registrationGeneration: "follower:1",
    target: { chatId: 7, threadId: 42 }, protocol: TEST_BUS_PROTOCOL_IDENTITY, connectedAtMs: 1 };
  registry.register(registration); let calls = 0;
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    instanceId: "leader", getAllowedUserId: () => undefined, getCurrentLeaderEpoch: () => 1, getThreadDisplayMode: () => "letters", topicTargetStore: store,
    async callApi<TResponse>(method: string) {
      assert.equal(method, "editForumTopic"); calls++;
      if (loss === "disconnect") registry.remove("follower"); else registry.register({ ...registration, registrationGeneration: "follower:2" });
      return true as TResponse;
    }, callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await store.persist(); await assert.rejects(runtime.reconcileThreadDisplay!(), /binding changed/);
    assert.equal(calls, 1); assert.equal(store.listWorkspaceBindings()[0]!.displayTitle, "B");
  } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
});

test("Leader display repair recovers a cold slotless binding without granting it routing ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-slotless-display-"));
  const path = join(dir, "state.json");
  const original = createTelegramTopicTargetStore({ path });
  original.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity("/retained")!,
    target: { chatId: 7, threadId: 42 }, threadName: "Anchor", displayTitle: "A", updatedAtMs: 1,
  });
  await original.persist();
  const store = createTelegramTopicTargetStore({ path });
  await store.load();
  let reject = true;
  let epoch: number | undefined = 1;
  const calls: string[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: createTelegramBusFollowerRegistry(),
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    instanceId: "leader", getAllowedUserId: () => undefined, getCurrentLeaderEpoch: () => epoch,
    getThreadDisplayMode: () => "letters", topicTargetStore: store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      assert.equal(method, "editForumTopic");
      assert.equal(body.message_thread_id, 42);
      calls.push(String(body.name));
      if (reject) throw new Error("title acknowledgement unavailable");
      return true as TResponse;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await assert.rejects(runtime.reconcileThreadDisplay!(), /acknowledgement unavailable/);
    assert.equal(store.getWorkspaceBinding("/retained")?.displayTitle, "A");
    reject = false;
    epoch = undefined;
    await assert.rejects(runtime.reconcileThreadDisplay!(), /authority/);
    assert.deepEqual(calls, ["Anchor"]);
    epoch = 1;
    assert.deepEqual(await runtime.reconcileThreadDisplay!(), { changed: 1 });
    assert.deepEqual(calls, ["Anchor", "Anchor"]);
    const cold = createTelegramTopicTargetStore({ path });
    await cold.load();
    assert.equal(cold.getWorkspaceBinding("/retained")?.displayTitle, "Anchor");
    assert.equal(cold.getWorkspaceBinding("/retained")?.slot, undefined);
    assert.deepEqual(cold.list(), [], "display repair creates no live owner record");
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader display application retains acknowledged partial progress and retries only the remainder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-display-partial-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const registry = createTelegramBusFollowerRegistry();
  for (const [cwd, instanceId, slot, threadName, threadId] of [
    ["/leader", "leader", "A", "Anchor", 41],
    ["/follower", "follower", "B", "Beacon", 42],
  ] as const) {
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd)!,
      target: { chatId: 7, threadId }, slot, threadName, updatedAtMs: 1 });
    if (instanceId === "leader") store.upsert({ profileKey: "cwd:/leader",
      owner: { kind: "leader", cwd, instanceId }, instanceId, target: { chatId: 7, threadId },
      slot, threadName, status: "active", createdAtMs: 1, updatedAtMs: 1 });
  }
  registry.register({ instanceId: "follower", target: { chatId: 7, threadId: 42 },
    registrationGeneration: "follower:1", connectedAtMs: 1,
    protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "test",
      capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE] }),
    threadName: "Beacon", slot: "B" });
  let mode: TelegramThreadDisplayMode = "names";
  let rejectFollower = true;
  const calls: string[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: registry,
      protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
    instanceId: "leader", getAllowedUserId: () => undefined, getCurrentLeaderEpoch: () => 2,
    getTelegramProfile: () => "work", getThreadDisplayMode: () => mode,
    async persistThreadDisplayMode(nextMode, isCurrent) { assert.equal(isCurrent(), true); mode = nextMode; },
    topicTargetStore: store,
    async callApi<TResponse>(_method: string, body: Record<string, unknown>) {
      calls.push(String(body.name));
      if (rejectFollower && body.name === "B") throw new Error("fixture follower title rejection");
      return true as TResponse;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
  });
  try {
    await store.persist();
    await assert.rejects(runtime.setThreadDisplayMode!("letters"), /fixture follower title rejection/);
    assert.equal(mode, "letters");
    assert.equal(store.getWorkspaceBinding("/leader")?.displayTitle, "A");
    assert.equal(store.getWorkspaceBinding("/follower")?.displayTitle, undefined);
    rejectFollower = false;
    await runtime.setThreadDisplayMode!("letters");
    assert.deepEqual(calls, ["A", "B", "B"]);
    assert.equal(store.getWorkspaceBinding("/follower")?.displayTitle, "B");
    assert.equal(store.getWorkspaceBinding("/leader")?.threadName, "Anchor");
    assert.equal(store.getWorkspaceBinding("/follower")?.threadName, "Beacon");
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader display application fences late profile and follower-generation changes", async () => {
  for (const scenario of ["profile", "generation"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `pi-telegram-display-${scenario}-`));
    const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
    const registry = createTelegramBusFollowerRegistry();
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/follower")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon", updatedAtMs: 1 });
    const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
      capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE] });
    registry.register({ instanceId: "follower", target: { chatId: 7, threadId: 42 },
      registrationGeneration: "follower:1", connectedAtMs: 1, protocol,
      threadName: "Beacon", slot: "B" });
    let profile = "work";
    let mode: TelegramThreadDisplayMode = "names";
    let releaseEdit: (() => void) | undefined;
    let announceEdit: (() => void) | undefined;
    const editStarted = new Promise<void>((resolve) => { announceEdit = resolve; });
    const editGate = new Promise<void>((resolve) => { releaseEdit = resolve; });
    let calls = 0;
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: registry,
        protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {} },
      instanceId: "leader", getAllowedUserId: () => undefined, getCurrentLeaderEpoch: () => 2,
      getTelegramProfile: () => profile, getThreadDisplayMode: () => mode,
      async persistThreadDisplayMode(nextMode) { mode = nextMode; }, topicTargetStore: store,
      async callApi<TResponse>() {
        calls++;
        if (calls === 1) { announceEdit?.(); await editGate; }
        return true as TResponse;
      },
      callMultipart: async () => true, downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
    });
    try {
      await store.persist();
      const pending = runtime.setThreadDisplayMode!("letters");
      await editStarted;
      if (scenario === "profile") profile = "other";
      else registry.register({ ...registry.get("follower")!, registrationGeneration: "follower:2" });
      releaseEdit?.();
      await assert.rejects(pending, /authority|binding changed/);
      assert.equal(mode, "letters");
      assert.equal(store.getWorkspaceBinding("/follower")?.displayTitle, undefined);
      profile = "work";
      await runtime.setThreadDisplayMode!("letters");
      assert.equal(store.getWorkspaceBinding("/follower")?.displayTitle, "B");
      assert.equal(store.getWorkspaceBinding("/follower")?.threadName, "Beacon");
      assert.equal(calls, 2);
    } finally {
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Bus leader runtime provisions leader target before polling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-target-"));
  const socketPath = join(dir, "bus.sock");
  const events: string[] = [];
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: createTelegramBusFollowerRegistry(),
    provisionLeaderTarget: (ctx) => {
      events.push(`leader:${ctx}`);
    },
    startPolling: () => {
      events.push("poll:start");
    },
    stopPolling: () => {
      events.push("poll:stop");
    },
  });
  try {
    await runtime.startPolling("ctx");
    await runtime.stopPolling();
    assert.deepEqual(events, ["leader:ctx", "poll:start", "poll:stop"]);
  } finally {
    await runtime.stopPolling().catch(() => undefined);
  }
});

test("Bus leader runtime stopped during startup never publishes its follower endpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-stop-during-start-"));
  const socketPath = join(dir, "bus.sock");
  let finishProvisioning!: () => void;
  let provisioningStarted!: () => void;
  const provisioningGate = new Promise<void>((resolve) => { finishProvisioning = resolve; });
  const started = new Promise<void>((resolve) => { provisioningStarted = resolve; });
  let polling = 0;
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: createTelegramBusFollowerRegistry(),
    provisionLeaderTarget: async () => {
      provisioningStarted();
      await provisioningGate;
    },
    startPolling: () => { polling += 1; },
    stopPolling: () => undefined,
  });
  try {
    const startup = runtime.startPolling("ctx");
    await started;
    // Session shutdown arrives while the leader is still replaying cleanup.
    await runtime.stopPolling();
    finishProvisioning();
    await startup;
    await assert.rejects(() =>
      sendTelegramBusLocalEnvelope({
        socketPath,
        timeoutMs: 50,
        envelope: {
          kind: "follower.register",
          requestId: "stop-during-start:1",
          registration: { instanceId: "late", registrationGeneration: "late:1", connectedAtMs: 1000 },
        },
      }),
    "A stopped leader's endpoint never starts listening for followers");
    assert.equal(polling, 0, "A stopped startup never begins polling");
  } finally {
    finishProvisioning();
    await runtime.stopPolling().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime keeps follower endpoint unpublished during cleanup replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-replay-fence-"));
  const socketPath = join(dir, "bus.sock");
  let finishProvisioning!: () => void;
  let provisioningStarted!: () => void;
  const provisioningGate = new Promise<void>((resolve) => {
    finishProvisioning = resolve;
  });
  const started = new Promise<void>((resolve) => {
    provisioningStarted = resolve;
  });
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: createTelegramBusFollowerRegistry(),
    provisionLeaderTarget: async () => {
      provisioningStarted();
      await provisioningGate;
    },
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    const startup = runtime.startPolling("ctx");
    await started;
    const probe = () =>
      sendTelegramBusLocalEnvelope({
        socketPath,
        timeoutMs: 50,
        envelope: {
          kind: "follower.register",
          requestId: "replay-fence:1",
          registration: {
            instanceId: "replay-fence",
            registrationGeneration: "replay-fence:1",
            connectedAtMs: 1000,
          },
        },
      });
    await assert.rejects(probe);
    finishProvisioning();
    await startup;
    assert.equal((await probe())?.kind, "bus.ack");
  } finally {
    finishProvisioning();
    await runtime.stopPolling().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime starts the local server around polling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-"));
  const socketPath = join(dir, "bus.sock");
  const events: string[] = [];
  const registry = createTelegramBusFollowerRegistry();
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    followerPruneIntervalMs: 10,
    startPolling: () => {
      events.push("poll:start");
    },
    stopPolling: () => {
      events.push("poll:stop");
    },
  });
  try {
    await runtime.startPolling("ctx");
    assert.equal(
      (
        await sendTelegramBusLocalEnvelope({
          socketPath,
          envelope: {
            kind: "follower.register",
            requestId: "inst-a:1",
            registration: {
              instanceId: "inst-a",
              connectedAtMs: 1000,
              registrationGeneration: "inst-a:1",
              protocol: TEST_BUS_PROTOCOL_IDENTITY,
            },
          },
        })
      )?.kind,
      "bus.ack",
    );
    assert.equal(registry.get("inst-a")?.instanceId, "inst-a");
    if (process.platform !== "win32") {
      const resolvedSocketPath = resolveTelegramBusSocketPath(socketPath);
      unlinkSync(resolvedSocketPath);
      await waitForCondition(() => existsSync(resolvedSocketPath));
    }
    assert.deepEqual(events, ["poll:start"]);
    await runtime.stopPolling();
    assert.deepEqual(events, ["poll:start", "poll:stop"]);
    await assert.rejects(
      sendTelegramBusLocalEnvelope({
        socketPath,
        envelope: {
          kind: "follower.heartbeat",
          requestId: "inst-a:2",
          instanceId: "inst-a",
          sentAtMs: 2000,
        },
        timeoutMs: 50,
      }),
    );
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime tolerates transient follower heartbeat stalls by default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-prune-grace-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  let nowMs = TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS - 1;
  registry.register({ instanceId: "delayed", connectedAtMs: 0 });
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => nowMs,
    followerPruneIntervalMs: 5,
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(registry.get("delayed")?.instanceId, "delayed");
    nowMs = TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS + 1;
    await waitForCondition(() => registry.get("delayed") === undefined);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime prunes stale followers while polling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-prune-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  const runtimeEvents: string[] = [];
  let nowMs = 1000;
  registry.register({ instanceId: "fresh", connectedAtMs: 950 });
  registry.register({ instanceId: "stale", connectedAtMs: 0 });
  registry.heartbeat("fresh", 950);
  registry.heartbeat("stale", 0);
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => nowMs,
    followerPruneIntervalMs: 5,
    followerStaleAfterMs: 100,
    startPolling: () => undefined,
    stopPolling: () => undefined,
    recordRuntimeEvent: (category, error, details) => {
      runtimeEvents.push(
        `${category}:${details?.phase}:${details?.instanceId}:${String(error)}`,
      );
    },
  });
  try {
    await runtime.startPolling("ctx");
    await waitForCondition(() => registry.get("stale") === undefined);
    assert.equal(registry.get("fresh")?.instanceId, "fresh");
    assert.equal(
      runtimeEvents.includes(
        "bus:follower-pruned:stale:Telegram bus follower heartbeat stale; preserving thread binding",
      ),
      true,
    );
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const drift of ["epoch", "profile"] as const)
test(`Follower prune cannot run session housekeeping for a replacement ${drift}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-prune-owner-"));
  const registry = createTelegramBusFollowerRegistry(), prune = registry.pruneStale;
  registry.register({ instanceId: "dead", connectedAtMs: 0, pid: 4242, registrationGeneration: "old" });
  let epoch = 1, profile = "work", passes = 0, firstSweep: number | undefined;
  registry.pruneStale = (...args) => { passes++; return prune(...args); };
  const runtime = createTelegramBusLeaderRuntime({
    socketPath: join(dir, "bus.sock"), followerRegistry: registry,
    getCurrentLeaderEpoch: () => epoch, getTelegramProfile: () => profile,
    getNowMs: () => 1000, followerPruneIntervalMs: 5, followerStaleAfterMs: 100,
    isFollowerProcessAlive: () => false,
    async shouldCleanupConfirmedDeadFollower() {
      if (drift === "epoch") epoch++; else profile = "other";
      return false;
    },
    afterFollowerPrune() { firstSweep ??= passes; },
    startPolling() {}, stopPolling() {},
  });
  try {
    await runtime.startPolling("ctx");
    await waitForCondition(() => firstSweep !== undefined);
    assert.equal(firstSweep, 2, "only the first current pass may sweep");
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader owns one generation-fenced follower prune", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-prune-gate-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "dead",
    connectedAtMs: 0,
    pid: 4242,
    registrationGeneration: "generation-dead",
  });
  let policyCalls = 0;
  let releasePolicy: (() => void) | undefined;
  const policy = new Promise<void>((resolve) => {
    releasePolicy = resolve;
  });
  const cleaned: string[] = [];
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => 1000,
    followerPruneIntervalMs: 5,
    followerStaleAfterMs: 100,
    isFollowerProcessAlive: () => false,
    async shouldCleanupConfirmedDeadFollower() {
      policyCalls += 1;
      await policy;
      return true;
    },
    onFollowerConfirmedDead(follower) {
      cleaned.push(follower.instanceId);
    },
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await waitForCondition(() => policyCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(policyCalls, 1);
    await runtime.stopPolling();
    releasePolicy?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(cleaned, []);
  } finally {
    releasePolicy?.();
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pruned follower observation retries delayed death and failed preservation without restoring routing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const initial of ["alive", "unknown", "dead"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-delayed-preserve-"));
    const socketPath = join(dir, "bus.sock");
    const registry = createTelegramBusFollowerRegistry();
    registry.register({ instanceId: "old", profileKey: "owner", pid: 42,
      target: { chatId: 7, threadId: 11 }, connectedAtMs: 0, registrationGeneration: "old:1" });
    let liveness: "alive" | "unknown" | "dead" = initial;
    let probes = 0;
    let attempts = 0;
    let completed = 0;
    let failures = 0;
    let deletes = 0;
    const runtime = createTelegramBusLeaderRuntime({
      socketPath, followerRegistry: registry, getNowMs: () => 1000,
      followerStaleAfterMs: 100, getCurrentLeaderEpoch: () => 1,
      isFollowerProcessAlive(pid) {
        assert.equal(pid, 42);
        probes++;
        if (liveness === "unknown") throw new Error("probe unavailable");
        return liveness === "alive";
      },
      shouldCleanupConfirmedDeadFollower: () => false,
      onFollowerConfirmedDead() { deletes++; },
      onFollowerConfirmedDeadPreserved(follower, isCurrent) {
        assert.equal(follower.registrationGeneration, "old:1");
        assert.equal(isCurrent(), true);
        if (++attempts === 1) throw new Error("publication unavailable");
        completed++;
        return true;
      },
      recordRuntimeEvent(_category, _error, details) {
        if (details?.phase === "follower-confirmed-dead-preserve") failures++;
      },
      startPolling() {}, stopPolling() {},
    });
    try {
      await runtime.startPolling("ctx");
      t.mock.timers.tick(1000);
      await waitForCondition(() => probes > 0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(registry.list(), []);
      const ack = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
        kind: "follower.heartbeat", requestId: "old:heartbeat", instanceId: "old",
        registrationGeneration: "old:1", sentAtMs: 1000,
      } });
      assert.equal(ack?.kind === "bus.ack" && ack.ok, false, "retained evidence is not routing authority");
      if (initial !== "dead") {
        assert.equal(attempts, 0);
        liveness = "dead";
        t.mock.timers.tick(1000);
      }
      await waitForCondition(() => failures === 1);
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(1000);
      await waitForCondition(() => completed === 1);
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(5000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(attempts, 2, "successful preservation ends observation");
      assert.equal(deletes, 0);
      assert.deepEqual(registry.list(), []);
    } finally {
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Deferred preservation recovers native publication and admission prefixes without duplicate inactivity or leases", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const failure of ["write", "commit-ack", "admission-ack", "policy", "fenced", "revived"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserve-prefix-"));
    const path = join(dir, "state.json");
    const registry = createTelegramBusFollowerRegistry();
    const follower = { instanceId: "old", profileKey: "manual:owner", pid: 42,
      target: { chatId: 7, threadId: 11 }, slot: "A", connectedAtMs: 0, registrationGeneration: "old:1" };
    registry.register(follower);
    let now = 1000;
    let alive = true;
    let armed = false;
    let injected = false;
    let probes = 0;
    let failures = 0;
    let preserved = 0;
    let writes = 0;
    let apiCalls = 0;
    const admission = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"),
      profileKey: "default", owner: { processId: process.pid, processBirthId: `${process.pid}:prefix` },
      getProcessLiveness: () => "alive" });
    const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ({
      ...admission,
      acquireAdmission(input) {
        const result = admission.acquireAdmission(input);
        if (armed && failure === "admission-ack" && !injected) {
          injected = true;
          throw new Error("admission acknowledgement lost");
        }
        return result;
      },
    }) });
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => now,
      commitPersist(commit) {
        if (!armed) { commit(); return true; }
        writes++;
        assert.ok(admission.read().leases.some((lease) => lease.operationKind === "workspace.preserve-dead-follower"));
        if (!injected && failure === "revived") { injected = true; alive = true; }
        if (!injected && (failure === "write" || failure === "commit-ack")) {
          injected = true;
          if (failure === "commit-ack") commit();
          throw new Error("snapshot publication interrupted");
        }
        commit();
        return true;
      },
    });
    store.upsert({ profileKey: follower.profileKey, instanceId: follower.instanceId,
      target: follower.target, slot: "A", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/old")!,
      target: follower.target, slot: "A", updatedAtMs: 1 });
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: registry,
        protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
        startPolling() {}, stopPolling() {}, getNowMs: () => now, followerStaleAfterMs: 100,
        isFollowerProcessAlive() { probes++; return alive; },
        shouldCleanupConfirmedDeadFollower() {
          if (failure === "policy" && !injected) { injected = true; throw new Error("policy unavailable"); }
          return false;
        } },
      instanceId: "leader", getAllowedUserId: () => undefined, topicTargetStore: store,
      getCurrentLeaderEpoch: () => 1, getTelegramProfile: () => "default",
      runWorkspaceOperation: operations.run,
      async callApi<TResponse>() { apiCalls++; return true as TResponse; },
      callMultipart: async () => true, downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
      recordRuntimeEvent(_category, _error, details) {
        if (details?.phase === "follower-confirmed-dead-preserve" ||
            details?.phase === "follower-confirmed-dead-cleanup-policy") failures++;
        if (details?.phase === "follower-confirmed-dead-preserved") preserved++;
      },
    });
    try {
      await store.persist();
      await runtime.startPolling("ctx");
      armed = true;
      t.mock.timers.tick(1000);
      await waitForCondition(() => probes > 0);
      await new Promise((resolve) => setImmediate(resolve));
      const fence = failure === "fenced" ? admission.acquireRetirementFence({
        operationId: "other-retirement", retirementIntentId: "intent", bindingKey: "other", slot: "B",
        target: { chatId: 7, threadId: 99 }, leaderEpoch: 1, retirementRequestedAtMs: 1,
      }) : undefined;
      if (fence) assert.equal(fence.kind, "acquired");
      alive = false;
      now = 2000;
      t.mock.timers.tick(1000);
      await waitForCondition(() => failure === "revived" ? preserved === 1 : failures === 1, 2000);
      const disk = createTelegramTopicTargetStore({ path });
      await disk.load();
      assert.equal(disk.list().length, failure === "commit-ack" ? 0 : 1);
      assert.equal(disk.listWorkspaceBindings()[0]?.inactiveSinceMs, failure === "commit-ack" ? 2000 : undefined);
      await new Promise((resolve) => setImmediate(resolve));
      if (fence?.kind === "acquired") assert.equal(admission.releaseUnissuedRetirementFence(fence.fence), true);
      alive = false;
      now = 3000;
      t.mock.timers.tick(1000);
      await waitForCondition(() => preserved > 0 && store.list().length === 0, 2000);
      await disk.load();
      assert.equal(disk.listWorkspaceBindings()[0]?.inactiveSinceMs, failure === "commit-ack" ? 2000 : 3000);
      assert.equal(writes, failure === "write" || failure === "revived" ? 2 : 1);
      assert.equal(disk.listWorkspaceBindings()[0]?.slot, "A");
      assert.deepEqual(disk.listSyncObservations(), []);
      assert.deepEqual(admission.read().leases, [], failure);
      assert.deepEqual(registry.list(), []);
      assert.equal(apiCalls, 0);
    } finally {
      armed = false;
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Deferred preservation drops obsolete scopes and never upgrades observations into deletion", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const change of ["instance", "profile-key", "target", "epoch", "profile", "stop", "cleanup-enabled", "cleanup-failure", "missing-generation", "invalid-pid"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserve-scope-"));
    const registry = createTelegramBusFollowerRegistry();
    const old = { instanceId: "old", profileKey: "owner", target: { chatId: 7, threadId: 11 },
      connectedAtMs: 0, pid: change === "invalid-pid" ? 0 : 42,
      registrationGeneration: change === "missing-generation" ? undefined : "old:1" };
    registry.register(old);
    let epoch = 1;
    let profile = "default";
    let alive = change !== "cleanup-failure";
    let cleanup = change === "cleanup-failure";
    let ticks = 0;
    let preserved = 0;
    let deletes = 0;
    const runtime = createTelegramBusLeaderRuntime({
      socketPath: join(dir, "bus.sock"), followerRegistry: registry,
      getCurrentLeaderEpoch: () => epoch, getTelegramProfile: () => profile,
      getNowMs() { ticks++; return 1000; }, followerStaleAfterMs: 100,
      isFollowerProcessAlive: () => alive, shouldCleanupConfirmedDeadFollower: () => cleanup,
      onFollowerConfirmedDead() { deletes++; throw new Error("delete outcome unknown"); },
      onFollowerConfirmedDeadPreserved() { preserved++; return true; },
      startPolling() {}, stopPolling() {},
    });
    const tick = async () => {
      const before = ticks;
      t.mock.timers.tick(1000);
      await waitForCondition(() => ticks > before);
      await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      await runtime.startPolling("ctx");
      await tick();
      assert.deepEqual(registry.list(), []);
      if (["instance", "profile-key", "target"].includes(change)) {
        const replacement = { ...old, instanceId: change === "instance" ? "old" : "new",
          profileKey: change === "profile-key" ? "owner" : "other",
          target: change === "target" ? old.target : { chatId: 7, threadId: 12 },
          registrationGeneration: "new:1", pid: 43 };
        registry.register(replacement);
        registry.remove(replacement.instanceId);
      }
      if (change === "epoch") epoch = 2;
      if (change === "profile") profile = "other";
      if (change === "stop") { await runtime.stopPolling(); await runtime.startPolling("replacement"); }
      if (change === "cleanup-enabled") cleanup = true;
      alive = false;
      await tick();
      epoch = 1;
      profile = "default";
      cleanup = false;
      await tick();
      assert.equal(preserved, 0, change);
      assert.equal(deletes, change === "cleanup-failure" ? 1 : 0, change);
      assert.deepEqual(registry.list(), []);
    } finally {
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Late old preservation failure cannot erase a replacement runtime's retained observation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserve-restart-"));
  const registry = createTelegramBusFollowerRegistry();
  const old = { instanceId: "same", profileKey: "owner", target: { chatId: 7, threadId: 11 },
    connectedAtMs: 0, pid: 42, registrationGeneration: "g1" };
  registry.register(old);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  let oldSettled = false;
  let newAlive = true;
  let newProbes = 0;
  let completed = 0;
  const runtime = createTelegramBusLeaderRuntime({
    socketPath: join(dir, "bus.sock"), followerRegistry: registry,
    getCurrentLeaderEpoch: () => 1, getNowMs: () => 1000, followerStaleAfterMs: 100,
    isFollowerProcessAlive(pid) { if (pid === 42) return false; newProbes++; return newAlive; },
    shouldCleanupConfirmedDeadFollower: () => false,
    async onFollowerConfirmedDeadPreserved(follower, isCurrent) {
      if (follower.registrationGeneration === "g1") {
        started = true;
        await held;
        assert.equal(isCurrent(), false);
        oldSettled = true;
        throw new Error("old publication rejected");
      }
      assert.equal(isCurrent(), true);
      completed++;
      return true;
    },
    startPolling() {}, stopPolling() {},
  });
  try {
    await runtime.startPolling("old");
    t.mock.timers.tick(1000);
    await waitForCondition(() => started);
    await runtime.stopPolling();
    registry.register({ ...old, pid: 43, registrationGeneration: "g2" });
    await runtime.startPolling("new");
    t.mock.timers.tick(1000);
    await waitForCondition(() => newProbes > 0);
    release();
    await waitForCondition(() => oldSettled);
    await new Promise((resolve) => setImmediate(resolve));
    newAlive = false;
    t.mock.timers.tick(1000);
    await waitForCondition(() => completed === 1);
    assert.deepEqual(registry.list(), []);
  } finally {
    release();
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Admitted replacement provisioning cancels an old observation before live registration", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserve-provision-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "same", profileKey: "old-owner", pid: 42, connectedAtMs: 0,
    target: { chatId: 7, threadId: 11 }, slot: "A", registrationGeneration: "g1" });
  let alive = true;
  let ticks = 0;
  let started = false;
  let preserved = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const runtime = createTelegramBusLeaderRuntime({
    socketPath, followerRegistry: registry, getCurrentLeaderEpoch: () => 1,
    getNowMs() { ticks++; return 1000; }, followerStaleAfterMs: 100,
    isFollowerProcessAlive: () => alive, shouldCleanupConfirmedDeadFollower: () => false,
    onFollowerConfirmedDeadPreserved() { preserved++; return true; },
    async provisionFollowerTarget() {
      started = true;
      await held;
      return { chatId: 7, threadId: 11, slot: "A" };
    },
    startPolling() {}, stopPolling() {},
  });
  let registration: ReturnType<typeof sendTelegramBusLocalEnvelope> | undefined;
  try {
    await runtime.startPolling("ctx");
    t.mock.timers.tick(1000);
    await waitForCondition(() => registry.list().length === 0);
    await new Promise((resolve) => setImmediate(resolve));
    registration = sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.register", requestId: "g2", registration: {
        instanceId: "same", profileKey: "new-owner", pid: 43, connectedAtMs: 1000,
        target: { chatId: 7, threadId: 11 }, slot: "A", registrationGeneration: "g2", protocol: TEST_BUS_PROTOCOL_IDENTITY,
      },
    } });
    await waitForCondition(() => started);
    alive = false;
    const before = ticks;
    t.mock.timers.tick(1000);
    await waitForCondition(() => ticks > before);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(preserved, 0, "the registry is not yet live, but provisioning already replaced ownership");
    release();
    const ack = await registration;
    assert.equal(ack?.kind === "bus.ack" && ack.ok, true);
  } finally {
    release();
    await registration;
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Preservation observation capacity is bounded by A-Z and overflow stays non-destructive", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserve-capacity-"));
  const registry = createTelegramBusFollowerRegistry();
  for (let index = 0; index < 27; index++) registry.register({
    instanceId: `f${index}`, profileKey: `owner${index}`, pid: 4000 + index,
    target: { chatId: 7, threadId: 100 + index }, connectedAtMs: 0, registrationGeneration: `g${index}`,
  });
  let alive = true;
  let probes = 0;
  let overflow = 0;
  const preserved: string[] = [];
  const runtime = createTelegramBusLeaderRuntime({
    socketPath: join(dir, "bus.sock"), followerRegistry: registry,
    getCurrentLeaderEpoch: () => 1, getNowMs: () => 1000, followerStaleAfterMs: 100,
    isFollowerProcessAlive() { probes++; return alive; },
    shouldCleanupConfirmedDeadFollower: () => false,
    onFollowerConfirmedDead() { assert.fail("observation cannot delete a Thread"); },
    onFollowerConfirmedDeadPreserved(follower) { preserved.push(follower.instanceId); return true; },
    recordRuntimeEvent(_category, _error, details) { if (details?.phase === "follower-preservation-capacity") overflow++; },
    startPolling() {}, stopPolling() {},
  });
  try {
    await runtime.startPolling("ctx");
    t.mock.timers.tick(1000);
    await waitForCondition(() => probes === 27);
    assert.equal(overflow, 1);
    assert.equal(preserved.length, 0);
    await new Promise((resolve) => setImmediate(resolve));
    alive = false;
    t.mock.timers.tick(1000);
    await waitForCondition(() => preserved.length === 26);
    assert.equal(preserved.includes("f26"), false);
    assert.deepEqual(registry.list(), []);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of [
  { fault: "none", reason: undefined },
  { fault: "local-reader-only", reason: "registration-changed" },
  { fault: "remote-reader-only", reason: "registration-changed" },
  { fault: "missing-source", reason: "work-not-proven-clear" },
  { fault: "foreign-source", reason: "work-not-proven-clear" },
  { fault: "leader", reason: "leader-excluded" },
  { fault: "stale-owner", reason: "invalid-request" },
  { fault: "stale-runtime", reason: "invalid-request" },
  { fault: "stale-generation", reason: "registration-changed" },
  { fault: "replacement", reason: "registration-changed" },
  { fault: "epoch", reason: "authority-changed" },
  { fault: "readers", reason: "reader-incompatible" },
  { fault: "work", reason: "work-not-proven-clear" },
  { fault: "stale-use", reason: "activity-changed" },
  { fault: "stale-selection", reason: "activity-changed" },
  { fault: "observation-expired", reason: "registration-changed" },
] as const) test(`Leader pruned follower writer revocation: ${scenario.fault}`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pt-follower-revoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const registry = createTelegramBusFollowerRegistry();
  const reader = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER] });
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [...reader.capabilities, TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION] });
  const target = { chatId: 7, threadId: 100 };
  const subject = { instanceId: "victim", profileKey: "manual:victim-process", cwd: "/victim",
    sessionId: "victim-session", registrationGeneration: "victim:1",
    connectedAtMs: 1, target, slot: "A", protocol: scenario.fault === "remote-reader-only" ? reader : protocol };
  const victim = registry.register(subject);
  const sibling = registry.register({ ...subject, instanceId: "sibling", profileKey: "manual:sibling",
    cwd: "/sibling", sessionId: "sibling-session", registrationGeneration: "sibling:1",
    target: { chatId: 7, threadId: 101 }, slot: "B" });
  registry.remove(victim.instanceId);
  let epoch = 5, clearWork = true, observationCurrent = true, releases = 0;
  let beforeCommit: (() => void) | undefined;
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000,
    commitPersist(commit) {
      beforeCommit?.();
      commit();
      return true;
    },
  });
  store.upsert({ instanceId: subject.instanceId,
    profileKey: scenario.fault === "leader" ? "leader:victim" : subject.profileKey,
    target, slot: "A", status: "active", createdAtMs: 1, updatedAtMs: 2 });
  store.upsertWorkspaceBinding({
    ...createTelegramWorkspaceBindingIdentity(subject.cwd, 0, subject.sessionId)!,
    target, slot: "A", updatedAtMs: 2, lastMeaningfulUseAtMs: 50,
    journalBindingsComplete: true, journalBindingKeys: [],
    ...(scenario.fault === "missing-source" ? {} : { journalSources: scenario.fault === "foreign-source" ? [
      { sessionId: subject.sessionId, recipientBindingKey: "manual:other" },
      { sessionId: "other-session", recipientBindingKey: subject.profileKey },
    ] : [{ sessionId: subject.sessionId, recipientBindingKey: subject.profileKey }] }),
  });
  await store.persist();
  const record = store.list()[0]!;
  const binding = store.listWorkspaceBindings()[0]!;
  beforeCommit = () => {
    if (scenario.fault === "replacement") registry.register(subject); // same wire generation, new incarnation
    if (scenario.fault === "observation-expired") observationCurrent = false;
    if (scenario.fault === "epoch") epoch++;
    if (scenario.fault === "readers") registry.register({ ...sibling, protocol: undefined });
    if (scenario.fault === "work") clearWork = false;
  };
  const result = await revokeTelegramBusFollowerConnection({
    leaderInstanceId: "leader", followerRegistry: registry,
    prunedRegistration: {
      follower: victim,
      isCurrent: () => observationCurrent,
      release: () => {
        releases++;
        observationCurrent = false;
      },
    },
    protocolIdentity: scenario.fault === "local-reader-only" ? reader : protocol,
    topicTargetStore: store, getCurrentLeaderEpoch: () => epoch,
    proveClearWork: (candidate) => {
      assert.deepEqual(candidate.binding, binding);
      assert.deepEqual(candidate.record, record);
      return clearWork;
    },
  }, {
    operationId: "evict-victim", leaderEpoch: epoch,
    record: scenario.fault === "stale-owner" ? { ...record, owner: { kind: "manual-follower", instanceId: "old-process" } } : record,
    binding: scenario.fault === "stale-use" ? { ...binding, lastMeaningfulUseAtMs: 49 } : binding,
    registration: {
      instanceId: scenario.fault === "stale-runtime" ? "old-runtime" : victim.instanceId,
      registrationGeneration: scenario.fault === "stale-generation" ? "victim:0" : subject.registrationGeneration,
      registrationIncarnation: victim.registrationIncarnation!,
    },
    selectedActivityMs: scenario.fault === "stale-selection" ? 49 : 50,
    isCurrent: () => true,
  });
  const disk = createTelegramTopicTargetStore({ path });
  await disk.load();
  const retained = disk.listWorkspaceBindings()[0]!;
  assert.deepEqual(retained.target, target);
  assert.equal(retained.slot, "A", "detachment does not release the slot");
  assert.ok(registry.get(sibling.instanceId));
  if (scenario.reason) {
    assert.deepEqual(result, { kind: "refused", reason: scenario.reason });
    assert.equal(retained.eviction, undefined);
    assert.equal(disk.list().length, 1);
    assert.equal(releases, 0);
    const live = registry.get(victim.instanceId);
    if (scenario.fault === "replacement") {
      assert.ok(live);
      assert.notEqual(live.registrationIncarnation, victim.registrationIncarnation);
    } else {
      assert.equal(live, undefined);
    }
  } else {
    assert.deepEqual(result, { kind: "revoked", operationId: "evict-victim",
      instanceId: victim.instanceId, target, slot: "A", bindingKey: binding.bindingKey });
    assert.equal(retained.eviction?.operationId, "evict-victim");
    assert.deepEqual(retained.eviction?.revokedWriter, {
      instanceId: victim.instanceId, registrationGeneration: subject.registrationGeneration,
      registrationIncarnation: victim.registrationIncarnation, profileKey: subject.profileKey,
      sessionId: subject.sessionId, bindingKey: binding.bindingKey, target,
    });
    assert.equal(retained.inactiveSinceMs, 1000);
    assert.deepEqual(disk.list(), []);
    assert.equal(releases, 1);
    assert.equal(registry.get(victim.instanceId), undefined);
  }
});

test("Preserved dead followers become inactive durably and rotate only on explicit demand after the inactivity cutoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserved-pressure-"));
  const path = join(dir, "state.json");
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  const admission = createTelegramWorkspaceAdmissionLedger({
    path: join(dir, "admission.json"), profileKey: "default",
    owner: { processId: process.pid, processBirthId: `${process.pid}:preserved` },
    getProcessLiveness: () => "alive",
  });
  const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => admission });
  let verifyDetachment = false;
  let nowMs = 1000;
  const cleanup = Promise.withResolvers<boolean>();
  const reconciled = Promise.withResolvers<void>();
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs,
    getExternalReservedSlots: admission.listReservedSlots,
    commitPersist(commit) {
      if (verifyDetachment) assert.ok(admission.read().leases.some((lease) =>
        lease.operationKind === "workspace.preserve-dead-follower"));
      commit();
      return true;
    },
  });
  for (let index = 0; index < 26; index++) {
    const instanceId = `dead-${index}`;
    const profileKey = `manual:owner-${index}`;
    const target = { chatId: 7, threadId: 100 + index };
    const slot = String.fromCharCode(65 + index);
    registry.register({ instanceId, profileKey, target, slot, pid: 4000 + index,
      connectedAtMs: 0, registrationGeneration: `${instanceId}:1` });
    store.upsert({ profileKey, instanceId, target, slot,
      status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity(`/old/${String(index).padStart(2, "0")}`, 0, "old-session")!,
      target, slot, updatedAtMs: 1, journalBindingKeys: [], journalBindingsComplete: true,
      ...(index === 1 ? { inactiveSinceMs: 900 } : {}),
    });
  }
  const accepted = [{ update: { update_id: 1,
    message: { chat: { id: 7 }, message_thread_id: 100 } } }];
  const capture = createTelegramWorkspaceExternalProtectionCapture({
    listFollowers: registry.list, getActiveTurnTarget: () => undefined, getQueuedItems: () => [],
    resolveLeaderJournal: () => ({ journal: { read: () => ({ entries: accepted }) } }),
    createFollowerJournalResolver: () => () => ({ journal: { read: () => ({ entries: [] }) } }),
    getJournalWriterProtection: () => "clear", getDeliveryAuthorityProtection: () => "clear",
  });
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [...TEST_BUS_PROTOCOL_IDENTITY.capabilities, TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
      TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT] });
  let allowedUserId: number | undefined;
  const effects: string[] = [];
  const errors: unknown[] = [];
  const runtime = createTelegramBusLeaderRuntimeAssembly({
    runtime: { socketPath, followerRegistry: registry, protocolIdentity: protocol,
      startPolling() {}, stopPolling() {}, getNowMs: () => nowMs,
      followerPruneIntervalMs: 5, followerStaleAfterMs: 100,
      isFollowerProcessAlive: () => false, shouldCleanupConfirmedDeadFollower: () => false },
    getAllowedUserId: () => allowedUserId, instanceId: "leader", topicTargetStore: store,
    getCurrentLeaderEpoch: () => 1, getWorkspaceAdmission: () => admission,
    runWorkspaceOperation(input, operation) {
      const result = operations.run(input, operation);
      if (input.operationKind === "workspace.reconcile-follower-provision")
        void result.then(() => reconciled.resolve(), reconciled.reject);
      return result;
    },
    captureWorkspaceExternalProtection: capture,
    workspaceRotation: {
      getAdmission: () => admission, runExclusive: operations.runExclusive,
      shouldDeleteReleasedThread: () => cleanup.promise,
      async deleteThread(authorize) {
        const target = authorize();
        assert.deepEqual(admission.read().leases.find(row => row.operationKind === "workspace.delete-released-thread")?.scope,
          { kind: "target", target });
        effects.push(`delete:${target.threadId}`);
      },
    },
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      effects.push(`${method}:${body.message_thread_id ?? "new"}`);
      return (method === "createForumTopic" ? { message_thread_id: 1000 } : true) as TResponse;
    },
    callMultipart: async () => true, downloadFile: async () => undefined,
    getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
    recordRuntimeEvent(_category, error) { if (error instanceof Error) errors.push(error); },
  });
  try {
    await store.persist();
    await runtime.startPolling("ctx");
    verifyDetachment = true;
    await waitForCondition(() => store.list().length === 0, 5000);
    verifyDetachment = false;
    assert.equal(effects.length, 0, "preservation must issue no Telegram requests");
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.deepEqual(restored.list(), []);
    assert.equal(restored.listWorkspaceBindings().length, 26);
    assert.equal(restored.getWorkspaceBinding("/old/01", "a", "old-session")?.inactiveSinceMs, 900);
    assert.ok(restored.listWorkspaceBindings().filter((binding) => binding.target.threadId !== 101)
      .every((binding) => binding.inactiveSinceMs === 1000));
    assert.deepEqual(restored.listSyncObservations(), []);
    assert.equal(capture(restored.getWorkspaceBinding("/old/00", "a", "old-session")!).acceptedWork, "protected");
    allowedUserId = 7;
    const demand = (id: string) => sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.register", requestId: `${id}:1`, demandNewConnection: true, registration: {
        instanceId: id, cwd: `/${id}`, sessionId: "fresh-session", connectedAtMs: nowMs,
        registrationGeneration: `${id}:1`, protocol,
      },
    } });
    // B retained its earlier inactivity stamp. No other assignment has crossed the cutoff.
    nowMs = 900 + 24_000;
    const early = await demand("early");
    assert.ok(early?.kind === "bus.ack" && !early.ok, JSON.stringify(early));
    assert.match(early.message ?? "", /No inactive slot/);
    assert.deepEqual(store.listWorkspaceBindings(), restored.listWorkspaceBindings());
    nowMs++;
    const ordinary = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.register", requestId: "ordinary:1", registration: {
        instanceId: "ordinary", cwd: "/ordinary", sessionId: "fresh-session", connectedAtMs: nowMs,
        registrationGeneration: "ordinary:1", protocol,
      },
    } });
    assert.equal(ordinary?.kind === "bus.ack" && ordinary.ok, false);
    assert.equal(ordinary?.kind === "bus.ack" ? ordinary.message : undefined, "Telegram Workspace slot reservation is unavailable.");
    assert.equal(store.getWorkspaceBinding("/ordinary", "a", "fresh-session"), undefined);
    assert.equal(effects.length, 0);
    const registration = await demand("fresh");
    assert.ok(registration?.kind === "bus.ack" && registration.ok, JSON.stringify(registration));
    await restored.load();
    assert.equal(restored.getWorkspaceBinding("/fresh", "a", "fresh-session")?.slot, "B");
    assert.equal(restored.getWorkspaceBinding("/old/01", "a", "old-session"), undefined);
    assert.ok(restored.isRetiredWorkspaceTarget({ chatId: 7, threadId: 101 }));
    assert.equal(restored.getWorkspaceBinding("/old/00", "a", "old-session")?.slot, "A");
    assert.deepEqual(effects.filter(effect => effect.startsWith("delete:")), []);
    // An empty ledger before the scheduled reconciliation starts is not completion.
    await waitForUnrefBackgroundTask(reconciled.promise, "fresh follower reconciliation", 2_000);
    cleanup.resolve(true);
    await waitForCondition(() => effects.includes("delete:101") && admission.read().leases.length === 0);
    const reopen = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
      kind: "follower.restoreWorkspace", requestId: "reopen:1", registration: {
        instanceId: "reopen", cwd: "/old/02", sessionId: "old-session", connectedAtMs: nowMs,
        registrationGeneration: "reopen:1", protocol,
      },
    } });
    assert.equal(reopen?.kind === "bus.ack" && reopen.ok, true);
    await restored.load();
    const rebound = restored.getWorkspaceBinding("/old/02", "a", "old-session");
    assert.equal(rebound?.slot, "C");
    assert.equal(rebound?.target.threadId, 102);
    assert.equal(rebound?.inactiveSinceMs, undefined);
    assert.deepEqual(effects.filter((effect) => effect.startsWith("delete:")), ["delete:101"]);
    assert.equal(effects.filter((effect) => effect.startsWith("createForumTopic:")).length, 1);
    assert.equal(accepted.length, 1);
    assert.deepEqual(errors, []);
  } finally {
    verifyDetachment = false;
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Preserved follower detachment rechecks external authority at commit and respects retirement admission", async () => {
  for (const race of ["replacement", "epoch", "profile", "revived", "stopped", "fenced"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-preserved-fence-"));
    const path = join(dir, "state.json");
    const registry = createTelegramBusFollowerRegistry();
    const follower = { instanceId: "old", profileKey: "manual:owner", pid: 42,
      target: { chatId: 7, threadId: 11 }, connectedAtMs: 0, registrationGeneration: "old:1" };
    registry.register(follower);
    let epoch = 1;
    let profile = "default";
    let alive = false;
    let armed = false;
    let loads = 0;
    let stopped: Promise<void> | undefined;
    const admission = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"),
      profileKey: "default", owner: { processId: process.pid, processBirthId: `${process.pid}:detachment` },
      getProcessLiveness: () => "alive" });
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000,
      commitPersist(commit) {
        if (armed) {
          if (race === "replacement") registry.register({ ...follower, instanceId: "new", registrationGeneration: "new:1" });
          if (race === "epoch") epoch++;
          if (race === "profile") profile = "other";
          if (race === "revived") alive = true;
          if (race === "stopped") stopped = runtime.stopPolling();
        }
        commit();
        return true;
      },
    });
    const load = store.load;
    store.load = async () => { if (armed) loads++; await load(); };
    store.upsert({ profileKey: follower.profileKey, instanceId: follower.instanceId,
      target: follower.target, status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/old")!,
      target: follower.target, slot: "A", updatedAtMs: 1 });
    const events: string[] = [];
    let apiCalls = 0;
    const runtime = createTelegramBusLeaderRuntimeAssembly({
      runtime: { socketPath: join(dir, "bus.sock"), followerRegistry: registry,
        protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY, startPolling() {}, stopPolling() {},
        getNowMs: () => 1000, followerPruneIntervalMs: 5, followerStaleAfterMs: 100,
        isFollowerProcessAlive: () => alive, shouldCleanupConfirmedDeadFollower: () => false },
      instanceId: "leader", getAllowedUserId: () => undefined, topicTargetStore: store,
      getWorkspaceAdmission: () => admission,
      getCurrentLeaderEpoch: () => epoch, getTelegramProfile: () => profile,
      async callApi<TResponse>() { apiCalls++; return true as TResponse; },
      callMultipart: async () => true, downloadFile: async () => undefined,
      getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {},
      recordRuntimeEvent(_category, _error, details) { events.push(String(details?.phase)); },
    });
    try {
      await store.persist();
      await runtime.startPolling("ctx");
      armed = true;
      if (race === "fenced") assert.equal(admission.acquireRetirementFence({
        operationId: "other-retirement", retirementIntentId: "intent", bindingKey: "other", slot: "B",
        target: { chatId: 7, threadId: 99 }, leaderEpoch: 1, retirementRequestedAtMs: 1,
      }).kind, "acquired");
      await waitForCondition(() => events.some((event) =>
        event === "follower-confirmed-dead-preserved" || event === "follower-confirmed-dead-preserve"), 1000);
      await stopped;
      assert.equal(store.list()[0]?.instanceId, "old", race);
      assert.equal(store.getWorkspaceBinding("/old")?.inactiveSinceMs, undefined, race);
      const disk = createTelegramTopicTargetStore({ path });
      await disk.load();
      assert.equal(disk.list()[0]?.instanceId, "old", race);
      assert.equal(disk.getWorkspaceBinding("/old")?.inactiveSinceMs, undefined, race);
      assert.equal(apiCalls, 0, race);
      if (race === "fenced") assert.equal(loads, 0, "admission rejects before state access");
    } finally {
      armed = false;
      await runtime.stopPolling();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

for (const action of ["provision", "disconnect", "dead", "preserve"] as const) {
  test(`Leader ${action} keeps original authority through delayed State admission`, async () => {
    for (const loss of ["none", "acquire", "release"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "pt-leader-wait-"));
      const socketPath = join(dir, "bus.sock"), registry = createTelegramBusFollowerRegistry();
      const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 1000 });
      const follower = { instanceId: "peer", profileKey: "manual:peer", registrationGeneration: "peer:1",
        connectedAtMs: 1, pid: 4242, target: { chatId: 7, threadId: 41 }, slot: "A", protocol: TEST_BUS_PROTOCOL_IDENTITY };
      let generation = 1, alive = false, polls = 0, armed = action === "provision", settled = false;
      const effects: string[] = [];
      const delayed = delayedWorkspaceAdmission(dir, phase => {
        if (phase !== loss) return;
        if (action === "provision") generation++;
        else if (action === "disconnect") registry.register({ ...follower, target: { chatId: 7, threadId: 99 } });
        else alive = true;
      }, "default", "123:test", () => armed);
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry, protocolIdentity: TEST_BUS_PROTOCOL_IDENTITY,
          startPolling() { polls++; }, stopPolling() {}, getNowMs: () => 1000,
          followerPruneIntervalMs: action === "disconnect" ? 60_000 : 5, followerStaleAfterMs: 100,
          isFollowerProcessAlive: () => alive, shouldCleanupConfirmedDeadFollower: () => action !== "preserve",
          afterFollowerPrune() { if (armed && !registry.get("peer")) settled = true; } },
        instanceId: "leader", getAllowedUserId: () => action === "provision" ? 7 : undefined,
        getCwd: () => "/leader", getSessionId: () => "leader-session", getSessionGeneration: () => generation,
        getCurrentLeaderEpoch: () => 1, topicTargetStore: store, getWorkspaceAdmission: () => delayed.admission,
        async callApi<T>(method: string, body: Record<string, unknown>) {
          if (method === "deleteForumTopic") effects.push(`delete:${body.message_thread_id}`);
          if (method === "createForumTopic") { effects.push("create"); return { message_thread_id: 42 } as T; }
          return true as T;
        },
        callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}),
        setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      try {
        if (action !== "provision") {
          store.upsert({ ...follower, status: "active", createdAtMs: 1, updatedAtMs: 1 });
          store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/peer")!, target: follower.target, slot: "A", updatedAtMs: 1 });
          await store.persist();
        }
        const start = runtime.startPolling("ctx");
        if (action === "provision" && loss !== "none") await assert.rejects(start, /authority|ownership/);
        else await start;
        if (action !== "provision") { registry.register(follower); armed = true; }
        if (action === "disconnect") {
          const response = await sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.disconnect",
            instanceId: "peer", registrationGeneration: "peer:1", requestId: "disconnect", sentAtMs: 2 } });
          assert.ok(response?.kind === "bus.ack");
          assert.equal(response.ok, loss === "none");
          assert.equal(registry.get("peer")?.target?.threadId, loss === "none" ? undefined : 99);
        } else if (action !== "provision") {
          await waitForCondition(() => settled);
          if (action === "preserve") assert.equal(!!store.getActiveByInstanceId("peer"), loss === "acquire");
        } else assert.equal(polls, loss === "none" ? 1 : 0);
        assert.deepEqual(effects, loss === "acquire" || action === "preserve" ? [] : [action === "provision" ? "create" : "delete:41"]);
        assert.equal(delayed.attempts(), loss === "acquire" ? 2 : 4);
        assert.deepEqual(delayed.admission.read().leases, []);
      } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
}

test("Bus leader cleans up a stale follower only after its process is confirmed dead and cleanup is enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-dead-cleanup-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "dead",
    connectedAtMs: 0,
    pid: 4242,
    registrationGeneration: "generation-dead",
    target: { chatId: 7, threadId: 11 },
  });
  const cleaned: string[] = [];
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => 1000,
    followerPruneIntervalMs: 5,
    followerStaleAfterMs: 100,
    isFollowerProcessAlive: (pid) => pid !== 4242,
    shouldCleanupConfirmedDeadFollower: async () => true,
    onFollowerConfirmedDead: async (follower) => {
      cleaned.push(
        `${follower.instanceId}:${follower.registrationGeneration}:${follower.target?.chatId}:${follower.target?.threadId}`,
      );
    },
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await waitForCondition(() => cleaned.length === 1);
    assert.deepEqual(cleaned, ["dead:generation-dead:7:11"]);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader serializes confirmed-dead cleanup before replacement registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-dead-race-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "old",
    profileKey: "manual:owner-a",
    connectedAtMs: 0,
    pid: 4242,
    registrationGeneration: "generation-old",
    target: { chatId: 7, threadId: 11 },
    slot: "A",
  });
  let markCleanupStarted: (() => void) | undefined;
  let releaseCleanup: (() => void) | undefined;
  const cleanupStarted = new Promise<void>((resolve) => {
    markCleanupStarted = resolve;
  });
  let provisionStarted = false;
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => 1000,
    followerPruneIntervalMs: 5,
    followerStaleAfterMs: 100,
    isFollowerProcessAlive: () => false,
    shouldCleanupConfirmedDeadFollower: () => true,
    onFollowerConfirmedDead: async () => {
      markCleanupStarted?.();
      await new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
    },
    provisionFollowerTarget: async (registration) => {
      provisionStarted = true;
      return registration.target;
    },
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await cleanupStarted;
    const replacement = sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.register",
        requestId: "generation-new",
        registration: {
          instanceId: "replacement",
          profileKey: "manual:owner-a",
          connectedAtMs: 1000,
          registrationGeneration: "generation-new",
          protocol: TEST_BUS_PROTOCOL_IDENTITY,
          target: { chatId: 7, threadId: 12 },
          slot: "B",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(provisionStarted, false);
    releaseCleanup?.();
    const ack = await replacement;
    assert.ok(ack?.kind === "bus.ack" && ack.ok && ack.requestId === "generation-new", JSON.stringify(ack));
    assert.equal(provisionStarted, true);
    assert.equal(
      registry.get("replacement")?.registrationGeneration,
      "generation-new",
    );
  } finally {
    releaseCleanup?.();
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader preserves stale follower threads without both confirmed death and enabled cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-dead-preserve-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  registry.register({ instanceId: "alive", connectedAtMs: 0, pid: 1 });
  registry.register({ instanceId: "dead-disabled", connectedAtMs: 0, pid: 2,
    registrationGeneration: "dead-disabled:1", target: { chatId: 7, threadId: 11 } });
  registry.register({ instanceId: "unknown", connectedAtMs: 0 });
  registry.register({ instanceId: "invalid-pid", connectedAtMs: 0, pid: 0 });
  registry.register({ instanceId: "liveness-error", connectedAtMs: 0, pid: 3 });
  const cleaned: string[] = [];
  const detached: string[] = [];
  const runtimeEvents: string[] = [];
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => 1000,
    followerPruneIntervalMs: 5,
    followerStaleAfterMs: 100,
    getCurrentLeaderEpoch: () => 1,
    isFollowerProcessAlive: (pid) => {
      if (pid === 3) throw new Error("liveness unknown");
      return pid === 1;
    },
    shouldCleanupConfirmedDeadFollower: () => false,
    onFollowerConfirmedDead: (follower) => {
      cleaned.push(follower.instanceId);
    },
    onFollowerConfirmedDeadPreserved(follower, isCurrent) {
      assert.equal(isCurrent(), true);
      detached.push(follower.instanceId);
      return true;
    },
    startPolling: () => undefined,
    stopPolling: () => undefined,
    recordRuntimeEvent: (_category, _error, details) => {
      runtimeEvents.push(`${details?.phase}:${details?.instanceId}`);
    },
  });
  try {
    await runtime.startPolling("ctx");
    await waitForCondition(() => registry.list().length === 0);
    assert.deepEqual(cleaned, []);
    assert.deepEqual(detached, ["dead-disabled"]);
    assert.equal(runtimeEvents.includes("follower-pruned:alive"), true);
    assert.equal(
      runtimeEvents.includes("follower-confirmed-dead-preserved:dead-disabled"),
      true,
    );
    assert.equal(runtimeEvents.includes("follower-pruned:unknown"), true);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime stops stale follower pruning and clears registry on stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-prune-stop-"));
  const socketPath = join(dir, "bus.sock");
  const registry = createTelegramBusFollowerRegistry();
  let nowMs = 1000;
  registry.register({ instanceId: "stale", connectedAtMs: 0 });
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: registry,
    getNowMs: () => nowMs,
    followerPruneIntervalMs: 50,
    followerStaleAfterMs: 100,
    startPolling: () => undefined,
    stopPolling: () => undefined,
  });
  try {
    await runtime.startPolling("ctx");
    await runtime.stopPolling();
    nowMs = 2000;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.deepEqual(registry.list(), []);
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus leader runtime stops the local server if polling startup fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-leader-fail-"));
  const socketPath = join(dir, "bus.sock");
  const runtime = createTelegramBusLeaderRuntime({
    socketPath,
    followerRegistry: createTelegramBusFollowerRegistry(),
    startPolling: () => {
      throw new Error("poll failed");
    },
    stopPolling: () => undefined,
  });
  try {
    await assert.rejects(runtime.startPolling("ctx"), /poll failed/);
    await assert.rejects(
      sendTelegramBusLocalEnvelope({
        socketPath,
        envelope: {
          kind: "follower.heartbeat",
          requestId: "inst-a:1",
          instanceId: "inst-a",
          sentAtMs: 1000,
        },
        timeoutMs: 50,
      }),
    );
  } finally {
    await runtime.stopPolling();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const phase of ["publish", "cancel", "settle"] as const) {
  test(`Follower replacement ${phase} preserves committed State across delayed acknowledgement`, async () => {
    for (const loss of ["none", "acquire", "release"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "pt-replace-wait-"));
      const path = join(dir, "state.json"), socketPath = join(dir, "bus.sock");
      const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
      const registry = createTelegramBusFollowerRegistry(), target = { chatId: 7, threadId: 42 };
      const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test", capabilities: [TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT] });
      const follower = { instanceId: "peer", cwd: "/peer/./", sessionId: "old", registrationGeneration: "peer:1", target, slot: "B", threadName: "Beacon", protocol, connectedAtMs: 1 };
      const intent = { continuity: "workspace-thread" as const, cwd: normalizeTelegramWorkspacePath("/peer")!, profileName: "default", sourceSessionId: "old", sourceUpdateId: 1,
        target, messageId: 2, slot: "B", threadName: "Beacon", createdAtMs: 1000, expiresAtMs: 31000, sourceInstanceId: "peer" };
      let armed = false;
      const delayed = delayedWorkspaceAdmission(dir, boundary => {
        if (boundary === loss) registry.register({ ...follower, target: { ...target, threadId: 99 } });
      }, "default", "123:test", () => armed);
      const runtime = createTelegramBusLeaderRuntimeAssembly({
        runtime: { socketPath, followerRegistry: registry, protocolIdentity: protocol, getNowMs: () => 1000, startPolling() {}, stopPolling() {} },
        getAllowedUserId: () => undefined, instanceId: "leader", getCurrentLeaderEpoch: () => 1, topicTargetStore: store,
        getWorkspaceAdmission: () => delayed.admission, callApi: async () => assert.fail("unexpected API"),
        callMultipart: async () => true, downloadFile: async () => undefined, getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
      });
      try {
        store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/peer", 0, "old")!, target, slot: "B", threadName: "Beacon", updatedAtMs: 1 });
        await store.persist(); await runtime.startPolling("ctx");
        if (phase !== "publish") assert.ok(await store.commitSessionReplacementIntent(intent, () => true));
        if (phase === "settle") {
          assert.ok(store.claimWorkspaceIdentity("/peer", "next", "peer", { sessionId: "new", existingBindingOnly: true }));
          await store.persist();
        }
        const live = registry.register(phase === "settle" ? { ...follower, sessionId: "new" } : follower);
        armed = true;
        const ack = await sendTelegramBusLocalEnvelope({ socketPath, envelope: {
          kind: phase === "publish" ? "follower.publishSessionReplacement"
            : phase === "cancel" ? "follower.cancelSessionReplacement" : "follower.settleSessionReplacement",
          requestId: phase, instanceId: live.instanceId, registrationGeneration: "peer:1", intent, sentAtMs: 1000,
        } });
        assert.ok(ack?.kind === "bus.ack"); assert.equal(ack.ok, loss === "none", JSON.stringify(ack));
        assert.equal(delayed.attempts(), loss === "acquire" ? 2 : 4);
        assert.deepEqual(delayed.admission.read().leases, []);
        const cold = createTelegramTopicTargetStore({ path }); await cold.load();
        assert.deepEqual(cold.getSessionReplacementIntent(), (phase === "publish") !== (loss === "acquire") ? intent : undefined);
      } finally { await runtime.stopPolling(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
}

test("Leader publishes and claims follower session replacement only for exact live authority", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-follower-session-replacement-"));
  const path = join(dir, "state.json");
  const target = { chatId: 7, threadId: 42 };
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test",
    capabilities: [TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT] });
  const legacyProtocol = createTelegramBusProtocolIdentity({ runtimeBuild: "test" });
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity("/follower", 0, "session-old")!,
      target, slot: "B", threadName: "Beacon", updatedAtMs: 1,
    });
    await store.persist();
    const registry = createTelegramBusFollowerRegistry();
    const source = { instanceId: "follower", cwd: "/follower", sessionId: "session-old",
      target, slot: "B", threadName: "Beacon", registrationGeneration: "follower:1",
      protocol, connectedAtMs: 1 };
    registry.register(source);
    let epoch: number | undefined = 1;
    const authority = createTelegramBusFollowerSessionReplacementAuthority({
      store, getNowMs: () => 1000,
    });
    const handler = createTelegramBusLeaderEnvelopeHandler({
      followerRegistry: registry,
      protocolIdentity: protocol,
      getNowMs: () => 1000,
      getCurrentLeaderEpoch: () => epoch,
      publishFollowerSessionReplacement: authority.publish,
      cancelFollowerSessionReplacement: authority.cancel,
      settleFollowerSessionReplacement: authority.settle,
    });
    const intent = { continuity: "workspace-thread" as const, cwd: normalizeTelegramWorkspacePath("/follower")!,
      profileName: "default", sourceSessionId: "session-old", sourceUpdateId: 41,
      target, messageId: 99, slot: "B", threadName: "Beacon", createdAtMs: 1000,
      expiresAtMs: 31_000, sourceInstanceId: "follower" };
    let sequence = 0;
    const send = async (
      kind: "follower.publishSessionReplacement" | "follower.cancelSessionReplacement" | "follower.settleSessionReplacement",
      request: typeof intent | Omit<typeof intent, "sourceInstanceId">,
      registrationGeneration = "follower:1",
      instanceId = "follower",
    ) => {
      const response = await handler({ kind, requestId: `request:${sequence++}`,
        instanceId, registrationGeneration, intent: request, sentAtMs: 1000 });
      assert.equal(response.kind, "bus.ack");
      return response as Extract<typeof response, { kind: "bus.ack" }>;
    };
    const persisted = async () => {
      const reopened = createTelegramTopicTargetStore({ path });
      await reopened.load();
      return reopened.getSessionReplacementIntent();
    };
    const { sourceInstanceId: _omitted, ...unfenced } = intent;
    for (const [request, generation, instanceId] of [
      [intent, "follower:0", "follower"],
      [intent, "ghost:1", "ghost"],
      [unfenced, "follower:1", "follower"],
      [{ ...intent, sourceInstanceId: "other" }, "follower:1", "follower"],
      [{ ...intent, sourceSessionId: "session-other" }, "follower:1", "follower"],
      [{ ...intent, target: { chatId: 7, threadId: 43 } }, "follower:1", "follower"],
      [{ ...intent, cwd: normalizeTelegramWorkspacePath("/other")! }, "follower:1", "follower"],
      [{ ...intent, profileName: "work" }, "follower:1", "follower"],
      [{ ...intent, threadName: "Other" }, "follower:1", "follower"],
      [{ ...intent, createdAtMs: 0, expiresAtMs: 1000 }, "follower:1", "follower"],
      [{ ...intent, expiresAtMs: 31_001 }, "follower:1", "follower"],
    ] as const) {
      const response = await send("follower.publishSessionReplacement",
        request, generation, instanceId);
      assert.equal(response.ok, false, JSON.stringify(request));
    }
    epoch = undefined;
    assert.equal((await send("follower.publishSessionReplacement", intent)).ok, false);
    epoch = 1;
    registry.register({ ...source, protocol: legacyProtocol });
    assert.match((await send("follower.publishSessionReplacement", intent)).message ?? "",
      /compatible leader authority/);
    registry.register(source);
    assert.equal(await persisted(), undefined);

    const published = await send("follower.publishSessionReplacement", intent);
    assert.equal(published.ok, true, published.message);
    assert.deepEqual(published.result, { committed: true });
    assert.deepEqual(await persisted(), intent);
    assert.equal((await send("follower.publishSessionReplacement",
      { ...intent, messageId: 100 })).ok, false);
    assert.equal((await send("follower.settleSessionReplacement", intent)).ok, false);
    assert.equal((await send("follower.cancelSessionReplacement", intent, "follower:0")).ok, false);
    assert.equal((await send("follower.cancelSessionReplacement", { ...intent, sourceUpdateId: 42 })).ok, false);
    assert.deepEqual(await persisted(), intent);
    assert.equal((await send("follower.cancelSessionReplacement", intent)).ok, true);
    assert.equal(await persisted(), undefined);
    assert.equal((await send("follower.cancelSessionReplacement", intent)).ok, false);
    assert.equal((await send("follower.publishSessionReplacement", intent)).ok, true);

    registry.register({ ...source, instanceId: "follower-next",
      previousInstanceId: "follower", sessionId: "session-new",
      registrationGeneration: "follower-next:1", connectedAtMs: 2 });
    assert.match((await send("follower.settleSessionReplacement", intent,
      "follower-next:1", "follower-next")).message ?? "", /successor binding is unavailable/);
    await assert.rejects(authority.settle({ ...source, instanceId: "intruder",
      previousInstanceId: "someone", sessionId: "session-new",
      registrationGeneration: "intruder:1", lastHeartbeatMs: 2 }, intent, () => true),
    /successor does not match/);
    assert.equal(store.claimWorkspaceIdentity("/follower", "follower-next", "follower",
      { sessionId: "session-new", existingBindingOnly: true })?.slot, "B");
    await store.persist();
    assert.equal((await send("follower.settleSessionReplacement", intent,
      "follower-next:0", "follower-next")).ok, false);
    assert.deepEqual(await persisted(), intent);
    const settled = await send("follower.settleSessionReplacement", intent,
      "follower-next:1", "follower-next");
    assert.equal(settled.ok, true, settled.message);
    assert.equal(await persisted(), undefined);
    assert.equal((await send("follower.settleSessionReplacement", intent,
      "follower-next:1", "follower-next")).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("Elected host channel operation covers text, media, edits, delete and getChat through the broker", async () => {
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "channel", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING] });
  const registry = createTelegramBusFollowerRegistry();
  const { registrationIncarnation } = registry.register({ instanceId: "host", registrationGeneration: "g1", profileKey: "binding",
    sessionId: "session", sessionGeneration: 2, pid: 123, processBirthId: "birth", target: { chatId: 7, threadId: 42 },
    protocol, connectedAtMs: 1 });
  const calls: string[] = [];
  const observe = (channel: number | string) => typeof channel === "number"
    ? { id: channel, type: "channel", title: "Channel" }
    : { id: -100123, type: "channel", username: channel.slice(1), title: "Public Channel" };
  const authoring = {
    hostClient: { instanceId: "host", pid: 123, processBirthId: "birth", sessionId: "session",
      sessionGeneration: 2, bindingKey: "binding" },
    async authorizeAndObserveChannel({ channel, expectedChannelId }: { channel: number | string; expectedChannelId?: number }) {
      calls.push(`observe:${channel}:${expectedChannelId ?? ""}`);
      return observe(channel);
    },
    async authorizeChannelMutation(input: { kind: string; operationId: string; mutationId: string; channelId: number; messageId: number; text?: string; caption?: string }) {
      calls.push(`mutate:${input.kind}:${input.channelId}:${input.messageId}:${input.operationId}:${input.mutationId}`);
      return { channelId: input.channelId, messageId: input.messageId,
        ...(input.kind === "editText" ? { text: input.text } : {}),
        ...(input.kind === "editCaption" ? { caption: input.caption } : {}) };
    },
    async sendText(input: { channel: number; markdown: string }) {
      calls.push(`sendText:${input.channel}:${input.markdown}`);
      return { message_id: 91, chat: { id: -100123, type: "channel" } };
    },
    async sendMedia(input: { channel: number; mediaKind: string; fileName: string }) {
      calls.push(`sendMedia:${input.channel}:${input.mediaKind}:${input.fileName}`);
      return { message_id: 92, chat: { id: -100123, type: "channel" } };
    },
    async editText(input: { channelId: number; messageId: number }) {
      calls.push(`editText:${input.channelId}:${input.messageId}`); return true;
    },
    async editCaption(input: { channelId: number; messageId: number }) {
      calls.push(`editCaption:${input.channelId}:${input.messageId}`); return true;
    },
    async deleteMessage(input: { channelId: number; messageId: number }) {
      calls.push(`delete:${input.channelId}:${input.messageId}`); return true;
    },
  };
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: protocol,
    authSecret: "secret", leaderInstanceId: "host", channelAuthoring: authoring,
    captureApiTransport: () => () => true, getAllowedUserId: () => 7, getTelegramProfile: () => "default",
    getCurrentLeaderEpoch: () => 1 });
  const envelope = (requestId: string, operation: Record<string, unknown>) => handle({
    kind: "follower.channelOperation", requestId, auth: "secret", instanceId: "host",
    registrationGeneration: "g1", registrationIncarnation, operation, sentAtMs: 1,
  } as unknown as TelegramBusEnvelope);
  const seen = await envelope("get", { kind: "getChat", channel: "@public_channel" });
  assert.deepEqual(seen, { kind: "bus.ack", requestId: "get", ok: true,
    result: { id: -100123, type: "channel", username: "public_channel", title: "Public Channel" } });
  const text = await envelope("text", { kind: "sendText", channel: "@public_channel", channelId: -100123, markdown: "Post" });
  assert.deepEqual(text, { kind: "bus.ack", requestId: "text", ok: true,
    result: { message_id: 91, chat: { id: -100123, type: "channel" } } });
  const media = await envelope("media", { kind: "sendMedia", channel: "@public_channel", channelId: -100123, mediaKind: "photo",
    fileName: "cover.jpg", mediaPath: "/tmp/cover.jpg", caption: "Cover" });
  assert.equal(media.kind === "bus.ack" && media.ok, true);
  const editText = await envelope("edit-text", { kind: "editText", operationId: "post", mutationId: "edit-text", channelId: -100123,
    messageId: 91, text: "<b>Post</b>" });
  assert.equal(editText.kind === "bus.ack" && editText.ok, true);
  const editCaption = await envelope("edit-caption", { kind: "editCaption", operationId: "post", mutationId: "edit-caption", channelId: -100123,
    messageId: 92, caption: "Cover" });
  assert.equal(editCaption.kind === "bus.ack" && editCaption.ok, true);
  const deleted = await envelope("delete", { kind: "delete", operationId: "post", mutationId: "delete", channelId: -100123,
    messageId: 91 });
  assert.equal(deleted.kind === "bus.ack" && deleted.ok, true);
  assert.deepEqual(calls, ["observe:@public_channel:", "observe:@public_channel:-100123", "sendText:-100123:Post",
    "observe:@public_channel:-100123", "sendMedia:-100123:photo:cover.jpg",
    "mutate:editText:-100123:91:post:edit-text", "editText:-100123:91",
    "mutate:editCaption:-100123:92:post:edit-caption", "editCaption:-100123:92",
    "mutate:delete:-100123:91:post:delete", "delete:-100123:91"]);
});

for (const fault of ["wrong-host", "stale-generation", "wrong-incarnation", "missing-capability", "wrong-auth",
  "transport-lost", "wrong-binding", "mismatched-observed", "mutation-target-mismatch", "lost-after-effect"] as const)
test(`Elected host channel broker refuses or retains uncertainty (${fault})`, async () => {
  const capable = createTelegramBusProtocolIdentity({ runtimeBuild: "channel", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING] });
  const registered = fault === "missing-capability"
    ? createTelegramBusProtocolIdentity({ runtimeBuild: "channel", capabilities: [...API_FLOOR] }) : capable;
  const registry = createTelegramBusFollowerRegistry();
  const { registrationIncarnation } = registry.register({ instanceId: "host", registrationGeneration: "g1", profileKey: "binding",
    sessionId: "session", sessionGeneration: 2, pid: 123, processBirthId: "birth", target: { chatId: 7, threadId: 42 },
    protocol: registered, connectedAtMs: 1 });
  const otherIncarnation = fault === "wrong-host" ? registry.register({ instanceId: "other", registrationGeneration: "g2", profileKey: "other-binding",
    sessionId: "other-session", sessionGeneration: 3, pid: 124, processBirthId: "other-birth", target: { chatId: 8, threadId: 43 },
    protocol: capable, connectedAtMs: 1 }).registrationIncarnation : undefined;
  let transport = true, effects = 0;
  const authoring = {
    hostClient: { instanceId: "host", pid: 123, processBirthId: "birth", sessionId: "session",
      sessionGeneration: 2, bindingKey: fault === "wrong-binding" ? "other-binding" : "binding" },
    async authorizeAndObserveChannel({ channel }: { channel: number | string }) {
      effects += 1;
      assert.equal(channel, -100123);
      return fault === "mismatched-observed"
        ? { id: -100999, type: "channel" } : { id: -100123, type: "channel" };
    },
    async authorizeChannelMutation(input: { kind: string; channelId: number; messageId: number; text?: string; caption?: string }) {
      effects += 1;
      return { channelId: fault === "mutation-target-mismatch" ? -100999 : input.channelId, messageId: input.messageId,
        ...(input.kind === "editText" ? { text: input.text } : {}),
        ...(input.kind === "editCaption" ? { caption: input.caption } : {}) };
    },
    async sendText() {
      effects += 1;
      if (fault === "lost-after-effect") transport = false;
      return { message_id: 91, chat: { id: -100123, type: "channel" } };
    },
    async sendMedia() { effects += 1; return true; },
    async editText() { effects += 1; return true; },
    async editCaption() { effects += 1; return true; },
    async deleteMessage() { effects += 1; return true; },
  };
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: capable,
    authSecret: "secret", leaderInstanceId: "host", channelAuthoring: authoring,
    captureApiTransport: fault === "transport-lost" ? undefined : () => () => transport,
    getAllowedUserId: () => 7, getTelegramProfile: () => "default", getCurrentLeaderEpoch: () => 1 });
  const operation = fault === "mutation-target-mismatch"
    ? { kind: "editText", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 91, text: "x" }
    : fault === "lost-after-effect" ? { kind: "sendText", channel: -100123, channelId: -100123, markdown: "Post" }
    : { kind: "getChat", channel: -100123 };
  const response = await handle({
    kind: "follower.channelOperation", requestId: "channel", auth: fault === "wrong-auth" ? "wrong" : "secret",
    instanceId: fault === "wrong-host" ? "other" : "host",
    registrationGeneration: fault === "wrong-host" ? "g2" : fault === "stale-generation" ? "g0" : "g1",
    registrationIncarnation: fault === "wrong-host" ? otherIncarnation
      : fault === "wrong-incarnation" ? "b".repeat(48) : registrationIncarnation,
    operation, sentAtMs: 1,
  } as unknown as TelegramBusEnvelope);
  assert.equal(response.kind, "bus.ack");
  if (response.kind !== "bus.ack") assert.fail("missing ACK");
  assert.equal(response.ok, false);
  if (fault === "lost-after-effect") {
    assert.equal(response.error?.code, "commit-unknown");
    assert.equal(effects, 2);
  } else {
    const observationOnly = fault === "mismatched-observed" || fault === "mutation-target-mismatch";
    assert.equal(effects, observationOnly ? 1 : 0, `${fault} refuses before an unapproved effect`);
  }
});

test("Elected host channel broker pins the observed numeric id across @username reassignment", async () => {
  const capable = createTelegramBusProtocolIdentity({ runtimeBuild: "channel", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING] });
  const registry = createTelegramBusFollowerRegistry();
  const { registrationIncarnation } = registry.register({ instanceId: "host", registrationGeneration: "g1", profileKey: "binding",
    sessionId: "session", sessionGeneration: 2, pid: 123, processBirthId: "birth", target: { chatId: 7, threadId: 42 },
    protocol: capable, connectedAtMs: 1 });
  let observations = 0, sends = 0;
  const authoring = {
    hostClient: { instanceId: "host", pid: 123, processBirthId: "birth", sessionId: "session",
      sessionGeneration: 2, bindingKey: "binding" },
    async authorizeAndObserveChannel({ expectedChannelId }: { channel: number | string; expectedChannelId?: number }) {
      observations += 1;
      assert.equal(expectedChannelId, -100123);
      return { id: -100999, type: "channel", username: "public_channel" };
    },
    async authorizeChannelMutation(input: { kind: string; channelId: number; messageId: number; text?: string; caption?: string }) {
      return { channelId: input.channelId, messageId: input.messageId,
        ...(input.kind === "editText" ? { text: input.text } : {}),
        ...(input.kind === "editCaption" ? { caption: input.caption } : {}) };
    },
    async sendText() { sends += 1; return { message_id: 91, chat: { id: -100999, type: "channel" } }; },
    async sendMedia() { sends += 1; return true; },
    async editText() { sends += 1; return true; },
    async editCaption() { sends += 1; return true; },
    async deleteMessage() { sends += 1; return true; },
  };
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: capable,
    authSecret: "secret", leaderInstanceId: "host", channelAuthoring: authoring,
    captureApiTransport: () => () => true, getAllowedUserId: () => 7, getTelegramProfile: () => "default",
    getCurrentLeaderEpoch: () => 1 });
  for (const operation of [
    { kind: "sendText", channel: "@public_channel", channelId: -100123, markdown: "Post" },
    { kind: "sendMedia", channel: "@public_channel", channelId: -100123, mediaKind: "photo",
      fileName: "cover.jpg", mediaPath: "/tmp/cover.jpg", caption: "Cover" },
  ]) {
    const response = await handle({
      kind: "follower.channelOperation", requestId: "channel", auth: "secret", instanceId: "host",
      registrationGeneration: "g1", registrationIncarnation, operation, sentAtMs: 1,
    } as unknown as TelegramBusEnvelope);
    assert.equal(response.kind === "bus.ack" && response.ok, false);
  }
  assert.equal(observations, 2);
  assert.equal(sends, 0, "changed observed id must abort before native send");
  const edited = await handle({
    kind: "follower.channelOperation", requestId: "channel", auth: "secret", instanceId: "host",
    registrationGeneration: "g1", registrationIncarnation,
    operation: { kind: "editText", operationId: "post", mutationId: "edit-1", channelId: -100123, messageId: 91, text: "x" },
    sentAtMs: 1,
  } as unknown as TelegramBusEnvelope);
  assert.equal(edited.kind === "bus.ack" && edited.ok, true);
  assert.equal(observations, 2, "mutations must not re-resolve the channel username");
  assert.equal(sends, 1);
});

test("Elected host channel broker refuses unconfirmed mutation before native effects", async () => {
  const capable = createTelegramBusProtocolIdentity({ runtimeBuild: "channel", capabilities: [...API_FLOOR, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING] });
  const registry = createTelegramBusFollowerRegistry();
  const { registrationIncarnation } = registry.register({ instanceId: "host", registrationGeneration: "g1", profileKey: "binding",
    sessionId: "session", sessionGeneration: 2, pid: 123, processBirthId: "birth", target: { chatId: 7, threadId: 42 },
    protocol: capable, connectedAtMs: 1 });
  let observations = 0, mutations = 0, effects = 0;
  const authoring = {
    hostClient: { instanceId: "host", pid: 123, processBirthId: "birth", sessionId: "session",
      sessionGeneration: 2, bindingKey: "binding" },
    async authorizeAndObserveChannel() { observations += 1; return { id: -100123, type: "channel" }; },
    async authorizeChannelMutation() { mutations += 1; throw new Error("stale journal mutation"); },
    async sendText() { effects += 1; return true; },
    async sendMedia() { effects += 1; return true; },
    async editText() { effects += 1; return true; },
    async editCaption() { effects += 1; return true; },
    async deleteMessage() { effects += 1; return true; },
  };
  const handle = createRawTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: capable,
    authSecret: "secret", leaderInstanceId: "host", channelAuthoring: authoring,
    captureApiTransport: () => () => true, getAllowedUserId: () => 7, getTelegramProfile: () => "default",
    getCurrentLeaderEpoch: () => 1 });
  const response = await handle({
    kind: "follower.channelOperation", requestId: "channel", auth: "secret", instanceId: "host",
    registrationGeneration: "g1", registrationIncarnation,
    operation: { kind: "delete", operationId: "post", mutationId: "stale", channelId: -100123, messageId: 91 },
    sentAtMs: 1,
  } as unknown as TelegramBusEnvelope);
  assert.equal(response.kind === "bus.ack" && response.ok, false);
  assert.equal(observations, 0);
  assert.equal(mutations, 1);
  assert.equal(effects, 0);
});
