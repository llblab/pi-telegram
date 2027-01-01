/**
 * Regression tests for Telegram multi-instance bus helpers
 * Covers the serializable leader/follower IPC contract and live follower registry behavior
 * Zones: telegram, test infrastructure
 */

import { normalizeTelegramWorkspacePath } from "../lib/workspace-identity.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  lstatSync,
  symlinkSync,
  readlinkSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  classifyTelegramBusTransportError,
  getTelegramBusFollowerEndpoint,
  getTelegramBusLeaderEndpoint,
  getTelegramBusTransportKind,
  getTelegramBusTransportRetryPolicy,
  probeTelegramBusEndpoint,
} from "../lib/bus-transport.ts";
for (const artifact of ["source", "compiled"] as const) for (const mode of ["empty", "supported", "legacy", "local-legacy", "no-generation", "heartbeat", "replacement", "add-remove", "remove", "clear", "prune", "provider", "local-loss", "remove-absent"] as const)
test(`Native orphan reader capture owns the whole original membership (${artifact}/${mode})`, async () => {
  const createRegistry = (artifact === "source" ? createTelegramBusFollowerRegistry : (await import("../dist/lib/bus.js")).createTelegramBusFollowerRegistry) as typeof createTelegramBusFollowerRegistry;
  const registry = createRegistry(), capability = TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER;
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [capability] });
  const local = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: mode === "local-legacy" ? [] : [capability] });
  const row = { instanceId: "reader", profileKey: "manual:reader", registrationGeneration: "g1", connectedAtMs: 1, protocol };
  if (mode !== "empty") registry.register({ ...row, ...(mode === "no-generation" ? { registrationGeneration: undefined } : {}),
    ...(mode === "legacy" ? { protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [] }) } : {}) });
  assert.equal(typeof registry.captureOrphanIntentReaderCompatibility, "function");
  const current = registry.captureOrphanIntentReaderCompatibility!(local);
  if (["legacy", "local-legacy", "no-generation"].includes(mode)) { assert.equal(current, undefined); return; }
  assert.ok(current); assert.equal(current(), true);
  if (mode === "heartbeat") registry.heartbeat("reader", 2000);
  if (mode === "remove-absent") registry.remove("absent");
  if (mode === "replacement") registry.register(row);
  if (mode === "add-remove") { registry.register({ ...row, instanceId: "transient", profileKey: "manual:transient" }); registry.remove("transient"); }
  if (mode === "remove") registry.remove("reader");
  if (mode === "clear") registry.clear();
  if (mode === "prune") registry.pruneStale(10000, 1);
  if (mode === "provider") { const list = registry.list; registry.list = () => []; assert.equal(current(), false); registry.list = list; }
  if (mode === "local-loss") { local.capabilities = []; assert.equal(current(), false); local.capabilities = [capability]; }
  const live = ["empty", "supported", "heartbeat", "remove-absent"].includes(mode);
  assert.equal(current(), live);
  if (!live) { registry.clear(); registry.register(row); assert.equal(current(), false, "Equal restored roster/provider fields cannot revive a spent capture"); }
});

for (const artifact of ["source", "compiled"] as const) for (const localV2 of [false, true]) for (const remoteV2 of [false, true])
test(`Orphan issued-state reader support is negotiated independently (${artifact}/${localV2}/${remoteV2})`, async () => {
  const createRegistry = (artifact === "source" ? createTelegramBusFollowerRegistry : (await import("../dist/lib/bus.js")).createTelegramBusFollowerRegistry) as typeof createTelegramBusFollowerRegistry;
  const protocol = (v2: boolean) => createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
    ...(v2 ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER] : [])] });
  const registry = createRegistry(), local = protocol(localV2);
  registry.register({ instanceId: "reader", registrationGeneration: "g1", connectedAtMs: 1, protocol: protocol(remoteV2) });
  assert.equal(registry.captureOrphanIntentReaderCompatibility!(local)?.(), true, "V1 still suffices for an unissued intent");
  const cleanup = registry.captureOrphanIntentReaderCompatibility!(local, "cleanup");
  assert.equal(cleanup?.() === true, localV2 && remoteV2, "Equal builds or V1 do not certify the issued codec");
});

test("Binding-eviction marker reader capability is distinct from orphan and live-eviction contracts", () => {
  const capability = TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER;
  assert.equal(capability, "workspace-binding-eviction-reader-v1");
  assert.notEqual(capability, TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER);
  assert.notEqual(capability, TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER);
  assert.notEqual(capability, TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION);
  assert.equal(createTelegramCurrentBusProtocolIdentity().capabilities.includes(capability), false);
  const rich = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [
    TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER, TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER,
    TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION] });
  const reader = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [capability] });
  assert.equal(hasTelegramBusBindingEvictionReaderCompatibility(rich, []), false);
  assert.equal(hasTelegramBusBindingEvictionReaderCompatibility(reader, []), true);
  assert.equal(hasTelegramBusBindingEvictionReaderCompatibility(rich, [{ registrationGeneration: "g1", protocol: reader }]), false);
  assert.equal(hasTelegramBusBindingEvictionReaderCompatibility(reader, [{ registrationGeneration: "g1", protocol: rich }]), false);
  assert.equal(hasTelegramBusBindingEvictionReaderCompatibility(reader, [
    { registrationGeneration: "g1", protocol: reader },
    { registrationGeneration: "g2", protocol: reader },
  ]), true, "All current readers must support the marker codec");
});

for (const mode of ["empty", "supported", "legacy", "local-legacy", "no-generation", "second-legacy",
  "heartbeat", "replacement", "add-remove", "remove", "clear", "prune", "provider", "local-loss", "remove-absent"] as const)
test(`Native binding-eviction reader capture owns all current readers (${mode})`, () => {
  const registry = createTelegramBusFollowerRegistry(), capability = TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER;
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [capability] });
  const legacy = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: [
    TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER, TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION] });
  const local = createTelegramBusProtocolIdentity({ runtimeBuild: "same-build", capabilities: mode === "local-legacy" ? [] : [capability] });
  const row = { instanceId: "reader", profileKey: "manual:reader", registrationGeneration: "g1", connectedAtMs: 1, protocol };
  if (mode !== "empty") registry.register({ ...row, ...(mode === "no-generation" ? { registrationGeneration: undefined } : {}),
    ...(mode === "legacy" ? { protocol: legacy } : {}) });
  if (mode === "second-legacy") registry.register({ ...row, instanceId: "legacy", profileKey: "manual:legacy", protocol: legacy });
  assert.equal(typeof registry.captureWorkspaceBindingEvictionReaderCompatibility, "function");
  const current = registry.captureWorkspaceBindingEvictionReaderCompatibility!(local);
  if (["legacy", "local-legacy", "no-generation", "second-legacy"].includes(mode)) {
    assert.equal(current, undefined, "Equal builds and unrelated capabilities do not certify the marker codec");
    return;
  }
  assert.ok(current); assert.equal(current(), true);
  if (mode === "heartbeat") registry.heartbeat("reader", 2000);
  if (mode === "remove-absent") registry.remove("absent");
  if (mode === "replacement") registry.register(row);
  if (mode === "add-remove") { registry.register({ ...row, instanceId: "transient", profileKey: "manual:transient" }); registry.remove("transient"); }
  if (mode === "remove") registry.remove("reader");
  if (mode === "clear") registry.clear();
  if (mode === "prune") registry.pruneStale(10000, 1);
  if (mode === "provider") { const list = registry.list; registry.list = () => []; assert.equal(current(), false); registry.list = list; }
  if (mode === "local-loss") { local.capabilities = []; assert.equal(current(), false); local.capabilities = [capability]; }
  const live = ["empty", "supported", "heartbeat", "remove-absent"].includes(mode);
  assert.equal(current(), live);
  if (!live) { registry.clear(); registry.register(row); assert.equal(current(), false, "Equal restored roster/provider fields cannot revive a spent capture"); }
});

test("Download failure evidence is restricted to well-formed negative acknowledgements", () => {
  const download = { incarnation: "a".repeat(48), kind: "http", status: 503 };
  const ack = { kind: "bus.ack", requestId: "download:1", ok: false, error: { code: "download-failed", download } };
  const parse = (input: unknown) => parseTelegramBusEnvelope(JSON.stringify(input));
  assert.ok(parse(ack));
  for (const change of [{ ok: true }, { result: "file" }, ...[
    { ...download, status: 200 }, { ...download, incarnation: "" }, { ...download, fileId: "unexpected" },
    { kind: "size", incarnation: download.incarnation, sizeBytes: 10, maxBytes: 20 },
  ].map(value => ({ error: { ...ack.error, download: value } }))]) assert.equal(parse({ ...ack, ...change }), undefined);
});

test("Shared publication refusal is negative-only and cannot classify another API method", () => {
  const parse = (input: unknown) => parseTelegramBusEnvelope(JSON.stringify(input));
  const ack = { kind: "bus.ack", requestId: "edit:1", ok: false, message: "Edit rejected" };
  for (const method of ["editMessageText", "editMessageMedia", "sendMessage"]) {
    const send = method === "sendMessage";
    const error = { code: send ? "group-send-rejected" : "shared-edit-rejected", method };
    assert.deepEqual(parse({ ...ack, error }), { ...ack, error });
    for (const bad of [{ ok: true }, { result: true }, { error: { ...error, method: send ? "editMessageText" : "sendMessage" } },
      { error: { ...error, retry: true } }]) assert.equal(parse({ ...ack, error, ...bad }), undefined);
  }
});

test("Registration HTTP failure classification is finite and negative-ack only", () => {
  const parse = (input: unknown) => parseTelegramBusEnvelope(JSON.stringify(input));
  const rejection = { kind: "bus.ack", requestId: "register:1", ok: false, message: "Provisioning refused" };
  for (const status of [401, 403] as const) {
    const ack = { ...rejection, error: { status } };
    assert.deepEqual(parse(ack), ack);
  }
  for (const error of [
    { status: 500 }, { status: 400 }, { status: "401" }, { status: null },
    { status: 401, extra: true }, { status: 401, code: "commit-unknown" },
  ]) assert.equal(parse({ ...rejection, error }), undefined);
  for (const contradiction of [{ ok: true }, { result: null }])
    assert.equal(parse({ ...rejection, ...contradiction, error: { status: 401 } }), undefined);
  const ordinary = parse(rejection);
  assert.equal(ordinary?.kind, "bus.ack");
  assert.equal(ordinary?.error, undefined);
});

test("The retired Attachment wire field refuses instead of downgrading an API call", () => {
  const envelope = { kind: "follower.callApi", requestId: "publication", instanceId: "follower", registrationGeneration: "g1",
    apiRegistrationIncarnation: "b".repeat(48), method: "call", args: ["sendMessage", {}], sentAtMs: 1 };
  assert.deepEqual(parseTelegramBusEnvelope(JSON.stringify(envelope)), envelope);
  for (const oldField of ["a".repeat(48), null, "", "b".repeat(47), "x".repeat(48), 42])
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, attachmentRegistrationIncarnation: oldField })), undefined);
  assert.equal(createTelegramCurrentBusProtocolIdentity().capabilities.includes("attachment-original-publication-v1"), false);
});

import {
  createCurrentTelegramBusProcessRuntime,
  createTelegramCurrentBusProtocolIdentity,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER,
  TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
  hasTelegramBusBindingEvictionReaderCompatibility,
  parseTelegramBusArtifactDocument,
  createTelegramBusFollowerDeliveryIdentity,
  createTelegramBusForwardOwnershipValidator,
  createTelegramBusFollowerRegistry,
  type TelegramBusEnvelope,
  createTelegramBusProtocolIdentity,
  createTelegramBusLiveRebindController,
  hasTelegramBusLiveConnectionEvictionCapability,
  supportsTelegramBusLiveConnectionEviction,
  createTelegramBusForeignOwnedUpdateForwarder,
  createTelegramFollowerApiCallAuthorizer,
  createTelegramBusLocalServer,
  createTelegramBusRequestId,
  createTelegramBusRequestIdFactory,
  encodeTelegramBusEnvelope,
  getTelegramBusEnvelopeTrafficClass,
  getTelegramBusFollowerSocketPath,
  getTelegramBusProtocolCompatibility,
  getTelegramBusRegistrationCompatibility,
  hasTelegramBusSharedCapabilities,
  TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES,
  TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT,
  TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
  getTelegramBusSocketPath,
  getTelegramFollowerTargetOwnership,
  hasTelegramBusCapability,
  isTelegramBusEnvelopeAuthorized,
  isTelegramFollowerApiCallAllowed,
  isSameTelegramBusFollowerRegistration,
  markTelegramBusCrossTargetDelivery,
  parseTelegramBusEnvelope,
  probeTelegramBusLeader,
  proveTelegramBusLeaderUnresponsive,
  rejectTelegramBusRequest,
  resolveTelegramBusSocketPath,
  stripTelegramBusApiMetadata,
  sendTelegramBusLocalEnvelope,
  waitForTelegramBusListenerClose,
  TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
  TELEGRAM_BUS_CAPABILITY_QUEUE_STEER,
  hasTelegramBusSteerQueueHandoffCapability,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
  TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
  TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
  TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
} from "../lib/bus.ts";
import { getTelegramProcessBirthIdentityLiveness } from "../lib/process-identity.ts";
import {
  getTelegramThreadOwnerFromProfileKey,
  getTelegramThreadOwnerKey,
} from "../lib/threads.ts";

function selectedCommandInputWire(kind: "leader.prepareLiveRebind" | "leader.applyLiveRebind" | "leader.settleLiveRebind", name = "start") {
  return { kind, requestId: "status", auth: "secret", recipientInstanceId: "follower", recipientRegistrationGeneration: "registration",
    recipientSessionId: "session", recipientBindingKey: "journal", operationId: "live", sentAtMs: 1000,
    selectedCommand: { name, target: { chatId: 7, threadId: 42 } },
    ...(kind === "leader.settleLiveRebind" ? { registrationIncarnation: "a".repeat(48) } : {}),
    ...(kind === "leader.prepareLiveRebind" ? { updates: [{ update_id: 100, message: { text: `/${name}` } }] } : { sourceUpdateIds: [100], mode: kind === "leader.applyLiveRebind" ? "apply" : "release",
      preparedSource: { journalBindingKey: "journal", updateId: 100, sourceSha256: "a".repeat(64) } }) };
}

test("Only Live Rebind release can publish the replacement registration incarnation", () => {
  const release = selectedCommandInputWire("leader.settleLiveRebind");
  assert.deepEqual(parseTelegramBusEnvelope(JSON.stringify(release)), release);
  for (const change of [{ registrationIncarnation: undefined }, { registrationIncarnation: "invalid" }, { mode: "discard" },
    { mode: "observe-held", oldTarget: { chatId: 7, threadId: 41 } }, { kind: "leader.applyLiveRebind", mode: "apply" }])
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...release, ...change })), undefined);
});

for (const fault of ["current", "missing-old", "foreign-old", "source", "unknown-mode"] as const) {
  test(`Pre-dispatch work observation is an exact read-only wire branch (${fault})`, () => {
    const wire: Record<string, unknown> = { ...selectedCommandInputWire("leader.settleLiveRebind"),
      mode: fault === "unknown-mode" ? "observe-hold" : "observe-held", oldTarget: { chatId: 7, threadId: 11 } };
    delete wire.registrationIncarnation;
    if (fault === "missing-old") delete wire.oldTarget;
    if (fault === "foreign-old") wire.oldTarget = { chatId: 7, threadId: 0 };
    if (fault === "source") wire.sourceUpdateIds = [101];
    const parsed = parseTelegramBusEnvelope(JSON.stringify(wire));
    assert.equal(!!parsed, fault === "current");
    if (parsed) {
      assert.equal(parsed.kind, "leader.settleLiveRebind");
      assert.equal(Reflect.get(parsed, "mode"), "observe-held");
      assert.equal(Reflect.get(parsed, "updates"), undefined);
    }
  });
}

for (const name of ["start", "abort"] as const) for (const kind of ["leader.prepareLiveRebind", "leader.applyLiveRebind", "leader.settleLiveRebind"] as const) {
  for (const mode of ["current", "legacy", "null", "other", "extra", "callback", "no-target", "target-extra", "negative", "all", "group", "raw-method", "thread-zero", "thread-float"] as const) {
    test(`Selected command input wire never downgrades branch/target into generic input (${name}/${kind}/${mode})`, () => {
      const wire: Record<string, unknown> = selectedCommandInputWire(kind, name), descriptor = wire.selectedCommand as { name: string; target: Record<string, unknown> };
      if (mode === "legacy") { delete wire.selectedCommand; delete wire.preparedSource; }
      if (mode === "null") wire.selectedCommand = null;
      if (mode === "other") descriptor.name = "generated-prompt";
      if (mode === "extra") Object.assign(descriptor, { execute: "raw" });
      if (mode === "callback") Object.assign(descriptor, { assertAuthority: "callback" });
      if (mode === "no-target") Reflect.deleteProperty(descriptor, "target");
      if (mode === "target-extra") descriptor.target.slot = "A";
      if (mode === "negative") descriptor.target.chatId = -7;
      if (mode === "all") Reflect.deleteProperty(descriptor.target, "threadId");
      if (mode === "thread-zero") descriptor.target.threadId = 0;
      if (mode === "thread-float") descriptor.target.threadId = 42.5;
      if (mode === "group") { if (kind === "leader.prepareLiveRebind") (wire.updates as unknown[]).push({ update_id: 101 }); else (wire.sourceUpdateIds as number[]).push(101); }
      if (mode === "raw-method") wire.method = "sendMessage";
      const parsed = parseTelegramBusEnvelope(JSON.stringify(wire));
      if (["current", "legacy"].includes(mode)) assert.deepEqual(parsed, wire); else assert.equal(parsed, undefined);
    });
  }
}

for (const kind of ["leader.prepareLiveRebind", "leader.applyLiveRebind", "leader.settleLiveRebind"] as const) for (const legacy of ["status-field", "abort-kind", "dual-marker", "status-mode"] as const) {
  test(`Unified command wire refuses retired markers and observation mode without a shim (${kind}/${legacy})`, () => {
    const wire: Record<string, unknown> = selectedCommandInputWire(kind, "abort");
    if (legacy === "status-field" || legacy === "dual-marker") {
      wire.selectedStatus = { kind: "status", target: { chatId: 7, threadId: 42 } };
      if (legacy === "status-field") delete wire.selectedCommand;
    }
    if (legacy === "abort-kind") wire.selectedCommand = { kind: "abort", target: { chatId: 7, threadId: 42 } };
    if (legacy === "status-mode") wire.mode = "observe-status";
    assert.equal(parseTelegramBusEnvelope(JSON.stringify(wire)), undefined);
  });
}

for (const kind of ["leader.applyLiveRebind", "leader.settleLiveRebind"] as const) for (const mode of ["missing", "id", "key", "hash", "extra", "unmarked"] as const) {
  test(`Prepared status source wire is exact expected evidence, not a completion grant (${kind}/${mode})`, () => {
    const wire: Record<string, unknown> = selectedCommandInputWire(kind), source = wire.preparedSource as Record<string, unknown>;
    if (mode === "missing") delete wire.preparedSource;
    if (mode === "id") source.updateId = 101;
    if (mode === "key") source.journalBindingKey = "foreign";
    if (mode === "hash") source.sourceSha256 = "not-a-digest";
    if (mode === "extra") source.completionSha256 = "a".repeat(64);
    if (mode === "unmarked") delete wire.selectedCommand;
    assert.equal(parseTelegramBusEnvelope(JSON.stringify(wire)), undefined);
  });
}

for (const mode of ["current", "generic", "legacy-mode", "without-branch", "old-target", "proof-missing"] as const) {
  test(`Status completion observation wire has no generic release/work fallback (${mode})`, () => {
    const wire: Record<string, unknown> = { ...selectedCommandInputWire("leader.settleLiveRebind"), mode: "observe-command" };
    delete wire.registrationIncarnation;
    if (mode === "generic") wire.mode = "observe";
    if (mode === "legacy-mode") wire.mode = "status-result";
    if (mode === "without-branch") { delete wire.selectedCommand; delete wire.preparedSource; }
    if (mode === "old-target") wire.oldTarget = { chatId: 7, threadId: 10 };
    if (mode === "proof-missing") delete wire.preparedSource;
    assert.deepEqual(parseTelegramBusEnvelope(JSON.stringify(wire)), mode === "current" ? wire : undefined);
  });
}

for (const mode of ["completed", "unknown", "not-issued", "no-ack", "released", "wrong-source", "extra-source", "extra-result", "extra-recipient", "bad-command", "not-issued-ack", "wrong-key", "missing-proof", "lost-response"] as const) {
  test(`Status completion controller observes exact expected source without issuing work (${mode})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-status-observe-")), socketPath = getTelegramBusSocketPath(dir, process.platform, "observe");
    const preparedSource = { journalBindingKey: "journal", updateId: 100, sourceSha256: "a".repeat(64) }, selectedCommand = { name: "start" as const, target: { chatId: 7, threadId: 42 } };
    const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: ["live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2", "live-thread-rebind-command-set-v1", "selected-menu-delivery-v1", "held-menu-aliases-v1"] });
    let calls = 0;
    const server = createTelegramBusLocalServer({ socketPath, handleEnvelope(envelope) {
      calls++; assert.equal(envelope.kind, "leader.settleLiveRebind"); assert.equal(Reflect.get(envelope, "mode"), "observe-command");
      if (mode === "lost-response") return undefined;
      const result = { operationId: "live", recipient: { instanceId: "follower", sessionId: "session", generation: "registration", bindingKey: "journal", ...(mode === "extra-recipient" ? { receipt: "borrowed" } : {}) },
        sourceUpdateIds: [100], selectedCommand, preparedSource: mode === "missing-proof" ? undefined : preparedSource,
        status: mode === "released" ? "released" : "command-observed", command: mode === "bad-command" ? "delivered" : mode === "unknown" ? "unknown" : mode === "not-issued" || mode === "not-issued-ack" ? "not-issued" : "completed",
        ...(["not-issued", "no-ack"].includes(mode) ? {} : { sourceAck: mode === "wrong-source" ? { ...preparedSource, sourceSha256: "b".repeat(64) }
          : mode === "wrong-key" ? { ...preparedSource, journalBindingKey: "foreign" } : mode === "extra-source" ? { ...preparedSource, completionSha256: "borrowed" } : preparedSource }),
        ...(mode === "extra-result" ? { deliverySucceeded: true } : {}) };
      return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result };
    } });
    const run = createTelegramBusLiveRebindController({ getFollower: () => ({ instanceId: "follower", sessionId: "session", registrationGeneration: "registration", pid: process.pid, processBirthId: `${process.pid}:observe`,
      cwd: dir, slot: "A", busSocketPath: socketPath, target: selectedCommand.target, protocol, connectedAtMs: 1, lastHeartbeatMs: 1 }), localProtocolIdentity: protocol, getAuthSecret: () => "secret", createRequestId: () => "observe",
      // Only the lost reply waits out its deadline; every answered mode uses the production window.
      ...(mode === "lost-response" ? { timeoutMs: 250 } : {}) });
    try {
      await server.start(); const query = { operationId: "live", instanceId: "follower", sessionId: "session", recipientBindingKey: "journal", isCurrent: () => true, mode: "observe-command" as const,
        sourceUpdateIds: [100], slot: "A", target: selectedCommand.target, oldTarget: { chatId: 7, threadId: 10 }, selectedCommand, preparedSource };
      if (mode === "lost-response") await assert.rejects(run(query), /Timed out|closed/);
      else { const result = await run(query); assert.equal(!!result, ["completed", "unknown", "not-issued", "no-ack"].includes(mode));
        if (result) assert.equal(result.status, "command-observed"); }
      assert.equal(calls, 1);
    } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const phase of ["save", "apply", "release"] as const) {
  for (const mode of ["current", "generic-ack", "wrong-target", "wrong-name", "extra-ack", "lost-ack", "missing-local", "missing-peer", "legacy-local", "legacy-peer", "delivery-missing", "target-mismatch", "late-protocol", "mutated-input", "missing-source", "source-key", "source-id", "source-hash", "source-extra", "input-source-bad"] as const) {
    test(`Selected status controller binds exact singleton branch across one IPC attempt (${phase}/${mode})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-status-input-wire-")), socketPath = getTelegramBusSocketPath(dir, process.platform, "status");
      const caps = ["live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2", "selected-menu-delivery-v1", "held-menu-aliases-v1", "live-thread-rebind-command-set-v1"];
      const local = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: mode === "missing-local" ? caps.slice(0, -1) : mode === "legacy-local" ? caps.map(cap => cap === "live-thread-rebind-command-set-v1" ? "live-thread-rebind-status-v1" : cap) : caps });
      const follower = { instanceId: "follower", sessionId: "session", slot: "A", cwd: dir, pid: process.pid, processBirthId: `${process.pid}:status-wire`, sessionGeneration: 1,
        registrationGeneration: "registration", registrationIncarnation: "a".repeat(48), busSocketPath: socketPath, connectedAtMs: 1, lastHeartbeatMs: 1, target: { chatId: 7, threadId: phase === "release" ? 42 : 10 }, protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
          capabilities: mode === "missing-peer" ? caps.slice(0, -1) : mode === "legacy-peer" ? caps.map(cap => cap === "live-thread-rebind-command-set-v1" ? "live-thread-rebind-held-command-v1" : cap) : mode === "delivery-missing" ? caps.filter(cap => cap !== "selected-menu-delivery-v1") : caps }) };
      let calls = 0;
      const preparedSource = { journalBindingKey: "journal", updateId: 100, sourceSha256: "a".repeat(64) };
      const descriptor = { name: "start" as const, target: { chatId: 7, threadId: mode === "target-mismatch" ? 99 : 42 } }, expectedDescriptor = structuredClone(descriptor);
      const server = createTelegramBusLocalServer({ socketPath, handleEnvelope(envelope) {
        calls++; assert.ok(["leader.prepareLiveRebind", "leader.applyLiveRebind", "leader.settleLiveRebind"].includes(envelope.kind));
        assert.deepEqual(Reflect.get(envelope, "selectedCommand"), expectedDescriptor);
        if (mode === "mutated-input") descriptor.target.threadId = 99;
        if (mode === "lost-ack") return undefined;
        if (mode === "late-protocol") follower.protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "replacement", capabilities: caps });
        const result = { operationId: "live", recipient: { instanceId: "follower", sessionId: "session", generation: "registration", bindingKey: "journal" }, sourceUpdateIds: [100],
          ...(mode === "missing-source" ? {} : { preparedSource: mode === "source-key" ? { ...preparedSource, journalBindingKey: "other" }
            : mode === "source-id" ? { ...preparedSource, updateId: 101 } : mode === "source-hash" ? { ...preparedSource, sourceSha256: "b".repeat(64) }
            : mode === "source-extra" ? { ...preparedSource, completionSha256: "borrowed" } : preparedSource }),
          status: phase === "save" ? "saved" : phase === "apply" ? "applied" : "released", ...(phase === "apply" ? { target: { chatId: 7, threadId: 42 }, slot: "A" } : {}),
          ...(phase === "release" ? { action: "release" } : {}), ...(mode === "generic-ack" ? {} : { selectedCommand: mode === "wrong-target" ? { name: "start", target: { chatId: 7, threadId: 99 } }
            : mode === "wrong-name" ? { ...expectedDescriptor, name: "abort" } : mode === "extra-ack" ? { ...expectedDescriptor, receipt: "borrowed" } : expectedDescriptor }) };
        return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result };
      } });
      try {
        await server.start();
        const run = createTelegramBusLiveRebindController({ getFollower: () => follower, localProtocolIdentity: local, getAuthSecret: () => "secret", createRequestId: () => "status", timeoutMs: 250 });
        const task = run({ operationId: "live", instanceId: "follower", sessionId: "session", recipientBindingKey: "journal", isCurrent: () => true, selectedCommand: descriptor, preparedSource: mode === "input-source-bad" ? { ...preparedSource, sourceSha256: "bad" } : preparedSource,
          ...(phase === "save" ? { updates: [{ update_id: 100, message: { text: "/start" } }] } : { mode: phase, sourceUpdateIds: [100], slot: "A", target: { chatId: 7, threadId: 42 }, oldTarget: { chatId: 7, threadId: 10 } }) });
        let result: Awaited<typeof task>;
        if (mode === "lost-ack" || mode === "late-protocol") await assert.rejects(task, error => error instanceof Error &&
          (mode === "lost-ack" ? /Timed out|closed/.test(error.message) : Reflect.get(error, "requestIssued") === true));
        else result = await task;
        const beforeIPC = ["missing-local", "missing-peer", "legacy-local", "legacy-peer", "delivery-missing", "input-source-bad"].includes(mode) || mode === "target-mismatch" && phase !== "save";
        assert.equal(calls, beforeIPC ? 0 : 1); assert.equal(!!result, mode === "current" || mode === "mutated-input" || phase === "save" && mode === "target-mismatch");
        if (result) { assert.deepEqual(Reflect.get(result, "selectedCommand"), expectedDescriptor); assert.deepEqual(Reflect.get(result, "preparedSource"), preparedSource); }
      } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

function selectedMenuWire(kind: "send-text" | "edit-text" = "send-text") {
  return { kind: "follower.deliverSelectedMenu" as const, requestId: "effect", auth: "secret", instanceId: "follower", registrationGeneration: "registration",
    operationId: "live", recipient: { sessionId: "session", sessionGeneration: 1, processId: 123, processBirthId: "123:birth", profileKey: "manual:follower",
      journalBindingKey: "session-journal", target: { chatId: 7, threadId: 42 } }, executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7,
    effect: { kind, text: "Status", parseMode: "HTML", ...(kind === "send-text" ? { replyToMessageId: 11 } : { messageId: 11 }),
      replyMarkup: { inline_keyboard: [[{ text: "Queue", callback_data: "menu:queue" }]] } }, sentAtMs: 1000 };
}

for (const fault of ["ready", "revoked", "timeout", "timeout-turn"] as const) {
  test(`Selected menu waits on the connected socket before its only write (${fault})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "pt-menu-write-")), socketPath = join(dir, "bus.sock");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let current = true, calls = 0, open: (() => boolean) | undefined;
    const server = createTelegramBusLocalServer({ socketPath, handleEnvelope(envelope) {
      calls++;
      return { kind: "bus.ack", requestId: envelope.requestId, ok: true };
    } });
    await server.start();
    try {
      if (fault === "timeout-turn") t.mock.timers.enable({ apis: ["setTimeout"] });
      const task = sendTelegramBusLocalEnvelope({ socketPath, retry: { attempts: 1, delayMs: 0 },
        envelope: parseTelegramBusEnvelope(JSON.stringify(selectedMenuWire()))!, timeoutMs: fault === "timeout" ? 500 : 3000,
        assertAuthority() { if (!current) throw new Error("Recipient replaced"); },
        beforeSelectedMenuWrite(isOpen) { open = isOpen; entered.resolve(); return release.promise; },
      });
      await Promise.race([entered.promise, task.then(() => assert.fail("Sent before observation"))]);
      assert.equal(open?.(), true);
      assert.equal(calls, 0);
      if (fault === "revoked") current = false;
      // Release the proof after the timeout fires but before either ACK-grace immediate.
      if (fault === "timeout-turn") {
        t.mock.timers.tick(3000);
        assert.equal(open?.(), false, "ACK grace must not keep an unissued write open");
      }
      if (fault !== "timeout") release.resolve();
      if (fault === "ready") assert.equal((await task)?.kind, "bus.ack");
      else await assert.rejects(task, (error: unknown) =>
        error instanceof Error && Reflect.get(error, "requestIssued") === false);
      assert.equal(open?.(), false);
      release.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, fault === "ready" ? 1 : 0);
    } finally { release.resolve(); await server.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const kind of ["send-text", "edit-text"] as const) {
  test(`Selected follower menu wire is distinct closed copied evidence, not ordinary API admission (${kind})`, () => {
    const wire = selectedMenuWire(kind), parsed = parseTelegramBusEnvelope(JSON.stringify(wire));
    assert.equal(parsed?.kind, "follower.deliverSelectedMenu");
    assert.deepEqual(parsed, wire);
    assert.equal(getTelegramBusEnvelopeTrafficClass(parsed!), "generation-fenced");
    wire.recipient.target.threadId = 99; wire.effect.text = "changed"; wire.effect.replyMarkup.inline_keyboard[0]![0]!.callback_data = "changed";
    if (parsed?.kind !== "follower.deliverSelectedMenu") assert.fail("Wrong contract");
    assert.equal(parsed.recipient.target.threadId, 42); assert.equal(parsed.effect.text, "Status");
    const local = createTelegramBusProtocolIdentity({ runtimeBuild: "candidate", capabilities: [TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY] });
    const old = createTelegramBusProtocolIdentity({ runtimeBuild: "old", capabilities: [] });
    assert.equal(hasTelegramBusCapability(local, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY), true);
    assert.equal(hasTelegramBusCapability(old, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY), false);
    assert.deepEqual(parseTelegramBusEnvelope(encodeTelegramBusEnvelope(parsed)), parsed);
  });
}

for (const fault of ["missing-generation", "missing-operation", "missing-session", "invalid-generation", "invalid-pid", "missing-birth", "missing-profile", "missing-journal",
  "profile-alias", "foreign-chat", "missing-thread", "invalid-thread", "unknown-recipient", "unknown-executor", "missing-epoch", "foreign-operator", "missing-request",
  "blank-text", "oversized-text", "unsupported-effect", "send-with-edit-id", "edit-with-reply", "missing-edit-id", "unknown-effect", "parse-mode", "negative-time",
  "infinite-time", "raw-method", "callback", "reply-url", "oversized-callback", "empty-keyboard-row"] as const) {
  test(`Selected follower menu wire refuses unsupported or malformed effect without ordinary fallback (${fault})`, () => {
    const value: Record<string, unknown> = selectedMenuWire(fault === "edit-with-reply" || fault === "missing-edit-id" ? "edit-text" : "send-text");
    const recipient = value.recipient as Record<string, unknown>, target = recipient.target as Record<string, unknown>;
    const executor = value.executor as Record<string, unknown>, effect = value.effect as Record<string, unknown>;
    const markup = effect.replyMarkup as { inline_keyboard: Record<string, unknown>[][] }, button = markup.inline_keyboard[0]![0]!;
    if (fault === "missing-generation") value.registrationGeneration = "";
    if (fault === "missing-operation") value.operationId = "";
    if (fault === "missing-session") recipient.sessionId = "";
    if (fault === "invalid-generation") recipient.sessionGeneration = -1;
    if (fault === "invalid-pid") recipient.processId = 1.5;
    if (fault === "missing-birth") recipient.processBirthId = "";
    if (fault === "missing-profile") recipient.profileKey = "";
    if (fault === "missing-journal") recipient.journalBindingKey = "";
    if (fault === "profile-alias") recipient.journalBindingKey = recipient.profileKey;
    if (fault === "foreign-chat") target.chatId = -7;
    if (fault === "missing-thread") delete target.threadId;
    if (fault === "invalid-thread") target.threadId = 0;
    if (fault === "unknown-recipient") recipient.callback = "not-wire-authority";
    if (fault === "unknown-executor") executor.callback = "not-wire-authority";
    if (fault === "missing-epoch") executor.leaderEpoch = "";
    if (fault === "foreign-operator") value.operatorUserId = 8;
    if (fault === "missing-request") value.requestId = "";
    if (fault === "blank-text") effect.text = " ";
    if (fault === "oversized-text") effect.text = "x".repeat(4097);
    if (fault === "unsupported-effect") effect.kind = "delete-message";
    if (fault === "send-with-edit-id") effect.messageId = 99;
    if (fault === "edit-with-reply") effect.replyToMessageId = 99;
    if (fault === "missing-edit-id") delete effect.messageId;
    if (fault === "unknown-effect") effect.extra = true;
    if (fault === "parse-mode") effect.parseMode = "MarkdownV2";
    if (fault === "negative-time") value.sentAtMs = -1;
    if (fault === "infinite-time") value.sentAtMs = Infinity;
    if (fault === "raw-method") value.method = "sendMessage";
    if (fault === "callback") value.assertAuthority = "callback-placeholder";
    if (fault === "reply-url") button.url = "https://example.invalid";
    if (fault === "oversized-callback") button.callback_data = "я".repeat(33);
    if (fault === "empty-keyboard-row") markup.inline_keyboard = [[]];
    assert.equal(parseTelegramBusEnvelope(JSON.stringify(value)), undefined);
  });
}

test("Selected menu wire decoding does not reinterpret ordinary follower API or mint callback authority", () => {
  const ordinary = { kind: "follower.callApi", requestId: "legacy", instanceId: "follower", registrationGeneration: "registration", method: "call",
    args: ["sendMessage", { chat_id: 7, text: "ordinary" }], sentAtMs: 1000 };
  assert.deepEqual(parseTelegramBusEnvelope(JSON.stringify(ordinary)), ordinary);
  const parsed = parseTelegramBusEnvelope(JSON.stringify(selectedMenuWire()));
  assert.equal(parsed?.kind, "follower.deliverSelectedMenu");
  assert.equal("assertAuthority" in parsed!, false);
  assert.equal("method" in parsed!, false); assert.equal("args" in parsed!, false);
  assert.equal(hasTelegramBusCapability(createTelegramBusProtocolIdentity({ runtimeBuild: "root-default" }), TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY), false);
});

test("Bus envelope auth compares the exact secret in constant time", () => {
  const secret = "leader-minted-secret";
  assert.equal(
    isTelegramBusEnvelopeAuthorized(
      { kind: "bus.ack", requestId: "r", ok: true, auth: secret },
      secret,
    ),
    true,
  );
  assert.equal(
    isTelegramBusEnvelopeAuthorized(
      { kind: "bus.ack", requestId: "r", ok: true, auth: "00000000000000000000" },
      secret,
    ),
    false,
  );
  assert.equal(
    isTelegramBusEnvelopeAuthorized(
      { kind: "bus.ack", requestId: "r", ok: true, auth: "short" },
      secret,
    ),
    false,
  );
  assert.equal(
    isTelegramBusEnvelopeAuthorized(
      { kind: "bus.ack", requestId: "r", ok: true },
      secret,
    ),
    false,
  );
  assert.equal(
    isTelegramBusEnvelopeAuthorized(
      { kind: "bus.ack", requestId: "r", ok: true },
      undefined,
    ),
    true,
  );
});

test("Explicit connection recovery is a register-only true wire flag", () => {
  const registration = { instanceId: "follower", connectedAtMs: 1 };
  const envelope = { kind: "follower.register", requestId: "connect", registration, recoverConnection: true };
  const parsed = parseTelegramBusEnvelope(JSON.stringify(envelope));
  assert.equal(parsed?.kind === "follower.register" && parsed.recoverConnection, true);
  for (const recoverConnection of [false, "true", 1, null]) {
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, recoverConnection })), undefined);
  }
  assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, kind: "follower.restoreWorkspace" })), undefined);
});

test("Live connection eviction capability is optional and requires both peers", () => {
  const capability = TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION;
  assert.equal(capability, "live-connection-eviction-v1");
  assert.equal(createTelegramCurrentBusProtocolIdentity().capabilities.includes(capability), false);
  const without = createTelegramBusProtocolIdentity({ runtimeBuild: "build" });
  const withCapability = createTelegramBusProtocolIdentity({ runtimeBuild: "build", capabilities: [capability] });
  assert.equal(hasTelegramBusLiveConnectionEvictionCapability(undefined), false);
  assert.equal(hasTelegramBusLiveConnectionEvictionCapability(without), false);
  assert.equal(hasTelegramBusLiveConnectionEvictionCapability(withCapability), true);
  assert.equal(supportsTelegramBusLiveConnectionEviction(withCapability, withCapability), true);
  assert.equal(supportsTelegramBusLiveConnectionEviction(withCapability, without), false);
  assert.equal(supportsTelegramBusLiveConnectionEviction(without, withCapability), false);
  assert.equal(supportsTelegramBusLiveConnectionEviction(withCapability, undefined), false);
});

test("Explicit new-connection demand is distinct, register-only and capability-gated", () => {
  const protocol = createTelegramBusProtocolIdentity({
    runtimeBuild: "build", capabilities: [TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION],
  });
  const registration = { instanceId: "follower", connectedAtMs: 1, protocol };
  const demand = { kind: "follower.register", requestId: "connect", registration, demandNewConnection: true };
  const parsed = parseTelegramBusEnvelope(JSON.stringify(demand));
  assert.equal(parsed?.kind, "follower.register");
  assert.equal(parsed?.kind === "follower.register" && parsed.demandNewConnection, true);
  assert.equal(parsed?.kind === "follower.register" && parsed.recoverConnection, undefined);
  const recoveryOnly = parseTelegramBusEnvelope(JSON.stringify({ ...demand, demandNewConnection: undefined, recoverConnection: true }));
  assert.equal(recoveryOnly?.kind === "follower.register" && recoveryOnly.recoverConnection, true);
  assert.equal(recoveryOnly?.kind === "follower.register" && recoveryOnly.demandNewConnection, undefined);
  const both = parseTelegramBusEnvelope(JSON.stringify({ ...demand, recoverConnection: true }));
  assert.equal(both?.kind === "follower.register" && both.recoverConnection, true);
  assert.equal(both?.kind === "follower.register" && both.demandNewConnection, true);
  for (const demandNewConnection of [false, "true", 1, null])
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...demand, demandNewConnection })), undefined);
  assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...demand, kind: "follower.restoreWorkspace" })), undefined);
  assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...demand, registration: { ...registration, protocol: undefined } })), undefined);
  assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...demand, registration: {
    ...registration, protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "build" }),
  } })), undefined);
});

test("Bus envelopes classify bootstrap, fenced traffic, and responses", () => {
  assert.equal(
    getTelegramBusEnvelopeTrafficClass({
      kind: "follower.register",
      requestId: "register:1",
      registration: { instanceId: "follower", connectedAtMs: 1 },
    }),
    "bootstrap",
  );
  assert.equal(
    getTelegramBusEnvelopeTrafficClass({
      kind: "follower.heartbeat",
      requestId: "heartbeat:1",
      instanceId: "follower",
      registrationGeneration: "generation-1",
      sentAtMs: 1,
    }),
    "generation-fenced",
  );
  assert.equal(
    getTelegramBusEnvelopeTrafficClass({
      kind: "bus.ack",
      requestId: "response:1",
      ok: true,
    }),
    "response",
  );
});

test("Steer wire capability requires independent base handoff support", () => {
  for (const caps of [[], [TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF], [TELEGRAM_BUS_CAPABILITY_QUEUE_STEER],
    [TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_QUEUE_STEER]]) {
    assert.equal(hasTelegramBusSteerQueueHandoffCapability(createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: caps })), caps.length === 2);
  }
  assert.equal(hasTelegramBusSteerQueueHandoffCapability(undefined), false);
});

test("Bus protocol capabilities are explicit and independently negotiable", () => {
  const identity = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.28.0",
    capabilities: [TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF],
  });
  assert.equal(
    hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF),
    true,
  );
  assert.equal(
    hasTelegramBusCapability(
      identity,
      TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    ),
    false,
  );
  assert.equal(
    hasTelegramBusCapability(undefined, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF),
    false,
  );
});

test("A shared runtime declaration never grants an omitted peer capability", () => {
  const local = createTelegramCurrentBusProtocolIdentity(TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES);
  for (const capability of local.capabilities) {
    const peer = createTelegramCurrentBusProtocolIdentity(local.capabilities.filter(value => value !== capability));
    assert.ok(hasTelegramBusSharedCapabilities(local, local, [capability]));
    assert.equal(hasTelegramBusSharedCapabilities(local, peer, [capability]), false, capability);
    assert.equal(hasTelegramBusSharedCapabilities(peer, local, [capability]), false, capability);
  }
});

test("Registration requires agreement on the meaning of a durable forwarding receipt", () => {
  const copied = createTelegramCurrentBusProtocolIdentity([TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY]);
  const shared = createTelegramCurrentBusProtocolIdentity([...copied.capabilities, TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT]);
  for (const local of [copied, shared]) {
    assert.equal(getTelegramBusRegistrationCompatibility({ local, remote: local }).compatible, true);
    const remote = local === copied ? shared : copied;
    assert.deepEqual(getTelegramBusRegistrationCompatibility({ local, remote }), {
      compatible: false, reason: "missing-capability", missingCapabilities: [TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT],
    });
  }
});

test("Bus protocol compatibility ignores build skew and enforces capabilities", () => {
  const local = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.28.0",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  });
  const compatibleSkew = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.28.1",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  });
  assert.deepEqual(
    getTelegramBusProtocolCompatibility({ local, remote: compatibleSkew }),
    { compatible: true, missingCapabilities: [] },
  );
  assert.deepEqual(
    getTelegramBusProtocolCompatibility({ local }),
    {
      compatible: false,
      reason: "missing-identity",
      missingCapabilities: [],
    },
  );
  assert.deepEqual(
    getTelegramBusProtocolCompatibility({
      local,
      remote: createTelegramBusProtocolIdentity({ runtimeBuild: "0.28.2", capabilities: ["durable-follower-admission-v2"] }),
    }),
    {
      compatible: false,
      reason: "missing-capability",
      missingCapabilities: [
        TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
      ],
    },
  );
});

test("Follower delivery identity stays stable across registration replacement", () => {
  const first = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-a",
    sourceUpdateId: 44,
  });
  const replacement = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-a",
    sourceUpdateId: 44,
  });
  assert.deepEqual(replacement, first);
});

test("Current bus process runtime owns process identity defaults", () => {
  const runtime = createCurrentTelegramBusProcessRuntime({
    getActiveProfileName: () => undefined,
    pid: 42,
    parentPid: 7,
  });
  assert.match(runtime.instanceId, /^42:[0-9]+$/u);
  assert.equal(runtime.processId, 42);
  assert.match(runtime.processBirthId, /^42:/u);
  assert.match(runtime.manualFollowerOwnerId, /^7:/u);
});

test("Same-tick runtimes keep the recipient parent but have independent receivers and request sequences", t => {
  const stamp = Date.now();
  t.mock.method(Date, "now", () => stamp);
  const create = () => createCurrentTelegramBusProcessRuntime({
    getActiveProfileName: () => undefined, parentPid: 2_147_483_647,
  });
  const first = create(), next = create();
  assert.match(first.manualFollowerOwnerId, /^2147483647:generation:/u);
  assert.equal(next.manualFollowerOwnerId, first.manualFollowerOwnerId);
  assert.notEqual(next.getFollowerSocketPath(), first.getFollowerSocketPath());
  assert.notEqual(createTelegramBusRequestIdFactory(next.instanceId)(), createTelegramBusRequestIdFactory(first.instanceId)());
});

test("Wrapped follower owner keys expose their raw process-birth identity", () => {
  for (const telegramProfile of [undefined, "work"]) {
    const key = getTelegramThreadOwnerKey({ kind: "manual-follower",
      instanceId: "42:start:12345", ...(telegramProfile ? { telegramProfile } : {}) });
    const owner = getTelegramThreadOwnerFromProfileKey(key);
    assert.equal(owner.kind, "manual-follower");
    if (owner.kind !== "manual-follower") continue;
    assert.equal(owner.instanceId, "42:start:12345");
    assert.equal(getTelegramProcessBirthIdentityLiveness(owner.instanceId, {
      platform: "linux", isProcessAlive: () => false,
    }), "dead");
  }
});

test("Bus process runtime retains its owner and resolves endpoints through its original profile selector", () => {
  let profile: string | undefined;
  const input = { getActiveProfileName: () => profile, pid: 42, parentPid: 7 };
  const runtime = createCurrentTelegramBusProcessRuntime(input);
  const owner = runtime.manualFollowerOwnerId;
  input.getActiveProfileName = () => "replacement";
  for (const next of [undefined, "work", "other"]) {
    profile = next;
    assert.equal(runtime.manualFollowerOwnerId, owner);
    assert.equal(runtime.getLeaderSocketPath(), getTelegramBusSocketPath(undefined, undefined, next));
    assert.equal(runtime.getFollowerSocketPath(), getTelegramBusFollowerSocketPath(runtime.instanceId, undefined, undefined, next));
  }
});

test("Bus process runtime falls back to pid without a parent pid", () => {
  const runtime = createCurrentTelegramBusProcessRuntime({
    getActiveProfileName: () => undefined,
    pid: 42,
    parentPid: 0,
  });
  assert.match(runtime.manualFollowerOwnerId, /^42:/u);
});

test("Explicit IPC endpoints retain their platform transport resolution", () => {
  assert.equal(getTelegramBusTransportKind("/tmp/bus.sock"), "socket");
  assert.equal(
    getTelegramBusTransportKind(
      resolveTelegramBusSocketPath("C:\\tmp\\legacy.sock", "win32"),
    ),
    "pipe",
  );
  const longMacEndpoint = resolveTelegramBusSocketPath(
    `/var/folders/${"nested/".repeat(20)}bus.sock`,
    "darwin",
  );
  assert.equal(getTelegramBusTransportKind(longMacEndpoint), "socket");
  assert.ok(Buffer.byteLength(longMacEndpoint) < 104);
  assert.equal(
    resolveTelegramBusSocketPath(longMacEndpoint, "darwin"),
    longMacEndpoint,
  );
});

test("Bus transport retry policy is operation-aware", () => {
  const pipe = getTelegramBusLeaderEndpoint({
    agentDir: "C:\\Users\\Admin\\.pi\\agent",
    platform: "win32",
  });
  assert.deepEqual(
    getTelegramBusTransportRetryPolicy({
      endpoint: pipe,
      operation: "operation",
    }),
    { attempts: 3, delayMs: 100 },
  );
  assert.deepEqual(
    getTelegramBusTransportRetryPolicy({
      endpoint: "/tmp/bus.sock",
      operation: "registration",
    }),
    { attempts: 10, delayMs: 150 },
  );
  assert.deepEqual(
    getTelegramBusTransportRetryPolicy({
      endpoint: "/tmp/bus.sock",
      operation: "registration",
      overrides: { attempts: 2, delayMs: 5 },
    }),
    { attempts: 2, delayMs: 5 },
  );
  assert.equal(
    getTelegramBusTransportRetryPolicy({
      endpoint: "/tmp/bus.sock",
      operation: "operation",
    }),
    undefined,
  );
});

test("Bus transport error classifier marks transient IPC failures retryable", () => {
  const error = Object.assign(new Error("connect ENOENT"), {
    code: "ENOENT",
    syscall: "connect",
  });
  assert.deepEqual(classifyTelegramBusTransportError(error), {
    message: "connect ENOENT",
    code: "ENOENT",
    syscall: "connect",
    kind: "connect",
    retryable: true,
  });
  assert.deepEqual(
    classifyTelegramBusTransportError(
      Object.assign(new Error("operation expired"), { code: "ETIMEDOUT" }),
    ),
    {
      message: "operation expired",
      code: "ETIMEDOUT",
      syscall: undefined,
      kind: "timeout",
      retryable: true,
    },
  );
});

for (const platform of ["linux", "win32"] as const) test(`Canonical IPC scopes profile and recipient endpoints (${platform})`, {
  skip: platform === "linux" && process.platform === "win32",
}, () => {
  const agentDir = platform === "win32" ? "C:\\Users\\Admin\\.pi\\agent" : "/agent";
  const profiles = [undefined, "work", "WORK", "work/name", "work_name", "x".repeat(300)];
  const leaders = profiles.map(profile => getTelegramBusSocketPath(agentDir, platform, profile));
  const followers = profiles.map(profile => getTelegramBusFollowerSocketPath("pid:123", agentDir, platform, profile));
  assert.equal(new Set([...leaders, ...followers]).size, profiles.length * 2);
  assert.equal(leaders[0], getTelegramBusSocketPath(agentDir, platform, "default"));
  assert.equal(followers[0], getTelegramBusFollowerSocketPath("pid:123", agentDir, platform, "default"));
  assert.notEqual(followers[1], getTelegramBusFollowerSocketPath("pid_123", agentDir, platform, "work"));
  for (const [prefix, endpoints] of [["bus", leaders], ["f", followers]] as const) {
    for (const endpoint of endpoints) {
      if (platform === "linux") {
        assert.equal(dirname(endpoint), join(agentDir, "tmp", "tg-0.75.0", "runtime"));
        assert.match(basename(endpoint), new RegExp(`^${prefix}\\.[a-f0-9]{16}\\.sock$`, "u"));
      } else {
        assert.match(endpoint, /^\\\\\.\\pipe\\pi-telegram-[A-Za-z0-9_-]{16}-(?:bus|follower)-[a-f0-9]{16}$/u);
      }
      assert.equal(resolveTelegramBusSocketPath(endpoint, platform), endpoint);
    }
  }
  if (platform === "win32") return;
  const longLogical = getTelegramBusSocketPath("/" + "long".repeat(30), "linux", "work");
  assert.match(longLogical, /\/tmp\/tg-0\.75\.0\/runtime\/bus\.[a-f0-9]{16}\.sock$/u, "Logical identity stays in the runtime namespace");
  assert.match(resolveTelegramBusSocketPath(longLogical, "linux"), /pi-telegram-[^/]+\/[a-f0-9]{16}\.sock$/u,
    "Only an over-capacity socket uses the bounded private fallback");
  assert.throws(() => getTelegramBusFollowerSocketPath("pid:123", "relative-agent", "linux", "work"), /exact absolute runtime path/u);
});

test("Consolidated native IPC request/ACK and profile restart keep every socket/staging artifact below runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ipc-"));
  let profile = "work";
  const socketPath = () => getTelegramBusSocketPath(dir, process.platform, profile);
  const server = createTelegramBusLocalServer({ socketPath,
    handleEnvelope: envelope => ({ kind: "bus.ack", requestId: envelope.requestId, ok: true }) });
  try {
    for (const next of ["work", "other"]) {
      profile = next;
      await server.start();
      const response = await sendTelegramBusLocalEnvelope({ socketPath: socketPath(), envelope: {
        kind: "follower.heartbeat", requestId: next, instanceId: "follower-a", sentAtMs: 1000 } });
      assert.equal(response?.kind, "bus.ack");
      assert.equal(response?.requestId, next);
      if (process.platform !== "win32") assert.deepEqual(readdirSync(join(dir, "tmp", "tg-0.75.0")), ["runtime"]);
      await server.stop();
    }
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("Bus request id factory owns one monotonic instance sequence", () => {
  const createRequestId = createTelegramBusRequestIdFactory("inst-a");

  assert.equal(createRequestId(), "inst-a:1");
  assert.equal(createRequestId(), "inst-a:2");
  assert.equal(createRequestId(), "inst-a:3");
});

test("Bus contract encodes and parses follower registration envelopes", () => {
  const envelope = {
    kind: "follower.register" as const,
    requestId: createTelegramBusRequestId({
      instanceId: "inst-a",
      sequence: 1,
    }),
    registration: {
      instanceId: "inst-a",
      profileKey: "repo:/work/project",
      threadName: "Eagle",
      slot: "E",
      cwd: "/work/project",
      pid: 123,
      processBirthId: "123:start:abc",
      sessionGeneration: 4,
      target: { chatId: -1007, threadId: 42 },
      protocol: createTelegramBusProtocolIdentity({
        runtimeBuild: "0.28.0",
      }),
      connectedAtMs: 1000,
    },
  };

  assert.deepEqual(
    parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()),
    envelope,
  );
});

test("Bus pre-execution API refusal requires a negative acknowledgement and exact method evidence", () => {
  const refusal = {
    kind: "bus.ack" as const, requestId: "refused", ok: false,
    error: { code: "follower-api-not-allowed" as const, method: "sendMessage" },
  };
  const parsed = parseTelegramBusEnvelope(encodeTelegramBusEnvelope(refusal));
  assert.equal(parsed?.kind, "bus.ack");
  if (parsed?.kind !== "bus.ack") throw new Error("Missing refusal acknowledgement");
  assert.deepEqual(parsed.error, refusal.error);
  for (const error of [
    { code: "follower-api-not-allowed" },
    { code: "follower-api-not-allowed", method: "" },
    { code: "follower-api-not-allowed", method: "sendMessage trailing" },
    { code: "follower-api-not-allowed", method: "s".repeat(65) },
    { code: "follower-api-not-allowed", method: 1 },
  ]) assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...refusal, error })), undefined);
  for (const contradiction of [{ ok: true }, { result: true }, { result: null }])
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...refusal, ...contradiction })), undefined);
});

test("Bus contract encodes and parses Workspace follower restore envelopes", () => {
  const envelope = {
    kind: "follower.restoreWorkspace" as const,
    requestId: "inst-a:restore:1",
    registration: {
      instanceId: "inst-a",
      cwd: "/work/project",
      pid: 123,
      protocol: createTelegramBusProtocolIdentity({
        runtimeBuild: "0.45.0",
        capabilities: [
          TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
        ],
      }),
      connectedAtMs: 1000,
    },
  };

  assert.deepEqual(
    parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()),
    envelope,
  );
  assert.equal(getTelegramBusEnvelopeTrafficClass(envelope), "bootstrap");
  assert.equal(
    TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
    "workspace-follower-auto-connect-v1",
  );
});

test("Bus contract encodes and parses explicit follower disconnect envelopes", () => {
  const envelope = {
    kind: "follower.disconnect" as const,
    requestId: "inst-a:2",
    instanceId: "inst-a",
    registrationGeneration: "inst-a:1",
    sentAtMs: 2000,
  };

  assert.deepEqual(
    parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()),
    envelope,
  );
});

test("Bus contract validates exact-generation Thread display setting envelopes", () => {
  for (const mode of ["letters", "names", "directory-snake", "directory-title"] as const) {
    const envelope = { kind: "follower.setThreadDisplayMode" as const,
      requestId: "one", instanceId: "follower", registrationGeneration: "generation", mode };
    assert.deepEqual(parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()), envelope);
    assert.equal(getTelegramBusEnvelopeTrafficClass(envelope), "generation-fenced");
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, mode: "directories" })), undefined);
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, mode: "invalid" })), undefined);
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope, registrationGeneration: undefined })), undefined);
  }
});

test("Bus contract encodes and parses Workspace Thread rename envelopes", () => {
  const envelope = {
    kind: "follower.renameThread" as const,
    requestId: "inst-a:3",
    instanceId: "inst-a",
    registrationGeneration: "inst-a:1",
    target: { chatId: 7, threadId: 42 },
    threadName: "Navigator",
    sentAtMs: 2000,
  };

  assert.deepEqual(
    parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()),
    envelope,
  );
  assert.equal(
    TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
    "workspace-thread-rename-v1",
  );
  const reset = {
    kind: "follower.resetThreadName" as const,
    requestId: "inst-a:4",
    instanceId: "inst-a",
    registrationGeneration: "inst-a:1",
    target: { chatId: 7, threadId: 42 },
    sentAtMs: 2001,
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(encodeTelegramBusEnvelope(reset).trimEnd()),
    reset,
  );
  assert.equal(getTelegramBusEnvelopeTrafficClass(reset), "generation-fenced");
});

test("Bus contract parses exact follower session replacement envelopes and rejects malformed intents", () => {
  const intent = {
    continuity: "workspace-thread" as const, cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default",
    sourceSessionId: "session-old", sourceUpdateId: 41,
    target: { chatId: 7, threadId: 42 }, messageId: 99, slot: "B",
    threadName: "Beacon", createdAtMs: 1000, expiresAtMs: 31_000,
    sourceInstanceId: "inst-a",
  };
  for (const kind of [
    "follower.publishSessionReplacement",
    "follower.cancelSessionReplacement",
    "follower.settleSessionReplacement",
  ] as const) {
    const envelope = { kind, requestId: "inst-a:5", instanceId: "inst-a",
      registrationGeneration: "inst-a:1", intent, sentAtMs: 2000 };
    assert.deepEqual(
      parseTelegramBusEnvelope(encodeTelegramBusEnvelope(envelope).trimEnd()),
      envelope,
    );
    assert.equal(getTelegramBusEnvelopeTrafficClass(envelope), "generation-fenced");
    for (const malformed of [
      { ...intent, sourceInstanceId: "" },
      { ...intent, continuity: "classic-chat" },
      { ...intent, expiresAtMs: intent.createdAtMs },
      { ...intent, target: { chatId: "7", threadId: 42 } },
    ]) {
      assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope,
        intent: malformed })), undefined);
    }
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...envelope,
      registrationGeneration: undefined })), undefined);
  }
  assert.equal(
    TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
    "session-replacement-intent-0.75.0",
  );
});

test("Bus contract rejects retired follower target replacement envelopes", () => {
  for (const generation of [undefined, "generation-b"]) {
    assert.equal(parseTelegramBusEnvelope(JSON.stringify({
      kind: "leader.replaceFollowerTarget", requestId: "leader:6",
      recipientInstanceId: "inst-b", recipientRegistrationGeneration: generation,
      target: { chatId: 7, threadId: 42 }, oldTarget: { chatId: 7, threadId: 10 },
      reason: "thread-restore", auth: "fixture", sentAtMs: 6000,
    })), undefined);
  }
});

test("Bus contract encodes and parses queue handoff envelopes", () => {
  const payload = {
    kind: "prompt" as const,
    chatId: 7,
    target: { chatId: 7, threadId: 42 },
    replyToMessageId: 10,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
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
    reactionSuppressionEmoji: "👎",
  };
  const leaderEnvelope = {
    kind: "leader.offerQueueHandoff" as const,
    requestId: "leader:handoff:1",
    recipientInstanceId: "inst-b",
    recipientRegistrationGeneration: "generation-b",
    donorInstanceId: "inst-a",
    donorProcessId: 101,
    donorProcessBirthId: "101:start:a",
    donorSessionGeneration: 2,
    donorAcquisitionId: "acquisition-a",
    donorAcquiredAtMs: 1000,
    handoffToken: "x".repeat(32),
    payload,
    sentAtMs: 2000,
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(
      encodeTelegramBusEnvelope(leaderEnvelope).trimEnd(),
    ),
    leaderEnvelope,
  );
  const followerEnvelope = {
    kind: "follower.offerQueueHandoff" as const,
    requestId: "follower:handoff:1",
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    recipientInstanceId: "inst-b",
    recipientRegistrationGeneration: "generation-b",
    donorProcessId: 101,
    donorProcessBirthId: "101:start:a",
    donorSessionGeneration: 2,
    donorAcquisitionId: "acquisition-a",
    donorAcquiredAtMs: 1000,
    handoffToken: "y".repeat(32),
    payload,
    sentAtMs: 2000,
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(
      encodeTelegramBusEnvelope(followerEnvelope).trimEnd(),
    ),
    followerEnvelope,
  );
  assert.equal(
    parseTelegramBusEnvelope(
      JSON.stringify({ ...leaderEnvelope, handoffToken: "short" }),
    ),
    undefined,
  );
  assert.equal(
    parseTelegramBusEnvelope(
      JSON.stringify({
        ...leaderEnvelope,
        payload: { ...payload, admissionReceipts: [] },
      }),
    ),
    undefined,
  );
  assert.equal(
    parseTelegramBusEnvelope(
      JSON.stringify({
        ...leaderEnvelope,
        payload: { ...payload, reactionSuppressionEmoji: 1 },
      }),
    ),
    undefined,
  );
});

test("Bus contract encodes and parses cross-instance agent message envelopes", () => {
  const resolveEnvelope = {
    kind: "follower.resolveAgentTarget" as const,
    requestId: "inst-a:4",
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    selector: { threadName: "Hazel" },
    sentAtMs: 4000,
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(
      encodeTelegramBusEnvelope(resolveEnvelope).trimEnd(),
    ),
    resolveEnvelope,
  );
  const routeEnvelope = {
    kind: "follower.routeAgentMessage" as const,
    requestId: "inst-a:5",
    instanceId: "inst-a",
    registrationGeneration: "generation-a",
    message: {
      target: { chatId: 7, threadId: 42 },
      messageId: 99,
      text: "Check the release",
    },
    sentAtMs: 5000,
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(
      encodeTelegramBusEnvelope(routeEnvelope).trimEnd(),
    ),
    routeEnvelope,
  );
  assert.equal(
    parseTelegramBusEnvelope(
      JSON.stringify({
        ...resolveEnvelope,
        selector: { threadId: 42, threadName: "Hazel" },
      }),
    ),
    undefined,
  );
});

test("Bus contract encodes and parses follower API call envelopes", () => {
  const richBody = {
    chat_id: 1,
    rich_message: {
      markdown: "hi\n\n![](tg://photo?id=result)",
      media: [
        {
          id: "result",
          media: { type: "photo", media: "cached-photo" },
        },
      ],
    },
  };
  assert.deepEqual(
    parseTelegramBusEnvelope(
      encodeTelegramBusEnvelope({
        kind: "follower.callApi",
        requestId: "inst-a:4",
        instanceId: "inst-a",
        method: "sendRichMessage",
        args: [richBody],
        sentAtMs: 4000,
      }).trimEnd(),
    ),
    {
      kind: "follower.callApi",
      requestId: "inst-a:4",
      instanceId: "inst-a",
      method: "sendRichMessage",
      args: [richBody],
      sentAtMs: 4000,
    },
  );
});

test("Bus contract rejects forwarded updates without durable identity", () => {
  for (const envelope of [
    {
      kind: "leader.forwardCallback",
      requestId: "leader:2",
      recipientInstanceId: "inst-b",
      query: { id: "cb-1" },
      sentAtMs: 2000,
    },
    {
      kind: "leader.forwardReaction",
      requestId: "leader:3",
      recipientInstanceId: "inst-b",
      reactionUpdate: { message_id: 9 },
      sentAtMs: 3000,
    },
    {
      kind: "leader.forwardMessage",
      requestId: "leader:4",
      recipientInstanceId: "inst-b",
      message: { message_id: 10 },
      sentAtMs: 4000,
    },
    {
      kind: "leader.forwardEditedMessage",
      requestId: "leader:5",
      recipientInstanceId: "inst-b",
      message: { message_id: 11 },
      sentAtMs: 5000,
    },
  ]) {
    assert.equal(parseTelegramBusEnvelope(JSON.stringify(envelope)), undefined);
  }
});

const forwardProofSource = (updateId: number, index = 0, journalBindingKey = "journal-a") =>
  ({ journalBindingKey, updateId, sourceSha256: String(index + 1).padStart(64, "0") });
const producerForwardProof = (
  journalBindingKey: string,
  digests: readonly { updateId: number; sourceSha256: string }[],
) => digests.map(({ updateId, sourceSha256 }) => ({ journalBindingKey, updateId, sourceSha256 }));
const forwardEnvelopeBase = (
  kind: "leader.forwardCallback" | "leader.forwardReaction" | "leader.forwardMessage" | "leader.forwardEditedMessage",
  sourceUpdateId: number,
  carrier: Record<string, unknown> | readonly Record<string, unknown>[],
  albumSourceUpdateIds?: number[],
) => {
  const delivery = createTelegramBusFollowerDeliveryIdentity({
    kind, recipientBindingKey: "manual:owner-b", sourceUpdateId,
    ...(albumSourceUpdateIds ? { albumSourceUpdateIds } : {}),
  });
  const carrierKey = kind === "leader.forwardCallback" ? "query"
    : kind === "leader.forwardReaction" ? "reactionUpdate" : "message";
  return {
    kind, requestId: "forward:1", recipientInstanceId: "inst-b",
    recipientRegistrationGeneration: "g1", delivery, sentAtMs: 10,
    [carrierKey]: carrier,
  };
};

test("Bus forward source proof round-trips ordered donor journal sources", () => {
  const scalars = [
    forwardEnvelopeBase("leader.forwardCallback", 100, { id: "cb", pi_telegram_source_update_id: 100 }),
    forwardEnvelopeBase("leader.forwardReaction", 101, { pi_telegram_source_update_id: 101 }),
    forwardEnvelopeBase("leader.forwardMessage", 102, { message_id: 7, pi_telegram_source_update_id: 102 }),
    forwardEnvelopeBase("leader.forwardEditedMessage", 103, { message_id: 8, pi_telegram_source_update_id: 103 }),
  ];
  for (const envelope of scalars) {
    const proof = producerForwardProof("journal-a", [
      { updateId: envelope.delivery.sourceUpdateId, sourceSha256: "a".repeat(64) },
    ]);
    const withProof = { ...envelope, preparedSources: proof };
    const parsed = parseTelegramBusEnvelope(JSON.stringify(withProof));
    assert.deepEqual(parsed, withProof);
    const carrierKey = envelope.kind === "leader.forwardCallback" ? "query"
      : envelope.kind === "leader.forwardReaction" ? "reactionUpdate" : "message";
    assert.deepEqual(Reflect.get(parsed!, carrierKey), Reflect.get(envelope, carrierKey), "donor proof never contaminates the forwarded payload");
    const absent = parseTelegramBusEnvelope(JSON.stringify(envelope));
    assert.ok(absent && !Object.hasOwn(absent, "preparedSources"), "absent proof remains distinct for non-Worker callers");
  }
  const album = forwardEnvelopeBase("leader.forwardMessage", 104, [
    { message_id: 7, pi_telegram_source_update_id: 104 },
    { message_id: 8, pi_telegram_source_update_id: 105 },
  ], [104, 105]);
  const albumProof = producerForwardProof("journal-a", [
    { updateId: 104, sourceSha256: "a".repeat(64) },
    { updateId: 105, sourceSha256: "b".repeat(64) },
  ]);
  const withAlbumProof = { ...album, preparedSources: albumProof };
  const parsedAlbum = parseTelegramBusEnvelope(JSON.stringify(withAlbumProof));
  assert.deepEqual(parsedAlbum, withAlbumProof);
  assert.deepEqual(Reflect.get(parsedAlbum!, "message"), Reflect.get(album, "message"), "donor proof never contaminates the forwarded album");
});

test("Bus rejects malformed or mismatched forward source proofs without fallback", () => {
  const scalar = forwardEnvelopeBase("leader.forwardMessage", 102, { message_id: 7, pi_telegram_source_update_id: 102 });
  const album = forwardEnvelopeBase("leader.forwardMessage", 104, [
    { message_id: 7, pi_telegram_source_update_id: 104 },
    { message_id: 8, pi_telegram_source_update_id: 105 },
  ], [104, 105]);
  const callback = forwardEnvelopeBase("leader.forwardCallback", 100, { id: "cb", pi_telegram_source_update_id: 100 });
  const albumProof = [forwardProofSource(104, 0), forwardProofSource(105, 1)];
  const cases: unknown[] = [
    { ...scalar, preparedSources: {} },
    { ...scalar, preparedSources: [] },
    { ...scalar, preparedSources: [forwardProofSource(102), forwardProofSource(103)] },
    { ...scalar, preparedSources: [{ ...forwardProofSource(102), completionSha256: "b".repeat(64) }] },
    { ...scalar, preparedSources: [{ ...forwardProofSource(102), sourceSha256: "bad" }] },
    { ...scalar, preparedSources: [{ ...forwardProofSource(102), updateId: -1 }] },
    { ...scalar, preparedSources: [forwardProofSource(999)] },
    { ...scalar, preparedSources: [{ ...forwardProofSource(102), journalBindingKey: "" }] },
    { ...scalar, preparedSources: [{ ...forwardProofSource(102), extra: true }] },
    { ...album, preparedSources: albumProof.slice(0, 1) },
    { ...album, preparedSources: [...albumProof, forwardProofSource(106, 2)] },
    { ...album, preparedSources: [forwardProofSource(104, 0), forwardProofSource(104, 1)] },
    { ...album, preparedSources: [forwardProofSource(105, 0), forwardProofSource(104, 1)] },
    { ...album, preparedSources: [forwardProofSource(104, 0), forwardProofSource(106, 1)] },
    { ...album, preparedSources: [forwardProofSource(104, 0), forwardProofSource(105, 1, "journal-b")] },
    { ...album, preparedSources: [forwardProofSource(103, 0), forwardProofSource(104, 1)] },
    { ...forwardEnvelopeBase("leader.forwardMessage", 105, [
        { message_id: 7, pi_telegram_source_update_id: 104 },
        { message_id: 8, pi_telegram_source_update_id: 105 },
      ], [104, 105]), preparedSources: albumProof },
    { ...forwardEnvelopeBase("leader.forwardCallback", 100, { id: "cb" }), preparedSources: [forwardProofSource(100)] },
    { ...callback, preparedSources: [{ ...forwardProofSource(100), updateId: 101 }] },
  ];
  for (const envelope of cases)
    assert.equal(parseTelegramBusEnvelope(JSON.stringify(envelope)), undefined);
});

test("Forwarder carries exact donor source proof without payload metadata and rejects malformed proof", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-forward-proof-"));
  const socketPath = getTelegramBusFollowerSocketPath("proof", dir);
  const received: Record<string, unknown>[] = [];
  const server = createTelegramBusLocalServer({ socketPath, handleEnvelope: (envelope) => {
    received.push(envelope as unknown as Record<string, unknown>);
    return { kind: "bus.ack", requestId: envelope.requestId, ok: true,
      ...("delivery" in envelope && envelope.delivery
        ? { result: { deliveryId: envelope.delivery.deliveryId, sourceUpdateId: envelope.delivery.sourceUpdateId } } : {}) };
  } });
  let sequence = 0;
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath, createRequestId: () => `leader:${++sequence}`, getNowMs: () => 9000,
  });
  const ownership = { instanceId: "inst-b", ownerGeneration: "g1", recipientBindingKey: "manual:owner-b" };
  const messages = [
    { message_id: 7, pi_telegram_source_update_id: 43 },
    { message_id: 8, pi_telegram_source_update_id: 44 },
  ];
  const proof = [forwardProofSource(43, 0), forwardProofSource(44, 1)];
  try {
    await server.start();
    assert.deepEqual(await forwarder.forwardMessage({
      message: messages, ownership, ctx: undefined, preparedSources: proof,
    }), { status: "accepted", delivery: createTelegramBusFollowerDeliveryIdentity({
      kind: "leader.forwardMessage", recipientBindingKey: "manual:owner-b", sourceUpdateId: 43, albumSourceUpdateIds: [43, 44],
    }) });
    assert.deepEqual(received, [{
      kind: "leader.forwardMessage", requestId: "leader:1", recipientInstanceId: "inst-b",
      recipientRegistrationGeneration: "g1",
      delivery: createTelegramBusFollowerDeliveryIdentity({
        kind: "leader.forwardMessage", recipientBindingKey: "manual:owner-b", sourceUpdateId: 43, albumSourceUpdateIds: [43, 44],
      }),
      preparedSources: proof, message: messages, sentAtMs: 9000,
    }]);
    const scalarMessage = { message_id: 9, pi_telegram_source_update_id: 45 };
    const scalarProof = [forwardProofSource(45, 0)];
    assert.deepEqual(await forwarder.forwardMessage({
      message: scalarMessage, ownership, ctx: undefined, preparedSources: scalarProof,
    }), { status: "accepted", delivery: createTelegramBusFollowerDeliveryIdentity({
      kind: "leader.forwardMessage", recipientBindingKey: "manual:owner-b", sourceUpdateId: 45,
    }) });
    assert.deepEqual(received[1], {
      kind: "leader.forwardMessage", requestId: "leader:2", recipientInstanceId: "inst-b",
      recipientRegistrationGeneration: "g1",
      delivery: createTelegramBusFollowerDeliveryIdentity({
        kind: "leader.forwardMessage", recipientBindingKey: "manual:owner-b", sourceUpdateId: 45,
      }),
      preparedSources: scalarProof, message: scalarMessage, sentAtMs: 9000,
    });
    for (const bad of [
      [forwardProofSource(43, 0)],
      [forwardProofSource(43, 0), forwardProofSource(44, 1, "journal-b")],
      [forwardProofSource(44, 0), forwardProofSource(43, 1)],
      [{ ...forwardProofSource(43, 0), extra: true }, forwardProofSource(44, 1)],
    ]) assert.deepEqual(await forwarder.forwardMessage({ message: messages, ownership, ctx: undefined, preparedSources: bad }), {
      status: "terminal-rejected", failureClass: "source-proof-invalid",
      message: "Forwarded Telegram update source proof does not match its durable sources.",
      delivery: createTelegramBusFollowerDeliveryIdentity({
        kind: "leader.forwardMessage", recipientBindingKey: "manual:owner-b", sourceUpdateId: 43, albumSourceUpdateIds: [43, 44],
      }),
      sourceUpdateId: 43,
    });
    assert.equal(received.length, 2, "malformed proof never falls back to an unproved request");
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus contract rejects malformed envelopes", () => {
  assert.equal(parseTelegramBusEnvelope("not-json"), undefined);
  assert.equal(
    parseTelegramBusEnvelope(JSON.stringify({ kind: "unknown" })),
    undefined,
  );
  assert.equal(
    parseTelegramBusEnvelope(
      JSON.stringify({
        kind: "follower.register",
        requestId: "bad:1",
        registration: { instanceId: "inst", target: { chatId: "bad" } },
      }),
    ),
    undefined,
  );
});

for (const kind of ["artifact", "ordinary"] as const)
for (const change of ["heartbeat", "equal-register", "rename", "remove-readd", "overlap", "prune", "clear"] as const)
test(`Native registry lifetime is owned and nonrenewing (${kind}/${change})`, () => {
  const registry = createTelegramBusFollowerRegistry(), registration = { instanceId: "artifact", connectedAtMs: 1, registrationGeneration: "same", profileKey: "profile", target: { chatId: 7, threadId: 8 } };
  const first = registry.register(registration), incarnation = first.registrationIncarnation!;
  assert.match(incarnation, /^[a-f0-9]{48}$/u);
  const capture = kind === "artifact" ? registry.captureArtifactRegistration!(registration.instanceId, incarnation)! : registry.captureRegistration!(registration.instanceId, "same")!;
  assert.equal(registry.captureRegistration!(registration.instanceId, "foreign"), undefined);
  assert.equal(capture(), true);
  if (change === "heartbeat") registry.heartbeat(registration.instanceId, 5);
  else if (change === "equal-register") registry.register(registration);
  else if (change === "rename") registry.register({ ...registration, threadName: "new" });
  else if (change === "remove-readd") { registry.remove(registration.instanceId); registry.register(registration); }
  else if (change === "overlap") registry.register({ ...registration, instanceId: "other" });
  else if (change === "prune") registry.pruneStale(100, 5);
  else registry.clear();
  assert.equal(capture(), change === "heartbeat");
  if (change !== "heartbeat") { registry.register(registration); assert.equal(capture(), false); }
  else assert.equal(registry.get(registration.instanceId)?.registrationIncarnation, incarnation);
});

test("Artifact wire rejects noncanonical base64, keys and mismatched declared size without payload allocation", () => {
  const good = { version: 1, registrationIncarnation: "a".repeat(48), target: { chatId: 7, threadId: 8 }, fileName: "file", byteLength: 1, bytesBase64: "YQ==", expiresAt: Date.now() + 10000 };
  assert.ok(parseTelegramBusArtifactDocument([good]));
  for (const bad of [{ ...good, bytesBase64: "YR==" }, { ...good, bytesBase64: "YQ==\n" }, { ...good, bytesBase64: "AAAA" }, { ...good, byteLength: 2 }, { ...good, extra: true }, { ...good, fileName: "../path" }, { ...good, expiresAt: 1 }, { ...good, target: { chatId: 7, aggregate: true } }])
    assert.equal(parseTelegramBusArtifactDocument([bad]), undefined);
  const bytes = Buffer.alloc(1_048_576, 255);
  assert.ok(parseTelegramBusArtifactDocument([{ ...good, byteLength: bytes.length, bytesBase64: bytes.toString("base64") }]));
});

test("Bus follower registry registers, heartbeats, and prunes live instances", () => {
  const registry = createTelegramBusFollowerRegistry();

  assert.deepEqual(
    registry.register({
      instanceId: "inst-a",
      threadName: "alpha",
      target: { chatId: 1 },
      connectedAtMs: 1000,
    }),
    {
      instanceId: "inst-a",
      threadName: "alpha",
      target: { chatId: 1 },
      connectedAtMs: 1000,
      lastHeartbeatMs: 1000,
      registrationIncarnation: registry.get("inst-a")?.registrationIncarnation,
    },
  );
  registry.register({
    instanceId: "inst-b",
    threadName: "beta",
    target: { chatId: 2, threadId: 20 },
    connectedAtMs: 1500,
  });

  assert.equal(registry.heartbeat("missing", 2000), undefined);
  assert.equal(registry.heartbeat("inst-a", 1800)?.lastHeartbeatMs, 1800);
  assert.equal(registry.register({ instanceId: "inst-a", threadName: "alpha",
    target: { chatId: 1 }, registrationGeneration: "replacement", connectedAtMs: 2200,
  }).lastHeartbeatMs, 2200);
  assert.deepEqual(
    registry.list().map((follower) => follower.instanceId),
    ["inst-a", "inst-b"],
  );
  assert.deepEqual(
    registry.pruneStale(2500, 1000).map((follower) => follower.instanceId),
    ["inst-b"],
  );
  assert.deepEqual(
    registry.list().map((follower) => follower.instanceId),
    ["inst-a"],
  );
  assert.equal(registry.remove("inst-a"), true);
  registry.register({ instanceId: "inst-c", connectedAtMs: 4000 });
  registry.clear();
  assert.deepEqual(registry.list(), []);
});

test("Bus follower API authorizer delegates message ownership with follower identity", () => {
  const calls: string[] = [];
  const follower = {
    instanceId: "follower-a",
    connectedAtMs: 1,
    lastHeartbeatMs: 2,
    target: { chatId: 7, threadId: 11 },
  };
  const authorize = createTelegramFollowerApiCallAuthorizer({
    isMessageOwned({ chatId, messageId, follower: owner }) {
      calls.push(`${owner.instanceId}:${chatId}:${messageId}`);
      return true;
    },
  });

  assert.equal(
    authorize({
      follower,
      method: "call",
      args: [
        "editMessageText",
        { chat_id: 7, message_thread_id: 11, message_id: 9 },
      ],
    }),
    true,
  );
  assert.deepEqual(calls, ["follower-a:7:9"]);
});

test("Bus follower API allowlist permits scoped own-thread Rich media uploads", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 10, threadId: 42 },
  };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendVoice",
        { chat_id: 10, message_thread_id: 42 },
        "voice",
        "/tmp/voice.opus",
        "voice.opus",
      ],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendVoice",
        { chat_id: "10", message_thread_id: "42" },
        "voice",
        "/tmp/voice.opus",
        "voice.opus",
      ],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendAudio",
        { chat_id: 10, message_thread_id: 42 },
        "audio",
        "/tmp/audio.mp3",
        "audio.mp3",
      ],
    }),
    true,
  );
  const richMessage = JSON.stringify({
    markdown: "![](tg://photo?id=photo)",
    media: [
      {
        id: "photo",
        media: { type: "photo", media: "attach://photo_upload" },
      },
    ],
  });
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendRichMessage",
        {
          chat_id: "10",
          message_thread_id: "42",
          rich_message: richMessage,
        },
        "photo_upload",
        "/tmp/photo.jpg",
        "photo.jpg",
      ],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendRichMessage",
        {
          chat_id: "10",
          message_thread_id: "99",
          rich_message: richMessage,
        },
        "photo_upload",
        "/tmp/photo.jpg",
        "photo.jpg",
      ],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "callMultipart",
      args: [
        "sendVoice",
        { chat_id: 10 },
        "voice",
        "/tmp/voice.opus",
        "voice.opus",
      ],
    }),
    false,
  );
});

test("Bus follower API allowlist permits owned message markup/edit/delete operations", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["editMessageText", { chat_id: 100, message_id: 9, text: "Next" }],
      isMessageOwned: (chatId, messageId) => chatId === 100 && messageId === 9,
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "editMessageReplyMarkup",
        {
          chat_id: 100,
          message_id: 9,
          reply_markup: { inline_keyboard: [] },
        },
      ],
      isMessageOwned: (chatId, messageId) => chatId === 100 && messageId === 9,
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["deleteMessage", { chat_id: "100", message_id: "9" }],
      isMessageOwned: (chatId, messageId) => chatId === 100 && messageId === 9,
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["deleteMessage", { chat_id: 100, message_id: 10 }],
      isMessageOwned: () => false,
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["deleteMessage", { chat_id: 101, message_id: 9 }],
      isMessageOwned: () => true,
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["deleteMessage", { chat_id: 100 }],
    }),
    false,
  );
});

test("Bus follower API allowlist permits bot command registration", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "setMyCommands",
        { commands: [{ command: "start", description: "Start" }] },
      ],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["setMyCommands", { commands: [{ command: "start" }] }],
    }),
    false,
  );
});

test("Bus follower API allowlist permits own-chat typing and safe identity reads", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["getMe", {}],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["sendChatAction", { chat_id: 100, action: "typing" }],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["sendChatAction", { chat_id: 101, action: "typing" }],
    }),
    false,
  );
});

test("Bus follower API refuses All even with a retained aggregate marker", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  const marked = { chat_id: 100, text: "Aggregate", __piTelegramAggregateDelivery: true };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["sendMessage", marked],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["sendMessage", { chat_id: 100, text: "Unmarked" }],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "sendMessage",
        { chat_id: 101, text: "Wrong chat", __piTelegramAggregateDelivery: true },
      ],
    }),
    false,
  );
  assert.deepEqual(stripTelegramBusApiMetadata(marked), {
    chat_id: 100,
    text: "Aggregate",
  });
});

test("Bus follower API allowlist permits marked cross-target delivery only in the paired chat", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  const marked = markTelegramBusCrossTargetDelivery({
    chat_id: 100,
    message_thread_id: 99,
    rich_message: { markdown: "Cross-target" },
  });
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: ["sendRichMessage", marked],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "sendRichMessage",
        markTelegramBusCrossTargetDelivery({
          chat_id: 100,
          message_thread_id: 42,
        }),
      ],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "sendRichMessage",
        markTelegramBusCrossTargetDelivery({
          chat_id: 101,
          message_thread_id: 99,
        }),
      ],
    }),
    false,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "sendRichMessage",
        { chat_id: 100, message_thread_id: 99 },
      ],
    }),
    false,
  );
  assert.deepEqual(stripTelegramBusApiMetadata(marked), {
    chat_id: 100,
    message_thread_id: 99,
    rich_message: { markdown: "Cross-target" },
  });
});

test("Bus follower API allowlist permits scoped own-topic rename only", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "editForumTopic",
        { chat_id: 100, message_thread_id: 42, name: "Qname" },
      ],
    }),
    true,
  );
  assert.equal(
    isTelegramFollowerApiCallAllowed({
      follower,
      method: "call",
      args: [
        "editForumTopic",
        { chat_id: 100, message_thread_id: 99, name: "Wrong" },
      ],
    }),
    false,
  );
});

test("Bus follower API allowlist permits scoped own-topic cleanup only", () => {
  const follower = {
    instanceId: "inst-a",
    connectedAtMs: 1000,
    lastHeartbeatMs: 1000,
    target: { chatId: 100, threadId: 42 },
  };
  for (const methodName of ["closeForumTopic", "deleteForumTopic"]) {
    assert.equal(
      isTelegramFollowerApiCallAllowed({
        follower,
        method: "call",
        args: [methodName, { chat_id: 100, message_thread_id: 42 }],
      }),
      true,
    );
    assert.equal(
      isTelegramFollowerApiCallAllowed({
        follower,
        method: "call",
        args: [methodName, { chat_id: 100, message_thread_id: 99 }],
      }),
      false,
    );
  }
});

for (const drainRequestsOnStop of [false, true])
  test(`Bus stop closes the caller before ${drainRequestsOnStop ? "joining Worker" : "detaching ordinary"} handlers`, { timeout: 5000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pt-drain-"));
    const socketPath = join(dir, "bus.sock");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let completed = false;
    const server = createTelegramBusLocalServer({ socketPath, drainRequestsOnStop,
      async handleEnvelope(request) {
        entered.resolve();
        await release.promise;
        completed = true;
        return { kind: "bus.ack", requestId: request.requestId, ok: true };
      },
    });
    try {
      await server.start();
      const response = sendTelegramBusLocalEnvelope({ socketPath, timeoutMs: 2000,
        envelope: { kind: "bus.probe", requestId: "held" } }).catch(() => undefined);
      await entered.promise;
      let stopped = 0;
      const stop = server.stop().then(() => stopped++), concurrent = server.stop().then(() => stopped++);
      assert.equal(await response, undefined);
      if (drainRequestsOnStop) {
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(stopped, 0, "Neither stop can acknowledge drain while the handler is held");
      } else await Promise.all([stop, concurrent]);
      assert.equal(completed, false);
      release.resolve();
      await Promise.all([stop, concurrent]);
      assert.equal(completed, true);
    } finally {
      release.resolve();
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

test("Bus transport probe reports reachable and unreachable endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-probe-"));
  const socketPath = join(dir, "bus.sock");
  const endpoint = resolveTelegramBusSocketPath(socketPath);
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: () => ({ kind: "bus.ack", requestId: "probe", ok: true }),
  });
  try {
    const missing = await probeTelegramBusEndpoint({
      endpoint,
      timeoutMs: 50,
    });
    assert.equal(missing.reachable, false);
    assert.equal(missing.transport, getTelegramBusTransportKind(endpoint));
    await server.start();
    const reachable = await probeTelegramBusEndpoint({
      endpoint,
      timeoutMs: 50,
    });
    assert.deepEqual(reachable, {
      endpoint,
      transport: getTelegramBusTransportKind(endpoint),
      reachable: true,
    });
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader probe classifies responsive, silent, refused and missing endpoints", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-leader-probe-"));
  const probe = (name: string, timeoutMs = 200) =>
    probeTelegramBusLeader({ socketPath: join(dir, name), secret: "secret", timeoutMs });
  const leader = createTelegramBusLocalServer({
    socketPath: join(dir, "leader.sock"),
    handleEnvelope: (envelope) => ({ kind: "bus.ack", requestId: envelope.requestId, ok: envelope.kind === "bus.probe" }),
  });
  // An older leader answers the unknown kind with a parse-failure ack, which still proves its event loop runs.
  const accepted: import("node:net").Socket[] = [];
  const older = createServer((socket) => {
    accepted.push(socket);
    socket.once("data", () => socket.end('{"kind":"bus.ack","requestId":"invalid","ok":false}\n'));
  });
  const silent = createServer((socket) => { accepted.push(socket); });
  const listen = (server: ReturnType<typeof createServer>, name: string) =>
    new Promise<void>((resolve) => server.listen(join(dir, name), resolve));
  try {
    await leader.start();
    await listen(older, "older.sock");
    await listen(silent, "silent.sock");
    // A dead leader leaves its socket inode behind: keep a hard link while the listener closes.
    const departed = createServer(() => undefined);
    await listen(departed, "departed.sock");
    linkSync(join(dir, "departed.sock"), join(dir, "refused.sock"));
    await new Promise((resolve) => departed.close(resolve));
    assert.equal(await probe("leader.sock"), "responsive");
    assert.equal(await probe("older.sock"), "responsive");
    assert.equal(await probe("silent.sock"), "silent");
    assert.equal(await probe("refused.sock"), "unreachable");
    assert.equal(await probe("missing.sock"), "unknown", "A missing endpoint during Worker startup is not takeover proof");
  } finally {
    await leader.stop();
    for (const socket of accepted) socket.destroy();
    await new Promise((resolve) => older.close(resolve));
    await new Promise((resolve) => silent.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Leader unresponsiveness proof needs a silent window or a confirmed unreachable endpoint for one owner", async () => {
  const run = async (results: string[], sameOwner = () => true) => {
    const observed = [...results];
    const sleeps: number[] = [];
    const proven = await proveTelegramBusLeaderUnresponsive({
      probe: async () => observed.shift() as never,
      isSameOwner: sameOwner,
      sleep: async (ms) => { sleeps.push(ms); },
      windowMs: 8000,
    });
    return { proven, sleeps, probes: results.length - observed.length };
  };
  assert.deepEqual(await run(["silent"]), { proven: true, sleeps: [], probes: 1 });
  assert.deepEqual(await run(["responsive"]), { proven: false, sleeps: [], probes: 1 });
  assert.deepEqual(await run(["unknown"]), { proven: false, sleeps: [], probes: 1 });
  assert.deepEqual(await run(["unreachable", "responsive"]), { proven: false, sleeps: [8000], probes: 2 },
    "A just-started leader binds its endpoint within the confirmation window");
  assert.deepEqual(await run(["unreachable", "unreachable"]), { proven: true, sleeps: [8000], probes: 2 });
  assert.deepEqual(await run(["unreachable", "silent"]), { proven: true, sleeps: [8000], probes: 2 });
  assert.deepEqual(await run(["silent"], () => false), { proven: false, sleeps: [], probes: 1 });
  assert.deepEqual(await run(["unreachable", "unreachable"], () => false), { proven: false, sleeps: [8000], probes: 1 },
    "An owner change during the window voids the proof before probing again");
});

test("Bus local server roundtrips through a bounded long-path fallback", { skip: process.platform === "win32" }, async () => {
  const socketPath = join(
    tmpdir(),
    "pi-telegram-very-long-endpoint-segment".repeat(4),
    "bus.sock",
  );
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
    }),
  });
  try {
    await server.start();
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "long-path",
        instanceId: "follower-a",
        sentAtMs: 1000,
      },
    });
    assert.equal(response?.kind, "bus.ack");
  } finally {
    await server.stop();
  }
});

test("Bus local server resolves the active profile endpoint on each start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-profile-switch-"));
  let profileName = "work";
  const getSocketPath = () =>
    getTelegramBusSocketPath(dir, process.platform, profileName);
  const server = createTelegramBusLocalServer({
    socketPath: getSocketPath,
    handleEnvelope: () => ({ kind: "bus.ack", requestId: "profile", ok: true }),
  });
  const workSocketPath = getSocketPath();
  const resolvedWorkSocketPath = resolveTelegramBusSocketPath(workSocketPath);
  try {
    await server.start();
    assert.equal(
      (await probeTelegramBusEndpoint({ endpoint: resolvedWorkSocketPath })).reachable,
      true,
    );
    await server.stop();
    assert.equal(
      (await probeTelegramBusEndpoint({ endpoint: resolvedWorkSocketPath })).reachable,
      false,
    );

    profileName = "personal";
    const personalSocketPath = getSocketPath();
    const resolvedPersonalSocketPath =
      resolveTelegramBusSocketPath(personalSocketPath);
    await server.start();
    assert.notEqual(personalSocketPath, workSocketPath);
    assert.equal(
      (await probeTelegramBusEndpoint({ endpoint: resolvedPersonalSocketPath })).reachable,
      true,
    );
    assert.equal(
      (await probeTelegramBusEndpoint({ endpoint: resolvedWorkSocketPath })).reachable,
      false,
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Old bus server stop cannot invalidate a replacement endpoint generation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-generation-"));
  const socketPath = join(dir, "bus.sock");
  const first = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: false,
      message: "first",
    }),
  });
  const replacement = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
      message: "replacement",
    }),
  });
  try {
    await first.start();
    await replacement.start();
    await first.stop();

    assert.equal(
      (
        await probeTelegramBusEndpoint({
          endpoint: resolveTelegramBusSocketPath(socketPath),
          timeoutMs: 50,
        })
      ).reachable,
      true,
    );
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "replacement-generation",
        instanceId: "follower-a",
        sentAtMs: 2000,
      },
    });
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "replacement-generation",
      ok: true,
      message: "replacement",
    });
  } finally {
    await first.stop();
    await replacement.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const artifact of ["source", "compiled"] as const)
for (const boundary of ["stop", "restart", "replacement", "join", "commit-wait", "commit-stop", "commit-caught-loss", "provider"] as const)
test(`Native server startup retains its original publication lifetime (${artifact}/${boundary})`, async () => {
  const Model = artifact === "source" ? { createTelegramBusLocalServer, resolveTelegramBusSocketPath, sendTelegramBusLocalEnvelope }
    : await import("../dist/lib/bus.js");
  const dir = mkdtempSync(join(tmpdir(), "pt-server-start-")), socketPath = join(dir, "bus.sock"), endpoint = Model.resolveTelegramBusSocketPath(socketPath);
  let ready!: () => void, release!: () => void, armed = true, secondSettled = false, stopping: Promise<void> | undefined, locator = socketPath;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { ready = resolve; });
  const server = Model.createTelegramBusLocalServer({ socketPath: () => locator,
    async beforeEndpointPublication() { if (armed && boundary !== "commit-wait") { ready(); await gate; } },
    ...(boundary === "commit-wait" ? { async commitEndpointPublication(commit: () => void) {
      ready(); await gate; commit(); return true;
    } } : {}),
    ...(["commit-stop", "commit-caught-loss"].includes(boundary) ? { commitEndpointPublication(commit: () => void) {
      if (armed) stopping = server.stop();
      if (boundary === "commit-caught-loss") { try { commit(); } catch { /* The producer catches original authority loss. */ } } else commit();
      return true;
    } } : {}),
    handleEnvelope: request => ({ kind: "bus.ack", requestId: request.requestId, ok: true, message: "original" }),
  });
  const replacement = Model.createTelegramBusLocalServer({ socketPath, handleEnvelope: request => ({ kind: "bus.ack", requestId: request.requestId, ok: true, message: "replacement" }) });
  const pending = server.start().then(() => ({ ok: true as const }), error => ({ error }));
  let second: Promise<void> | undefined, targetBefore: string | undefined;
  try {
    await entered;
    if (boundary === "join") {
      second = server.start().finally(() => { secondSettled = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(secondSettled, false, "A concurrent start must join actual endpoint publication, not the merely allocated server handle");
    }
    if (boundary === "stop" || boundary === "restart" || boundary === "commit-wait") await server.stop();
    if (boundary === "provider") locator = join(dir, "replacement-source.sock");
    if (boundary === "restart") { armed = false; await server.start(); }
    if (boundary === "replacement") await replacement.start();
    if (["restart", "replacement"].includes(boundary) && getTelegramBusTransportKind(endpoint) === "socket") targetBefore = readlinkSync(endpoint);
    release();
    const result = await pending;
    await second; await stopping;
    if (boundary === "join") assert.deepEqual(result, { ok: true });
    else assert.ok("error" in result && result.error instanceof Error, "A stopped start cannot publish success after its original generation ended");
    if (["stop", "commit-wait", "commit-stop", "commit-caught-loss", "provider"].includes(boundary)) {
      assert.equal((await probeTelegramBusEndpoint({ endpoint, timeoutMs: 50 })).reachable, false);
      if (getTelegramBusTransportKind(endpoint) === "socket") assert.throws(() => lstatSync(endpoint), { code: "ENOENT" }, "No late dangling endpoint may be published by the stopped start");
    } else {
      if (targetBefore) assert.equal(readlinkSync(endpoint), targetBefore, "Late startup cannot replace a successor's exact endpoint generation");
      const response = await Model.sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.heartbeat", requestId: "live-generation", instanceId: "fixture", sentAtMs: 0 } });
      assert.equal(response?.kind === "bus.ack" && response.message, boundary === "replacement" ? "replacement" : "original");
    }
  } finally { release(); await pending; await second; await stopping; await server.stop(); await replacement.stop(); rmSync(dir, { recursive: true, force: true }); }
});

for (const artifact of ["source", "compiled"] as const)
for (const outcome of ["loss", "ready", "join"] as const)
test(`Original native startup guard does not become receiver lifetime (${artifact}/${outcome})`, async () => {
  const Model = artifact === "source" ? { createTelegramBusLocalServer, sendTelegramBusLocalEnvelope } : await import("../dist/lib/bus.js");
  const dir = mkdtempSync(join(tmpdir(), "pt-start-guard-")), socketPath = join(dir, "bus.sock");
  let release!: () => void, entered!: () => void, current = true, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const server = Model.createTelegramBusLocalServer({ socketPath, beforeEndpointPublication: async () => { entered(); await gate; },
    handleEnvelope: request => ({ kind: "bus.ack", requestId: request.requestId, ok: true }) });
  const guard = () => { calls++; if (!current) throw new Error("Original startup authority ended"); };
  const pending = server.start(guard).then(() => undefined, error => error);
  let joined: Promise<unknown> | undefined;
  try {
    await ready;
    if (outcome === "join") joined = server.start(() => { throw new Error("Joining caller ended"); }).then(() => undefined, error => error);
    if (outcome === "loss") current = false;
    release();
    const result = await pending;
    if (outcome === "loss") { assert.match(result?.message ?? "", /Original startup authority ended/); return; }
    assert.equal(result, undefined);
    if (joined) { const result = await joined; assert.ok(result instanceof Error); assert.match(result.message, /Joining caller ended/); }
    current = false;
    await assert.rejects(server.start(guard), /Original startup authority ended/);
    const beforeRequest = calls;
    const response = await Model.sendTelegramBusLocalEnvelope({ socketPath, envelope: { kind: "follower.heartbeat", requestId: "independent-ready", instanceId: "fixture", sentAtMs: 0 } });
    assert.ok(response?.kind === "bus.ack" && response.ok);
    assert.equal(calls, beforeRequest, "Inbound receiver authority is independent of the ended startup caller");
  } finally { release(); await pending; await joined; await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

for (const artifact of ["source", "compiled"] as const)
for (const outcome of ["released", "stopped", "replacement", "revoked", "busy"] as const)
test(`Bus startup waits for occupied native endpoint (${artifact}/${outcome})`, { timeout: 10000 }, async () => {
  const Model = artifact === "source" ? { createTelegramBusLocalServer, resolveTelegramBusSocketPath, sendTelegramBusLocalEnvelope } : await import("../dist/lib/bus.js");
  const dir = mkdtempSync(join(tmpdir(), "pt-endpoint-drain-")), socketPath = join(dir, "bus.sock"), endpoint = Model.resolveTelegramBusSocketPath(socketPath);
  let entered!: () => void, commits = 0, current = true, settled = false;
  const probed = new Promise<void>(resolve => { entered = resolve; });
  const original = createServer(socket => { entered(); socket.end(); });
  await new Promise<void>((resolve, reject) => { original.once("error", reject); original.listen(endpoint, resolve); });
  const server = Model.createTelegramBusLocalServer({ socketPath,
    commitEndpointPublication(commit) { commits++; assert.equal(original.listening, false, "An occupied native listener cannot grant publication"); commit(); return true; },
    handleEnvelope: request => ({ kind: "bus.ack", requestId: request.requestId, ok: true, message: "original-start" }),
  });
  const replacement = Model.createTelegramBusLocalServer({ socketPath,
    handleEnvelope: request => ({ kind: "bus.ack", requestId: request.requestId, ok: true, message: "replacement" }),
  });
  const pending = server.start(() => { if (!current) throw new Error("Original occupied-endpoint caller ended"); })
    .then(() => ({ ok: true as const }), error => ({ error })).finally(() => { settled = true; });
  const retireOriginal = async () => { if (original.listening) await new Promise<void>(resolve => original.close(() => resolve())); };
  try {
    await Promise.race([probed, pending.then(result => {
      if ("error" in result) throw result.error;
      throw new Error("Startup settled before observing the live original endpoint");
    })]);
    await new Promise<void>(resolve => setTimeout(resolve, 60));
    assert.equal(settled, false); assert.equal(commits, 0); assert.equal(original.listening, true);
    if (outcome === "stopped" || outcome === "replacement") await server.stop();
    if (outcome === "revoked") current = false;
    if (outcome !== "busy") await retireOriginal();
    if (outcome === "replacement") await replacement.start();
    const result = await pending;
    if (outcome === "released") { assert.deepEqual(result, { ok: true }); assert.equal(commits, 1); }
    else {
      assert.ok("error" in result && result.error instanceof Error);
      assert.equal(commits, 0, "A canceled, revoked or still-occupied start cannot consult publication authority");
      assert.match(result.error.message, outcome === "busy" ? /Timed out waiting for (legacy|previous) Telegram bus endpoint/ : outcome === "revoked" ? /Original occupied-endpoint caller ended/ : /cancelled or superseded/);
    }
    if (outcome === "released" || outcome === "replacement") {
      const response = await Model.sendTelegramBusLocalEnvelope({ socketPath,
        envelope: { kind: "follower.heartbeat", requestId: "after-actual-listener-close", instanceId: "fixture", sentAtMs: 0 } });
      assert.ok(response?.kind === "bus.ack" && response.ok);
      assert.equal(response.message, outcome === "replacement" ? "replacement" : "original-start");
    }
    if (outcome === "busy") assert.equal((await probeTelegramBusEndpoint({ endpoint, timeoutMs: 50 })).reachable, true, "Refusal cannot remove the original listener");
  } finally { current = false; await server.stop(); await pending; await replacement.stop(); await retireOriginal(); rmSync(dir, { recursive: true, force: true }); }
});

test("A fresh election still waits for the previous listener after a cancelled takeover", { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-election-"));
  const endpoint = resolveTelegramBusSocketPath(join(dir, "bus.sock"));
  const listener = process.platform === "win32" ? endpoint : join(dir, "generation.sock");
  let probes = 0;
  const server = createServer(socket => {
    socket.end();
    if (++probes === 2) server.close();
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(listener, resolve); });
    if (endpoint !== listener) symlinkSync(basename(listener), endpoint);
    await assert.rejects(waitForTelegramBusListenerClose(endpoint, () => {
      if (probes) throw new Error("superseded");
    }, "election"), /superseded/);
    assert.ok(server.listening);
    await waitForTelegramBusListenerClose(endpoint, () => {}, "election");
    assert.equal(server.listening, false);
    assert.equal(probes, 2);
  } finally { if (server.listening) server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Stale bus server cannot publish over a replacement endpoint generation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-publish-fence-"));
  const socketPath = join(dir, "bus.sock");
  let commitCalls = 0;
  let releasePublication: (() => void) | undefined;
  let signalPublicationReady: (() => void) | undefined;
  const publicationReady = new Promise<void>((resolve) => {
    signalPublicationReady = resolve;
  });
  const publicationRelease = new Promise<void>((resolve) => {
    releasePublication = resolve;
  });
  const stale = createTelegramBusLocalServer({
    socketPath,
    beforeEndpointPublication: async () => {
      signalPublicationReady?.();
      await publicationRelease;
    },
    commitEndpointPublication: () => { commitCalls++; return false; },
    handleEnvelope: () => undefined,
  });
  const replacement = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
      message: "replacement",
    }),
  });
  try {
    const staleStart = stale.start();
    await publicationReady;
    await replacement.start();
    // Unix has already registered its listener here; a pending Windows pipe has not entered the active-server map.
    await stale.stop();
    releasePublication?.();
    await assert.rejects(staleStart, /cancelled or superseded/);
    assert.equal(commitCalls, 0, "A stopped startup cannot even consult a fresh publication grant");

    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "replacement-after-stale-publication",
        instanceId: "follower-a",
        sentAtMs: 2000,
      },
    });
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "replacement-after-stale-publication",
      ok: true,
      message: "replacement",
    });
  } finally {
    releasePublication?.();
    await stale.stop();
    await replacement.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local server rebinds an externally unlinked Unix endpoint", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-rebind-"));
  const socketPath = join(dir, "bus.sock");
  const phases: string[] = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: () => ({ kind: "bus.ack", requestId: "rebind", ok: true }),
    recordTransportEvent: (phase) => phases.push(phase),
  });
  try {
    await server.start();
    const resolvedSocketPath = resolveTelegramBusSocketPath(socketPath);
    unlinkSync(resolvedSocketPath);
    assert.equal(existsSync(resolvedSocketPath), false);

    assert.equal(await server.ensureEndpoint(), true);
    assert.equal(existsSync(resolvedSocketPath), true);
    assert.equal(await server.ensureEndpoint(), false);
    assert.deepEqual(
      phases.filter((phase) => phase.includes("endpoint")),
      ["server-endpoint-missing", "server-endpoint-recovered"],
    );
    assert.equal(
      (
        await probeTelegramBusEndpoint({
          endpoint: resolvedSocketPath,
          timeoutMs: 50,
        })
      ).reachable,
      true,
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local client transport events include request diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-client-events-"));
  const socketPath = join(dir, "missing.sock");
  const events: Array<{ phase: string; details: Record<string, unknown> }> = [];
  try {
    await assert.rejects(
      sendTelegramBusLocalEnvelope({
        socketPath,
        envelope: {
          kind: "follower.heartbeat",
          requestId: "inst-a:events",
          instanceId: "inst-a",
          sentAtMs: 2000,
        },
        recordTransportEvent: (phase, details) =>
          events.push({ phase, details }),
      }),
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].phase, "client-failed");
    assert.equal(events[0].details.envelopeKind, "follower.heartbeat");
    assert.equal(events[0].details.requestId, "inst-a:events");
    assert.equal(
      events[0].details.transport,
      getTelegramBusTransportKind(resolveTelegramBusSocketPath(socketPath)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local client logs the first failure and the outcome, not every retry attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-client-retry-log-"));
  const socketPath = join(dir, "bus.sock");
  const envelope = { kind: "follower.heartbeat" as const, requestId: "inst-a:retry-log", instanceId: "inst-a", sentAtMs: 2000 };
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (request) => ({ kind: "bus.ack", requestId: request.requestId, ok: true }),
  });
  try {
    const failed: string[] = [];
    await assert.rejects(sendTelegramBusLocalEnvelope({ socketPath, envelope, retry: { attempts: 6, delayMs: 1 },
      recordTransportEvent: (phase, details) => failed.push(`${phase}:${details.attempt}`) }));
    assert.deepEqual(failed, ["client-failed:1", "client-retry:1", "client-failed:6"]);
    const recovered: string[] = [];
    setTimeout(() => void server.start(), 30);
    await sendTelegramBusLocalEnvelope({ socketPath, envelope, retry: { attempts: 200, delayMs: 5 },
      recordTransportEvent: (phase, details) => recovered.push(`${phase}:${details.attempt}`) });
    assert.deepEqual(recovered.slice(0, 2), ["client-failed:1", "client-retry:1"]);
    assert.equal(recovered.length, 3);
    assert.match(recovered[2]!, /^client-recovered:\d+$/);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const outcome of ["connect", "deadline", "scope", "lost-ack", "negative", "long-ack", "before-write-expired", "forged-connect", "scope-marker", "logging"] as const)
test(`Connection readiness consumes native pre-issuance proof only (${outcome})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pt-connect-ready-")), socketPath = join(dir, "bus.sock");
  let now = 0, waits = 0, issued = 0, received = 0, current = true;
  const server = createTelegramBusLocalServer({ socketPath, async handleEnvelope(request) {
    received++;
    if (outcome === "lost-ack") return undefined;
    if (outcome === "long-ack") { now = 2000; await new Promise(resolve => setTimeout(resolve, 20)); }
    return { kind: "bus.ack", requestId: request.requestId, ok: outcome !== "negative" };
  } });
  try {
    if (!["connect", "deadline", "scope", "forged-connect", "logging"].includes(outcome)) await server.start();
    const pending = sendTelegramBusLocalEnvelope({ socketPath,
      envelope: { kind: "follower.register", requestId: "original", registration: { instanceId: "fixture", connectedAtMs: 0 } },
      timeoutMs: outcome === "lost-ack" ? 10 : 100,
      retry: { attempts: 2, delayMs: 1 },
      recordTransportEvent() { if (outcome === "logging") throw new Error("Fixture logger failed"); },
      assertAuthority() { if (!current) throw new Error("Original scope lost"); },
      onRequestIssued() { issued++; if (outcome === "before-write-expired") now = 1000; if (outcome === "scope-marker") current = false; },
      connectionReadiness: {
        remainingMs: () => { if (outcome === "forged-connect") throw Object.assign(new Error("Forged connection failure"), { code: "ENOENT", syscall: "connect" }); return 1000 - now; },
        async wait() {
          waits++; now += 10;
          if (outcome === "forged-connect") assert.fail("A copied errno cannot certify native pre-issuance");
          if (outcome === "deadline") return false;
          if (outcome === "scope") { current = false; return true; }
          if (waits === 3) await server.start();
          return true;
        },
      },
    });
    if (["deadline", "scope", "lost-ack", "before-write-expired", "forged-connect", "scope-marker"].includes(outcome))
      await assert.rejects(pending, error => error instanceof Error &&
        (["scope", "scope-marker"].includes(outcome) ? /authority/.test(error.message) : outcome === "lost-ack" ? /Timed out/.test(error.message) : outcome === "forged-connect" ? /Forged/.test(error.message) : /readiness/.test(error.message)));
    else {
      const result = await pending;
      assert.ok(result?.kind === "bus.ack"); assert.equal(result.ok, outcome !== "negative");
    }
    assert.equal(issued, ["deadline", "scope", "forged-connect"].includes(outcome) ? 0 : 1);
    assert.equal(received, ["deadline", "scope", "before-write-expired", "forged-connect", "scope-marker"].includes(outcome) ? 0 : 1);
    assert.equal(waits, outcome === "connect" || outcome === "logging" ? 3 : outcome === "deadline" || outcome === "scope" ? 1 : 0,
      "Only proven unissued native connect failures may consume another observation");
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("Bus local client classifies response timeouts as transport timeouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-client-timeout-"));
  const socketPath = join(dir, "bus.sock");
  const events: Array<{ phase: string; details: Record<string, unknown> }> = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: () => undefined,
  });
  try {
    await server.start();
    await assert.rejects(
      sendTelegramBusLocalEnvelope({
        socketPath,
        timeoutMs: 5,
        envelope: {
          kind: "follower.heartbeat",
          requestId: "inst-a:timeout",
          instanceId: "inst-a",
          sentAtMs: 2000,
        },
        recordTransportEvent: (phase, details) =>
          events.push({ phase, details }),
      }),
    );
    assert.equal(events[0].phase, "client-failed");
    assert.equal(events[0].details.code, "ETIMEDOUT");
    assert.equal(events[0].details.kind, "timeout");
    assert.equal(events[0].details.retryable, true);
    assert.equal(events[0].details.requestId, "inst-a:timeout");
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local client accepts a buffered response after its event loop resumes past the deadline", { timeout: 2_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-client-stall-"));
  const socketPath = process.platform === "win32"
    ? getTelegramBusFollowerEndpoint({
        agentDir: dir,
        platform: process.platform,
        instanceId: "stall-test",
      })
    : resolveTelegramBusSocketPath(join(dir, "bus.sock"));
  const responseTimeoutMs = 100;
  const stall = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(
    `
      import { createServer } from "node:net";
      import { parentPort, workerData } from "node:worker_threads";

      const { stall, timeoutMs } = workerData;
      const server = createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => {
          buffer += chunk;
          const newlineIndex = buffer.indexOf("\\n");
          if (newlineIndex < 0) return;
          const envelope = JSON.parse(buffer.slice(0, newlineIndex));
          Atomics.wait(stall, 0, 0, timeoutMs);
          if (Atomics.load(stall, 0) !== 1) return;
          // A named pipe's EOF can wait for the reader. Observe the ACK write separately.
          socket.write(JSON.stringify({
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: true,
          }) + "\\n", (error) => {
            if (!error) Atomics.compareExchange(stall, 1, 0, 1);
            socket.end(() => server.close(() => parentPort.close()));
          });
        });
      });
      server.listen(workerData.socketPath, () => parentPort.postMessage("ready"));
    `,
    { eval: true, workerData: { socketPath, stall, timeoutMs: responseTimeoutMs } },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once("message", (message) => {
        if (message === "ready") resolve();
        else reject(new Error(`Unexpected worker message: ${String(message)}`));
      });
      worker.once("error", reject);
    });
    let wroteDuringStall = false;
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      timeoutMs: responseTimeoutMs,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "inst-a:stalled-event-loop",
        instanceId: "inst-a",
        sentAtMs: 2000,
      },
      onRequestIssued() {
        // Enter the stall after the native request write, without depending on a worker
        // timer or servicing a parent message first. Close the witness before returning to I/O.
        queueMicrotask(() => {
          Atomics.store(stall, 0, 1);
          Atomics.notify(stall, 0);
          Atomics.wait(stall, 2, 0, 150);
          wroteDuringStall = Atomics.exchange(stall, 1, 2) === 1;
        });
      },
    }).finally(() => assert.ok(wroteDuringStall, "The peer must complete the native ACK write during the client stall"));
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "inst-a:stalled-event-loop",
      ok: true,
      message: undefined,
    });
  } finally {
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local server memoizes completed and in-flight request results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-ledger-"));
  const socketPath = join(dir, "bus.sock");
  let executions = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createTelegramBusLocalServer({
    socketPath,
    async handleEnvelope(envelope) {
      executions += 1;
      await gate;
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        result: { executions },
      };
    },
  });
  try {
    await server.start();
    const envelope = {
      kind: "follower.heartbeat" as const,
      requestId: "follower-a:ledger:1",
      instanceId: "follower-a",
      sentAtMs: 1000,
    };
    const first = sendTelegramBusLocalEnvelope({ socketPath, envelope });
    const duplicate = sendTelegramBusLocalEnvelope({ socketPath, envelope });
    const deadline = Date.now() + 1000;
    while (executions === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(executions, 1);
    release?.();
    const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
    const replayResult = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope,
    });
    assert.deepEqual(firstResult, duplicateResult);
    assert.deepEqual(replayResult, firstResult);
    assert.equal(executions, 1);
  } finally {
    release?.();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus retry returns the memoized result after the first acknowledgement is lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-ledger-ack-loss-"));
  const socketPath = join(dir, "bus.sock");
  let executions = 0;
  let dropped = false;
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope(envelope) {
      executions += 1;
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        result: { message_id: 77 },
      };
    },
    shouldDropResponse() {
      if (dropped) return false;
      dropped = true;
      return true;
    },
  });
  try {
    await server.start();
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      timeoutMs: 10,
      retry: { attempts: 2, delayMs: 0 },
      envelope: {
        kind: "follower.callApi",
        requestId: "follower-a:send:1",
        instanceId: "follower-a",
        method: "call",
        args: ["sendMessage", { chat_id: 1, text: "hello" }],
        sentAtMs: 1000,
      },
    });
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "follower-a:send:1",
      ok: true,
      message: undefined,
      result: { message_id: 77 },
    });
    assert.equal(executions, 1);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local server rejects request-id reuse with a changed payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-ledger-collision-"));
  const socketPath = join(dir, "bus.sock");
  let executions = 0;
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope(envelope) {
      executions += 1;
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
      };
    },
  });
  try {
    await server.start();
    const first = {
      kind: "follower.heartbeat" as const,
      requestId: "follower-a:collision:1",
      instanceId: "follower-a",
      sentAtMs: 1000,
    };
    await sendTelegramBusLocalEnvelope({ socketPath, envelope: first });
    const collision = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: { ...first, sentAtMs: 1001 },
    });
    assert.equal(executions, 1);
    assert.deepEqual(collision, {
      kind: "bus.ack",
      requestId: first.requestId,
      ok: false,
      message: "Telegram bus request id was reused with a different payload.",
      error: { code: "request-id-collision" },
    });
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local IPC server reports handler failures as protocol acks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-handler-failure-"));
  const socketPath = join(dir, "bus.sock");
  const events: Array<{ phase: string; details: Record<string, unknown> }> = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: () => {
      throw new Error("boom");
    },
    recordTransportEvent: (phase, details) => events.push({ phase, details }),
  });
  try {
    await server.start();
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "inst-a:failed-handler",
        instanceId: "inst-a",
        sentAtMs: 2000,
      },
    });
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "inst-a:failed-handler",
      ok: false,
      message: "Telegram bus handler failed.",
    });
    const failure = events.find(
      (event) => event.phase === "server-handler-failed",
    );
    assert.equal(failure?.details.envelopeKind, "follower.heartbeat");
    assert.equal(failure?.details.requestId, "inst-a:failed-handler");
    assert.equal(
      failure?.details.transport,
      getTelegramBusTransportKind(resolveTelegramBusSocketPath(socketPath)),
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus local IPC server handles request/response envelopes over a private Unix socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-"));
  const socketPath = join(dir, "bus.sock");
  const received: string[] = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => {
      received.push(envelope.kind);
      return { kind: "bus.ack", requestId: envelope.requestId, ok: true };
    },
  });
  try {
    await server.start();
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(socketPath).mode & 0o777, 0o600);
    }
    const response = await sendTelegramBusLocalEnvelope({
      socketPath,
      envelope: {
        kind: "follower.heartbeat",
        requestId: "inst-a:2",
        instanceId: "inst-a",
        sentAtMs: 2000,
      },
    });
    assert.deepEqual(response, {
      kind: "bus.ack",
      requestId: "inst-a:2",
      ok: true,
      message: undefined,
    });
    assert.deepEqual(received, ["follower.heartbeat"]);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "Bus local IPC server roundtrips over a Windows named pipe",
  { skip: process.platform !== "win32" },
  async () => {
    const socketPath = getTelegramBusSocketPath(
      join(tmpdir(), `pi-telegram-bus-win-${process.pid}`),
      "win32",
    );
    const received: string[] = [];
    const server = createTelegramBusLocalServer({
      socketPath,
      handleEnvelope: (envelope) => {
        received.push(envelope.kind);
        return { kind: "bus.ack", requestId: envelope.requestId, ok: true };
      },
    });
    try {
      await server.start();
      const response = await sendTelegramBusLocalEnvelope({
        socketPath,
        envelope: {
          kind: "follower.heartbeat",
          requestId: "inst-a:win",
          instanceId: "inst-a",
          sentAtMs: 2000,
        },
      });
      assert.deepEqual(response, {
        kind: "bus.ack",
        requestId: "inst-a:win",
        ok: true,
        message: undefined,
      });
      assert.deepEqual(received, ["follower.heartbeat"]);
    } finally {
      await server.stop();
    }
  },
);

test("Bus foreign-owned update forwarder sends routed update envelopes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-forwarder-"));
  const socketPath = join(dir, "bus.sock");
  const received: unknown[] = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => {
      received.push(envelope);
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        ...("delivery" in envelope && envelope.delivery
          ? {
              result: {
                deliveryId: envelope.delivery.deliveryId,
                sourceUpdateId: envelope.delivery.sourceUpdateId,
              },
            }
          : {}),
      };
    },
  });
  let sequence = 0;
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => `leader:${++sequence}`,
    getNowMs: () => 9000,
  });
  const expectedDelivery = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-b",
    sourceUpdateId: 44,
  });
  try {
    await server.start();
    assert.deepEqual(
      await forwarder.forwardCallback({
        query: { id: "cb-1" },
        ownership: { instanceId: "inst-b" },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "source-update-identity-missing",
        message: "Forwarded Telegram update has no durable source identity.",
      },
    );
    assert.deepEqual(
      await forwarder.forwardReaction({
        reactionUpdate: { message_id: 7 },
        ownership: { instanceId: "inst-b" },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "source-update-identity-missing",
        message: "Forwarded Telegram update has no durable source identity.",
      },
    );
    const generationlessDelivery =
      createTelegramBusFollowerDeliveryIdentity({
        kind: "leader.forwardMessage",
        recipientBindingKey: "manual:owner-b",
        sourceUpdateId: 43,
      });
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 7, pi_telegram_source_update_id: 43 },
        ownership: {
          instanceId: "inst-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      {
        status: "retryable",
        failureClass: "recipient-generation-missing",
        message: "Forwarded Telegram update has no live recipient generation.",
        delivery: generationlessDelivery,
      },
    );
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 7, pi_telegram_source_update_id: 43 },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
        },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "recipient-binding-missing",
        message: "Forwarded Telegram update has no stable recipient binding.",
        sourceUpdateId: 43,
      },
    );
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: {
          message_id: 8,
          pi_telegram_source_update_id: 44,
        },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      { status: "accepted", delivery: expectedDelivery },
    );
    assert.deepEqual(
      await forwarder.forwardEditedMessage({
        message: { message_id: 9 },
        ownership: { instanceId: "inst-b" },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "source-update-identity-missing",
        message: "Forwarded Telegram update has no durable source identity.",
      },
    );
    assert.deepEqual(received, [
      {
        kind: "leader.forwardMessage",
        requestId: "leader:1",
        recipientInstanceId: "inst-b",
        recipientRegistrationGeneration: "registration-b",
        delivery: expectedDelivery,
        message: {
          message_id: 8,
          pi_telegram_source_update_id: 44,
        },
        sentAtMs: 9000,
      },
    ]);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ["current", "source-ended-initial", "source-ended-before-connect", "source-ended-before-write",
  "recipient-ended-before-connect", "recipient-ended-before-write", "source-ended-after-write", "recipient-ended-after-write", "connection-refused"] as const) {
  test(`Guarded foreign forward fences native IPC issuance and ACK (${mode})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-forward-guard-"));
    const socketPath = getTelegramBusFollowerSocketPath("guarded", dir);
    const ownership = { instanceId: "guarded", ownerGeneration: "g1", recipientBindingKey: "manual:guarded" };
    let sourceCurrent = mode !== "source-ended-initial", ownershipCurrent = true;
    let guardCalls = 0, ownershipReads = 0;
    const received: TelegramBusEnvelope[] = [];
    const server = createTelegramBusLocalServer({ socketPath, handleEnvelope(envelope) {
      received.push(envelope);
      assert.equal(envelope.kind, "leader.forwardMessage");
      if (envelope.kind !== "leader.forwardMessage") throw new Error("Unexpected probe request");
      assert.equal(envelope.auth, "guard-secret");
      assert.equal(envelope.recipientRegistrationGeneration, "g1");
      if (mode === "source-ended-after-write") sourceCurrent = false;
      if (mode === "recipient-ended-after-write") ownershipCurrent = false;
      return { kind: "bus.ack", requestId: envelope.requestId, ok: true,
        result: { deliveryId: envelope.delivery.deliveryId, sourceUpdateId: envelope.delivery.sourceUpdateId } };
    } });
    const message = { message_id: 1000, pi_telegram_source_update_id: 51,
      get text() { if (mode === "source-ended-before-write") sourceCurrent = false;
        if (mode === "recipient-ended-before-write") ownershipCurrent = false;
        return "held source"; } };
    const forwarder = createTelegramBusForeignOwnedUpdateForwarder({ socketPath,
      createRequestId: () => "guarded:request", getAuthSecret: () => "guard-secret",
      validateForwardOwnership() { ownershipReads++; return ownershipCurrent; },
    });
    try {
      if (mode !== "connection-refused") await server.start();
      const pending = forwarder.forwardMessage({ message, ownership, ctx: { generation: 1 }, assertAuthority() {
        guardCalls++;
        if (!sourceCurrent) throw new Error("Source authority changed.");
      } });
      if (mode === "source-ended-before-connect") queueMicrotask(() => { sourceCurrent = false; });
      if (mode === "recipient-ended-before-connect") queueMicrotask(() => { ownershipCurrent = false; });
      const result = await pending;
      assert.equal(result.status, mode === "current" ? "accepted" : "retryable");
      const alreadyIssued = mode === "current" || mode.endsWith("after-write");
      assert.equal(received.length, alreadyIssued ? 1 : 0,
        "Ended authority prevents new issuance; it never claims to unsend an issued envelope");
      assert.doesNotMatch(JSON.stringify(received), /assertAuthority|Source authority changed|generation/);
      assert.equal(result.delivery?.sourceUpdateId, 51, "Authority refusal retains the same durable delivery/source identity");
      if (mode === "current") {
        assert.ok(guardCalls >= 4, "The local guard reaches connect, post-encoding write and ACK boundaries");
        assert.ok(ownershipReads >= 4, "Ownership is not a one-time pre-connect observation");
      }
      if (mode === "connection-refused") assert.equal(guardCalls, 1, "Guarded sends disable platform reconnect retry");
      if (mode.startsWith("source-ended")) {
        assert.equal(result.status, "retryable");
        assert.match("message" in result ? result.message ?? "" : "", /authority/);
      }
    } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("Bus durable follower forwarding rejects an ACK without the exact receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-missing-receipt-"));
  const socketPath = join(dir, "bus.sock");
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
    }),
  });
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => "leader:missing-receipt",
  });
  try {
    await server.start();
    const delivery = createTelegramBusFollowerDeliveryIdentity({
      kind: "leader.forwardMessage",
      recipientBindingKey: "manual:owner-b",
      sourceUpdateId: 44,
    });
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 8, pi_telegram_source_update_id: 44 },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "durable-receipt-missing",
        message: "Follower acknowledgement omitted the durable receipt.",
        delivery,
      },
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus durable follower forwarding classifies negative ACKs as retryable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-negative-ack-"));
  const socketPath = join(dir, "bus.sock");
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: false,
      message: "Stale Telegram bus follower registration generation.",
    }),
  });
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => "leader:negative-ack",
  });
  const delivery = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-b",
    sourceUpdateId: 44,
  });
  try {
    await server.start();
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 8, pi_telegram_source_update_id: 44 },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      {
        status: "retryable",
        failureClass: "acknowledgement-rejected",
        message: "Stale Telegram bus follower registration generation.",
        delivery,
      },
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus accepted activity evidence survives leader replacement and observer failure never changes settlement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-accepted-activity-"));
  const socketPath = join(dir, "bus.sock");
  const received: unknown[] = [];
  let mode: "matching" | "negative" | "late" = "matching";
  let current = true;
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => {
      received.push(envelope);
      if (mode === "late") current = false;
      if (mode === "negative") {
        return { kind: "bus.ack", requestId: envelope.requestId, ok: false, message: "rejected" };
      }
      if (envelope.kind !== "leader.forwardMessage") throw new Error("Unexpected probe request");
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        result: { deliveryId: envelope.delivery.deliveryId, sourceUpdateId: envelope.delivery.sourceUpdateId },
      };
    },
  });
  let observerFailure: "sync" | "async" | undefined;
  const notifications: unknown[] = [];
  const events: Array<{ category: string; error: unknown; details?: Record<string, unknown> }> = [];
  const createForwarder = (leader: string, nowMs: number) => createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => `${leader}:${received.length + 1}`,
    getNowMs: () => nowMs,
    validateForwardOwnership: () => current,
    onAcceptedActivity: (ownership, evidence) => {
      notifications.push({ ownership, evidence });
      if (observerFailure === "sync") throw new Error("observer failed");
      if (observerFailure === "async") return Promise.reject(new Error("observer rejected"));
    },
    recordRuntimeEvent: (category, error, details) => {
      events.push({ category, error, details });
      if (details?.phase === "foreign-update-forward-accepted-activity-failed")
        throw new Error("diagnostics failed too");
    },
  });
  let forwarder = createForwarder("leader-a", 1_000);
  const ownership = {
    instanceId: "inst-b",
    ownerGeneration: "registration-b",
    recipientBindingKey: "manual:owner-b",
  };
  const send = () => forwarder.forwardMessage({
    message: { message_id: 8, pi_telegram_source_update_id: 44 },
    ownership,
    ctx: "ctx",
  });
  try {
    await server.start();
    const accepted = await send();
    assert.equal(accepted.status, "accepted");
    const observation = { ownership, evidence: accepted.delivery };
    assert.deepEqual(notifications, [observation]);
    mode = "negative";
    assert.equal((await send()).status, "retryable");
    assert.equal(notifications.length, 1);
    mode = "matching";
    forwarder = createForwarder("leader-b", 90_000);
    for (const failure of ["sync", "async"] as const) {
      observerFailure = failure;
      assert.deepEqual(await send(), accepted);
    }
    assert.deepEqual(notifications, [observation, observation, observation]);
    assert.equal(received.length, 4, "Observer failure never replays the accepted forward");
    assert.equal(events.filter(({ category, details }) => category === "bus" &&
      details?.phase === "foreign-update-forward-accepted-activity-failed").length, 2);
    observerFailure = undefined;
    mode = "late";
    assert.equal((await send()).status, "retryable");
    assert.equal(notifications.length, 3, "Late ownership loss never notifies accepted activity");
    assert.equal(received.length, 5);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus durable follower forwarding rejects a mismatched receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-mismatched-receipt-"));
  const socketPath = join(dir, "bus.sock");
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope: (envelope) => ({
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
      result: { deliveryId: "wrong-delivery", sourceUpdateId: 44 },
    }),
  });
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => "leader:mismatched-receipt",
  });
  const delivery = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-b",
    sourceUpdateId: 44,
  });
  try {
    await server.start();
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 8, pi_telegram_source_update_id: 44 },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      {
        status: "terminal-rejected",
        failureClass: "durable-receipt-mismatched",
        message: "Follower acknowledgement returned a mismatched durable receipt.",
        delivery,
      },
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus lost ACK replay keeps delivery identity and follower admission idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-lost-ack-"));
  const socketPath = join(dir, "bus.sock");
  const admitted = new Set<number>();
  const journalAppends: number[] = [];
  const server = createTelegramBusLocalServer({
    socketPath,
    handleEnvelope(envelope) {
      if (!("delivery" in envelope) || !envelope.delivery) return undefined;
      if (!admitted.has(envelope.delivery.sourceUpdateId)) {
        admitted.add(envelope.delivery.sourceUpdateId);
        journalAppends.push(envelope.delivery.sourceUpdateId);
      }
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        result: {
          deliveryId: envelope.delivery.deliveryId,
          sourceUpdateId: envelope.delivery.sourceUpdateId,
        },
      };
    },
    shouldDropResponse: (request) => request.requestId === "leader:1",
  });
  let sequence = 0;
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => `leader:${++sequence}`,
    timeoutMs: 20,
  });
  const delivery = createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage",
    recipientBindingKey: "manual:owner-b",
    sourceUpdateId: 44,
  });
  const forward = () =>
    forwarder.forwardMessage({
      message: { message_id: 8, pi_telegram_source_update_id: 44 },
      ownership: {
        instanceId: "inst-b",
        ownerGeneration: "registration-b",
        recipientBindingKey: "manual:owner-b",
      },
      ctx: "ctx",
    });
  try {
    await server.start();
    const first = await forward();
    assert.equal(first.status, "retryable");
    assert.equal(
      first.status === "retryable" ? first.failureClass : undefined,
      "transport-failed",
    );
    assert.deepEqual(
      first.status === "retryable" ? first.delivery : undefined,
      delivery,
    );
    assert.deepEqual(await forward(), { status: "accepted", delivery });
    assert.deepEqual(journalAppends, [44]);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus foreign-owned update forwarder supports tolerant timeouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-bus-forwarder-slow-"));
  const socketPath = join(dir, "bus.sock");
  const server = createTelegramBusLocalServer({
    socketPath,
    async handleEnvelope(envelope) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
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
  const forwarder = createTelegramBusForeignOwnedUpdateForwarder({
    socketPath,
    createRequestId: () => "leader:slow",
    timeoutMs: 120,
  });
  try {
    await server.start();
    const delivery = createTelegramBusFollowerDeliveryIdentity({
      kind: "leader.forwardMessage",
      recipientBindingKey: "manual:owner-b",
      sourceUpdateId: 44,
    });
    assert.deepEqual(
      await forwarder.forwardMessage({
        message: { message_id: 8, pi_telegram_source_update_id: 44 },
        ownership: {
          instanceId: "inst-b",
          ownerGeneration: "registration-b",
          recipientBindingKey: "manual:owner-b",
        },
        ctx: "ctx",
      }),
      { status: "accepted", delivery },
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bus follower registry resolves followers by target", () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "private",
    target: { chatId: 1 },
    connectedAtMs: 1000,
  });
  registry.register({
    instanceId: "thread",
    target: { chatId: 1, threadId: 2 },
    connectedAtMs: 1000,
  });

  assert.equal(registry.getByTarget({ chatId: 1 })?.instanceId, "private");
  assert.equal(
    registry.getByTarget({ chatId: 1, threadId: 2 })?.instanceId,
    "thread",
  );
  assert.equal(registry.getByTarget({ chatId: 1, threadId: 3 }), undefined);
});

test("Bus follower registry replaces stale registrations by profile and target", () => {
  const registry = createTelegramBusFollowerRegistry();
  registry.register({
    instanceId: "follower:old",
    profileKey: "manual:follower",
    target: { chatId: 1, threadId: 2 },
    connectedAtMs: 1000,
  });
  registry.register({
    instanceId: "follower:new",
    profileKey: "manual:follower",
    target: { chatId: 1, threadId: 2 },
    connectedAtMs: 2000,
  });

  assert.equal(registry.get("follower:old"), undefined);
  assert.equal(
    registry.getByTarget({ chatId: 1, threadId: 2 })?.instanceId,
    "follower:new",
  );
  assert.deepEqual(
    registry.list().map((follower) => follower.instanceId),
    ["follower:new"],
  );
});

test("Bus forward ownership validator follows live registry replacement", () => {
  const registry = createTelegramBusFollowerRegistry();
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "0.45.0",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
      TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF] });
  registry.register({ instanceId: "follower", profileKey: "workspace:recipient",
    registrationGeneration: "g1", protocol, connectedAtMs: 1 });
  const validate = createTelegramBusForwardOwnershipValidator(registry);
  const ownership = { instanceId: "follower", ownerGeneration: "g1",
    recipientBindingKey: "workspace:recipient", protocolIdentity: protocol };
  assert.equal(validate(ownership), true);
  registry.register({ instanceId: "follower", profileKey: "workspace:recipient",
    registrationGeneration: "g1", protocol: createTelegramBusProtocolIdentity({
      runtimeBuild: "0.44.0", capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }),
    connectedAtMs: 2 });
  assert.equal(validate(ownership), false);
  registry.remove("follower");
  assert.equal(validate(ownership), false);
  registry.register({ instanceId: "follower", profileKey: "workspace:recipient",
    registrationGeneration: "g2", protocol: createTelegramBusProtocolIdentity({
      runtimeBuild: "0.44.0", capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }),
    connectedAtMs: 2 });
  assert.equal(validate(ownership), false);
  const current = getTelegramFollowerTargetOwnership({ target: { chatId: 1, threadId: 2 },
    followers: [{ ...registry.get("follower")!, target: { chatId: 1, threadId: 2 } }] });
  assert.ok(current);
  assert.equal(validate(current), true);
});

test("Bus follower target ownership carries the live registration generation", () => {
  assert.deepEqual(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [
        {
          instanceId: "follower-live",
          profileKey: "manual:owner-live",
          target: { chatId: 1, threadId: 2 },
          registrationGeneration: "registration-2",
          protocol: createTelegramBusProtocolIdentity({
            runtimeBuild: "0.28.0",
            capabilities: [
              TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
            ],
          }),
          connectedAtMs: 2000,
          lastHeartbeatMs: 2001,
        },
      ],
    }),
    {
      instanceId: "follower-live",
      ownerGeneration: "registration-2",
      recipientBindingKey: "manual:owner-live",
      protocolIdentity: createTelegramBusProtocolIdentity({ runtimeBuild: "0.28.0",
        capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }),
    },
  );
});

test("Bus follower target ownership requires negotiated routing capabilities", () => {
  const follower = {
    instanceId: "follower-live",
    profileKey: "manual:owner-a",
    target: { chatId: 1, threadId: 2 },
    connectedAtMs: 1,
    lastHeartbeatMs: 2,
    registrationGeneration: "registration-2",
    protocol: createTelegramBusProtocolIdentity({
      runtimeBuild: "0.28.0",
      capabilities: [],
    }),
  };
  assert.equal(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [follower],
    }),
    undefined,
  );
  follower.protocol = createTelegramBusProtocolIdentity({
    runtimeBuild: "0.28.0",
    capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
  });
  assert.deepEqual(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [follower],
    }),
    {
      instanceId: "follower-live",
      ownerGeneration: "registration-2",
      recipientBindingKey: "manual:owner-a",
      protocolIdentity: follower.protocol,
    },
  );

});

test("Bus follower target ownership never treats persisted bindings as live authority", () => {
  assert.equal(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [],
      currentInstanceId: "leader",
      activeThreadRecords: [
        {
          status: "active",
          instanceId: "follower-a",
          profileKey: "manual:follower-a",
          owner: { kind: "manual-follower" },
          target: { chatId: 1, threadId: 2 },
        },
      ],
    }),
    undefined,
  );
  assert.equal(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [],
      currentInstanceId: "leader-b",
      activeThreadRecords: [
        {
          status: "active",
          instanceId: "leader-a",
          profileKey: "cwd:/repo",
          owner: { kind: "leader" },
          target: { chatId: 1, threadId: 2 },
        },
      ],
    }),
    undefined,
  );
  assert.equal(
    getTelegramFollowerTargetOwnership({
      target: { chatId: 1, threadId: 2 },
      followers: [],
      currentInstanceId: "leader",
      activeThreadRecords: [
        {
          status: "offline",
          instanceId: "follower-a",
          profileKey: "manual:follower-a",
          owner: { kind: "manual-follower" },
          target: { chatId: 1, threadId: 2 },
        },
      ],
    }),
    undefined,
  );
});

test("Unregistered follower observations are non-routing and invalidate on replacement even after removal", () => {
  for (const change of ["instance", "profile", "target", "unrelated", "clear", "release"] as const) {
    const registry = createTelegramBusFollowerRegistry();
    const old = { instanceId: "old", profileKey: "owner", target: { chatId: 7, threadId: 11 },
      connectedAtMs: 0, pid: 42, registrationGeneration: "old:1" };
    registry.register(old);
    const liveObservation = registry.observeUnregistered(registry.get("old")!);
    assert.equal(liveObservation.isCurrent(), false);
    const [removed] = registry.pruneStale(1000, 100);
    const observation = registry.observeUnregistered(removed!);
    assert.equal(observation.isCurrent(), true);
    assert.deepEqual(registry.list(), []);
    assert.equal(registry.getByTarget(old.target), undefined);
    assert.equal(registry.heartbeat(old.instanceId, 1001), undefined);
    if (change === "clear") registry.clear();
    else if (change === "release") observation.release();
    else {
      const replacement = { ...old, instanceId: change === "instance" ? "old" : "new",
        profileKey: change === "profile" ? "owner" : "other",
        target: change === "target" ? old.target : { chatId: 7, threadId: 12 },
        registrationGeneration: "new:1", pid: 43 };
      registry.register(replacement);
      registry.remove(replacement.instanceId);
    }
    assert.equal(observation.isCurrent(), change === "unrelated", change);
    assert.equal(liveObservation.isCurrent(), false, "a former live observation never gains authority");
    observation.release();
    observation.release();
    assert.equal(observation.isCurrent(), false);
  }
});

test("Bus follower registry returns defensive copies", () => {
  const registry = createTelegramBusFollowerRegistry();
  const registered = registry.register({
    instanceId: "inst-a",
    target: { chatId: 1, threadId: 2 },
    protocol: createTelegramBusProtocolIdentity({
      runtimeBuild: "0.28.0",
      capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION],
    }),
    connectedAtMs: 1000,
  });
  registered.target = { chatId: 99 };
  registered.protocol?.capabilities.splice(0);

  assert.deepEqual(registry.get("inst-a")?.target, { chatId: 1, threadId: 2 });
  assert.deepEqual(registry.get("inst-a")?.protocol?.capabilities, [
    TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  ]);
  const byTarget = registry.getByTarget({ chatId: 1, threadId: 2 });
  if (byTarget) byTarget.target = { chatId: 99 };
  assert.deepEqual(registry.getByTarget({ chatId: 1, threadId: 2 })?.target, {
    chatId: 1,
    threadId: 2,
  });
});

test("Bus follower registration identity ignores liveness and target but not process, endpoint or protocol", () => {
  const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [] });
  const captured = { instanceId: "follower", profileKey: "work", sessionId: "session", registrationGeneration: "generation",
    pid: 42, processBirthId: "42:birth", sessionGeneration: 3, cwd: "/workspace", slot: "B", busSocketPath: "/tmp/follower.sock",
    protocol, connectedAtMs: 1, target: { chatId: 7, threadId: 10 } };
  assert.equal(isSameTelegramBusFollowerRegistration(
    { ...captured, connectedAtMs: 99, target: { chatId: 7, threadId: 11 }, protocol: structuredClone(protocol) }, captured), true);
  for (const change of [{ registrationGeneration: "next" }, { processBirthId: "42:other" }, { busSocketPath: "/tmp/other.sock" },
    { slot: "C" }, { protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "other", capabilities: [] }) }]) {
    assert.equal(isSameTelegramBusFollowerRegistration({ ...captured, ...change }, captured), false, JSON.stringify(change));
  }
});

test("Bus rejection acknowledgements carry only the request and diagnostic", () => {
  assert.deepEqual(rejectTelegramBusRequest("request", "Refused."),
    { kind: "bus.ack", requestId: "request", ok: false, message: "Refused." });
});


test("Channel operation envelopes are strictly typed and bounded", () => {
  const base = { kind: "follower.channelOperation", requestId: "channel:1", auth: "secret",
    instanceId: "host", registrationGeneration: "g1", registrationIncarnation: "a".repeat(48), sentAtMs: 1 };
  for (const operation of [
    { kind: "getChat", channel: "@public_channel" },
    { kind: "getChat", channel: -100123 },
    { kind: "sendText", channel: -100123, channelId: -100123, markdown: "Post", replyMarkup: { inline_keyboard: [] } },
    { kind: "sendMedia", channel: "@public_channel", channelId: -100123, mediaKind: "video", fileName: "clip.mp4",
      mediaPath: "/tmp/clip.mp4", caption: "Clip" },
    { kind: "editText", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 91, text: "<b>Post</b>" },
    { kind: "editCaption", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 92, caption: "Cover" },
    { kind: "delete", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 91 },
  ]) assert.ok(parseTelegramBusEnvelope(JSON.stringify({ ...base, operation })), JSON.stringify(operation));
  for (const change of [
    { operation: { kind: "sendText", channel: 100123, markdown: "Post" } },
    { operation: { kind: "sendText", channel: "-100123", markdown: "Post" } },
    { operation: { kind: "sendText", channel: -100123, channelId: -100123, markdown: "Post", extra: true } },
    { operation: { kind: "sendText", channel: -100123, markdown: "Post" } },
    { operation: { kind: "sendText", channel: -100123, channelId: 100123, markdown: "Post" } },
    { operation: { kind: "sendText", channel: -100123, channelId: 0, markdown: "Post" } },
    { operation: { kind: "sendMedia", channel: -100123, mediaKind: "document", fileName: "a.pdf",
      mediaPath: "/tmp/a.pdf", caption: "x" } },
    { operation: { kind: "sendMedia", channel: -100123, channelId: -100123, mediaKind: "document", fileName: "a.pdf",
      mediaPath: "/tmp/a.pdf", caption: "x" } },
    { operation: { kind: "sendMedia", channel: -100123, channelId: -100123, mediaKind: "photo", fileName: "../a.jpg",
      mediaPath: "/tmp/a.jpg", caption: "x" } },
    { operation: { kind: "sendMedia", channel: -100123, channelId: 100123, mediaKind: "photo", fileName: "a.jpg",
      mediaPath: "/tmp/a.jpg", caption: "x" } },
    { operation: { kind: "editText", operationId: "post", mutationId: "mutation", channelId: 100123, messageId: 91, text: "x" } },
    { operation: { kind: "editText", operationId: "", mutationId: "mutation", channelId: -100123, messageId: 91, text: "x" } },
    { operation: { kind: "editText", operationId: "post", mutationId: "", channelId: -100123, messageId: 91, text: "x" } },
    { operation: { kind: "editText", operationId: "x".repeat(257), mutationId: "mutation", channelId: -100123, messageId: 91, text: "x" } },
    { operation: { kind: "editText", channel: "@public_channel", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 91, text: "x" } },
    { operation: { kind: "editCaption", operationId: "post", mutationId: "mutation", channel: -100123, channelId: -100123, messageId: 92, caption: "x" } },
    { operation: { kind: "delete", operationId: "post", mutationId: "mutation", channelId: -100123, messageId: 0 } },
    { operation: { kind: "getChat", channel: -100123 }, registrationIncarnation: undefined },
    { operation: { kind: "getChat", channel: -100123 }, registrationIncarnation: "short" },
    { operation: { kind: "getChat", channel: -100123 }, extra: true },
  ]) assert.equal(parseTelegramBusEnvelope(JSON.stringify({ ...base, ...change })), undefined, JSON.stringify(change));
});
