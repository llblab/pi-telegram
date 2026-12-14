/**
 * Regression tests for inbound Telegram route composition
 * Covers route-level wiring from paired updates into prompt queueing
 * Zones: telegram, pi agent, shared utils
 */

import * as ThreadLiveRebind from "../lib/thread-live-rebind.ts";
import * as ThreadReroute from "../lib/thread-reroute.ts";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createTelegramLockRuntime, readTelegramRuntimeState, withTelegramFileTransaction } from "../lib/locks.ts";
import test, { after } from "node:test";

// Production cleanup/expiry timers are unref'd so they never hold Pi open. A live Pi process keeps the loop alive;
// mirror that here so Node 22's runner does not abort tests that await those timers.
const eventLoopKeepAlive = setInterval(() => {}, 60_000);
after(() => { clearInterval(eventLoopKeepAlive); });

import * as Commands from "../lib/commands.ts";
import * as Config from "../lib/config.ts";
import * as Bus from "../lib/bus.ts";
import * as BusLeader from "../lib/bus-leader.ts";
import { createTelegramBusFollowerSelectedMenuCaller, createTelegramBusFollowerTargetContextGetter } from "../lib/bus-follower.ts";
import * as Bindings from "../lib/bindings.ts";
import * as Activity from "../lib/activity.ts";
import * as Delivery from "../lib/delivery.ts";

import { createTelegramBusAwareApiRuntime } from "../lib/bus-api.ts";
import * as Journal from "../lib/journal.ts";
import * as Lifecycle from "../lib/lifecycle.ts";
import * as Media from "../lib/media.ts";
import * as Menu from "../lib/menu.ts";
import { createTelegramQueueMenuRuntime } from "../lib/menu-queue.ts";
import { createTelegramSettingsMenuRuntime } from "../lib/menu-settings.ts";
import { createTelegramRenderedMessageDeliveryRuntime, resetTransportReplyDedup } from "../lib/replies.ts";
import * as Model from "../lib/model.ts";
import * as Ownership from "../lib/ownership.ts";
import * as OutboundHandlers from "../lib/outbound.ts";
import { planTelegramButtonReply } from "../lib/outbound-buttons.ts";
import { editTelegramSingleMarkdownMessage } from "../lib/replies.ts";
import { createTelegramApiClient, createTelegramBridgeApiRuntime, setTelegramApiHttpsFetchForTesting, assertTelegramApiCallAuthority } from "../lib/telegram-api.ts";
import * as Paths from "../lib/paths.ts";
import * as ThreadDisplay from "../lib/thread-display.ts";
import * as Turns from "../lib/turns.ts";
import * as Queue from "../lib/queue.ts";
import * as Routing from "../lib/routing.ts";
import { createTelegramBusFollowerLiveRebindRuntime, createTelegramBusFollowerDurableAdmissionRuntime, createTelegramBusFollowerRegistrationState, createTelegramBusFollowerLiveRebindTarget,
  createTelegramBusForwardedUpdateReceiverRuntime } from "../lib/bus-follower.ts";
import { withWorkspaceRestoreFixture as fixture, restoreFixtureRecipient as recipient } from "./fixtures/workspace.ts";
import { acceptedForeignUpdateSettlement, createTestSourceAbandonmentInspector } from "./fixtures/shared.ts";

/** Wraps a journal so completing update 100 injects the named removal fault and reports each attempt. */
function injectCompletedRemovalFault<
  J extends { removeCompletedExact: (...args: any[]) => any },
>(journal: J, fault: string, onRemoval: () => void): J {
  return {
    ...journal,
    removeCompletedExact(...args: any[]) {
      if (!args[0].includes(100)) return journal.removeCompletedExact(...args);
      onRemoval();
      if (fault === "lost-before") throw new Error("Removal unavailable");
      const result = journal.removeCompletedExact(...args);
      if (fault === "lost-after") throw new Error("Removal ACK lost");
      return fault === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
    },
  };
}

for (const selectedName of ["status", "start", "help"] as const)
for (const fault of ["current", "release-only", "unknown-ack", "complete-no-ack", "wrong-source", "wrong-proof", "wrong-branch", "proof-copy", "query-lost", "recipient-lost", "canonical-lost", "run-replaced", "marker-replaced", "donor-before", "donor-after", "donor-ack", "wrong-command", "group", "null-marker", "non-text", "album", "foreign-source", "mixed", "source-lost", "release-lost", "chooser-current", "chooser-busy", "chooser-unavailable", "chooser-no-preflight", "chooser-capability", "chooser-preflight-replaced", "chooser-preflight-copy", "chooser-port-lost", "chooser-model", "chooser-caption", "chooser-preflight-registry", "chooser-album", "chooser-menu-capability", "chooser-integrated-idle", "chooser-integrated-busy", "chooser-integrated-pre-dispatch", "chooser-integrated-recipient-loss", "chooser-integrated-epoch-loss", "chooser-integrated-issued-loss", "chooser-integrated-report-lost", "chooser-integrated-ack-lost", "chooser-integrated-work-current", "chooser-integrated-work-issued-loss", "chooser-integrated-work-stop", "chooser-integrated-work-stop-loss", "chooser-integrated-work-stop-cleanup", "chooser-integrated-work-report-lost"] as const) {
  if (selectedName !== "status" && !["chooser-integrated-idle", "chooser-integrated-busy", "chooser-integrated-pre-dispatch", "chooser-menu-capability"].includes(fault)) continue;
  test(`Selected ${selectedName} coordinator requires semantic and exact warm source proof before donor CAS (${fault})`, async () => {
    await fixture(async f => {
      f.request.source.updateIds = fault === "group" || fault === "chooser-album" ? [100, 101] : [100];
      const caller = Journal.createTelegramUpdateJournalStore({ path: `${f.path}.caller`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "status-caller" }) });
      const targetOptions = { path: `${f.path}.recipient`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "status-recipient" }) };
      const targetJournal = Journal.createTelegramUpdateJournalStore(targetOptions), recipientKey = Journal.createTelegramUpdateJournalBindingKey(targetOptions);
      const originals = new Map<number, unknown>(), calls: string[] = [];
      const chooser = fault.startsWith("chooser-"), integrated = fault.startsWith("chooser-integrated-"), markups: string[] = [];
      const prelaunch = fault === "chooser-integrated-pre-dispatch";
      const workCase = fault.startsWith("chooser-integrated-work-"), issuedLoss = fault === "chooser-integrated-issued-loss" || fault === "chooser-integrated-work-issued-loss";
      const stopped = ["chooser-integrated-work-stop", "chooser-integrated-work-stop-loss", "chooser-integrated-work-stop-cleanup"].includes(fault);
      const recipientLost = fault === "chooser-integrated-work-stop-loss" || fault === "chooser-integrated-work-stop-cleanup";
      const reportLost = fault === "chooser-integrated-work-report-lost";
      const render = Promise.withResolvers<void>(), enteredApi = Promise.withResolvers<void>(), finishApi = Promise.withResolvers<void>(), finishedMenu = Promise.withResolvers<void>();
      const statusEvents: unknown[] = [];
      let epoch = "epoch", recipientGeneration = 1, publications = 0, recipientRemovals = 0;
      const apiRequests: Record<string, unknown>[] = [], publishedIds: number[] = [];
      const originalFetch = globalThis.fetch, commandPublication = Activity.createTelegramActivityPublicationRuntime();
      let preparedSource: Bus.TelegramBusPreparedCommandSource | undefined;
      let harness: ReturnType<typeof createRouteHarness> | undefined;
      let current = true, generation = "registration", appends = 0, prepares = 0, getters = 0, applications = 0, defaults = 0, menus = 0, donorRemovals = 0, dropped = false;
      const sourceWorker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, string>({
        journal: { ...caller, removeCompletedExact(...args) { donorRemovals++; if (fault === "donor-before") throw new Error("Donor unconfirmed before CAS");
          const result = caller.removeCompletedExact(...args); if (fault === "donor-after") throw new Error("Donor ACK lost");
          return fault === "donor-ack" ? { ...result, removedUpdateIds: [] } : result; } }, getJournalBindingKey: () => f.request.source.journalBindingKey,
        hasAuthority: () => true, getQueueOwnerIdentity: () => ({ instanceId: "leader", processId: process.pid, processBirthId: `${process.pid}:status-donor`, sessionGeneration: 1 }),
        async defaultHandle(update, _context, execution) { originals.set(update.update_id, update.message);
          if (harness) await harness.routeRuntime.handleUpdate(update as TestUpdate, ctx, execution);
          else Updates.reportTelegramUpdateDeferred(update.message);
        } });
      const ctx = { cwd: "/repo" }, protocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "status-coordinator", capabilities: [
        ...(selectedName === "status" ? [] : [Bus.TELEGRAM_BUS_CAPABILITY_HELD_MENU_ALIASES]),
        Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE,
        Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET, Bus.TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
        ...(prelaunch ? [Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND, Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION] : [])] });
      if (fault === "chooser-capability" || fault === "chooser-menu-capability") protocol.capabilities = protocol.capabilities.filter(cap =>
        cap !== (fault === "chooser-capability" ? Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET : selectedName === "status" ? Bus.TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY : Bus.TELEGRAM_BUS_CAPABILITY_HELD_MENU_ALIASES));
      const registration = createTelegramBusFollowerRegistrationState(); registration.setRegistered(true, f.request.binding.target, { slot: "A", generation, leaderProtocol: protocol });
      let worker!: Updates.TelegramUpdateWorkerRuntime<typeof ctx>;
      const admission = Updates.createTelegramUpdateAdmissionLifecycleRuntime<typeof ctx>({ resolveBinding: () => ({ runtimeKey: "status", recoveryKey: recipientKey,
        journal: { ...targetJournal, appendBatch(batch) { appends++; return targetJournal.appendBatch(batch); }, removeCompletedExact(...args) {
          recipientRemovals++; const result = targetJournal.removeCompletedExact(...args);
          if (fault === "chooser-integrated-ack-lost") throw new Error("Native recipient ACK lost after CAS"); return result;
        } } }), createWorker(journal) {
          return worker = Updates.createTelegramUpdateAdmissionWorkerRuntime({ journal, getJournalBindingKey: () => recipientKey, hasAuthority: () => true,
            isContextCurrent: value => value === ctx, getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: integrated ? `${process.pid}:status` : `${process.pid}:status-recipient`, sessionGeneration: 1 }),
            async defaultHandle() { defaults++; assert.fail("Status cannot enter the ordinary handler"); } }); } });
      let assertRecipient = () => { if (!current || generation !== "registration" || f.store.listLiveRebindings()[0]?.phase !== "released") throw new Error("Recipient stale");
        assert.deepEqual(registration.getTarget(), f.request.target); };
      // Standalone cases exercise status ports; integrated cases supply the captured scoped renderer below.
      const status = Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, typeof ctx>({ getAllowedUserId: () => 7, assertExecutionCurrent: Updates.assertTelegramUpdateExecutionCurrent,
        async showStatus(...args: Parameters<Parameters<typeof Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, typeof ctx>>[0]["showStatus"]>) {
          if (integrated) assert.fail("Scoped status cannot adopt ordinary dispatch/menu ports");
          menus++; assert.equal(args[4]?.assertAuthority, assertRecipient); },
        beginCommandEffectWork: integrated ? commandPublication.beginWork : undefined,
        recordRuntimeEvent(...args: unknown[]) { statusEvents.push(args.map(value => value instanceof Error ? value.message : value)); if (integrated) finishedMenu.resolve(); }
      } as unknown as Parameters<typeof Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, typeof ctx>>[0]);
      const owner = { isCurrent: () => current && generation === "registration", assertRecipientCurrent: assertRecipient,
        prepare(readiness: Parameters<typeof status.prepareHeldCommand>[1], context: typeof ctx, input: Parameters<typeof status.prepareHeldCommand>[3]) {
          prepares++; return status.prepareHeldCommand(selectedName, readiness, context, input);
        } };
      const targetOwner = createTelegramBusFollowerLiveRebindTarget<typeof ctx>({ instanceId: "old", getContextAuthority: () => ({ executor: f.auth.executor,
        profileBindingKey: "scope", operatorUserId: 7, cwd: "/repo", sessionId: "session", generation: recipientGeneration, leaderProtocol: protocol }),
        readLiveRebindIntent: () => f.store.listLiveRebindings()[0], topicTargetStore: f.threads,
        registrationState: { ...registration, setRegistered(...args) { applications++; registration.setRegistered(...args); } },
        getWorkspaceAdmission: () => createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "scope",
          owner: { processId: process.pid, processBirthId: `${process.pid}:status-coordinator` }, getProcessLiveness: () => "alive" }) });
      let integratedOwner: ReturnType<typeof Bindings.createTelegramFollowerSelectedCommandBinding<typeof ctx, Model.MenuModel>>;
      const peerQueue = Queue.createTelegramQueueStore(), peerActive = Queue.createTelegramActiveTurnStore(), peerBridge = Runtime.createTelegramBridgeRuntime();
      const peerActivity = Activity.createTelegramActivityBridgeRuntime({ generation: "status-work" }), peerApi = createTelegramApiTargetActivityRuntime();
      const peerDelivery = Delivery.createTelegramDeliveryLifecycleHooks(() => Delivery.createTelegramDeliveryRuntime({ generation: "status-work",
        getActiveTurnTarget: () => f.request.binding.target, getInstanceTarget: () => f.request.target, getAggregateTarget: () => f.request.target,
        isExplicitTargetAuthorized: () => true, renderView: view => [{ text: view.text, parseMode: "markdown" }], async sendChunk() { assert.fail("Work observation cannot send"); },
        async editChunk() { assert.fail("Work observation cannot edit"); }, async deleteMessage() { assert.fail("Work observation cannot delete"); }, async sendChatAction() {} }));
      const observePeerWork = Bindings.createTelegramLiveTargetWorkObserver({ queue: peerQueue, activeTurn: peerActive, lifecycle: peerBridge.lifecycle,
        isIdle: () => true, hasPendingMessages: () => false, hasPendingControl: () => false, publication: commandPublication, activity: peerActivity, delivery: peerDelivery, api: peerApi });
      let workSamples = 0;
      const workRequests: { selectedCommand?: Bus.TelegramBusSelectedCommandInput; preparedSource?: Bus.TelegramBusPreparedCommandSource }[] = [], workErrors: string[] = [];
      const peer = createTelegramBusFollowerLiveRebindRuntime<typeof ctx>({ getAdmission: () => admission, observeWork(target, context) {
        workSamples++; assert.equal(context, ctx); assert.deepEqual(target, f.request.binding.target); return observePeerWork(target, context);
      }, getCommandOwner(input) {
        getters++; if (!integrated) return owner;
        const recipient = targetOwner.prepareLiveCommandRecipient({ operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
          sessionId: input.recipientSessionId, sourceUpdateIds: input.updates.map(value => value.update_id), target: input.selectedCommand!.target }, ctx);
        assert.ok(recipient); assert.throws(recipient.assertRecipientCurrent, /released intent/); assertRecipient = recipient.assertRecipientCurrent;
        const bound = Bindings.createTelegramFollowerSelectedCommandBinding({ name: selectedName, ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
          target: input.selectedCommand!.target, recipient, command: { canPrepareHeldCommand: status.canPrepareHeldCommand, prepareHeldCommand(...args) {
            prepares++; const plan = status.prepareHeldCommand(...args);
            if (plan) { const execute = plan.execute; plan.execute = async () => { menus++; const result = await execute();
              if (fault === "chooser-integrated-report-lost" || fault === "chooser-integrated-work-report-lost") throw new Error("Semantic report response lost"); return result; }; }
            return plan;
          } }, menu: menuPorts, recordOwnership: localOwnership.recordLocal,
          deliver(effect, assertAuthority) { return selectedCaller({ ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration, effect, assertAuthority }); } });
        integratedOwner = bound; return bound;
      }, applyTarget(input, context) {
        assert.ok(input.liveRebind);
        assert.equal(Object.hasOwn(input.liveRebind, "expectedTarget"), true);
        assert.deepEqual(input.liveRebind.expectedTarget, f.request.target, "Every command lifecycle request carries its captured future target, never the old target");
        const result = targetOwner(input, context);
        // The native owner copies synchronously before its await; changing its argument must not corrupt the retained save.
        input.liveRebind.expectedTarget!.threadId = 99;
        return result;
      } });
      const socketPath = Bus.getTelegramBusFollowerSocketPath("old", dirname(f.path));
      const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId: "old", getAuthSecret: () => "secret", getRegistrationGeneration: () => generation,
        getRecipientBindingKey: () => "manual:old", getLiveRebindJournalBindingKey: () => recipientKey, getSessionId: () => "session", getContext: () => ctx,
        getLeaderProtocol: () => protocol, getLocalProtocol: () => protocol, isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true,
        isLiveRebindSettleEnabled: () => true, isLiveRebindCommandSetEnabled: () => true, handleLiveRebindSave: peer.save, handleLiveRebindApply: peer.apply,
        async handleLiveRebindSettle(envelope, context, available) {
          if (envelope.mode === "observe-command") await worker.waitForDrain();
          if (workCase && envelope.mode === "observe") workRequests.push({ selectedCommand: envelope.selectedCommand && structuredClone(envelope.selectedCommand),
            preparedSource: envelope.preparedSource && { ...envelope.preparedSource } });
          let result: Awaited<ReturnType<typeof peer.settle>>;
          try { result = await peer.settle(envelope, context, available); }
          catch (error) { if (workCase && envelope.mode === "observe") workErrors.push(String(error)); throw error; }
          if (fault === "release-lost" && envelope.mode === "release") throw new Error("Released carrier ACK lost");
          if (envelope.mode === "observe-command") {
            if (fault === "query-lost" && !dropped) { dropped = true; throw new Error("Observation ACK lost"); }
            if (fault === "recipient-lost") generation = "replacement";
            if (fault === "canonical-lost") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          }
          return result;
        }, durableAdmission: { async admit() { assert.fail("No generic forwarding"); } } });
      let nonce = 0;
      const control = Bus.createTelegramBusLiveRebindController({ getFollower: () => ({ instanceId: "old", sessionId: "session", slot: "A", cwd: "/repo",
        registrationGeneration: generation, target: registration.getTarget(), busSocketPath: socketPath, pid: process.pid, processBirthId: `${process.pid}:status`, sessionGeneration: 1,
        protocol, connectedAtMs: 1, lastHeartbeatMs: 1 }), localProtocolIdentity: protocol, getAuthSecret: () => "secret", createRequestId: () => `status-${++nonce}` });
      const follower = { selectedCommand: { name: selectedName, target: { ...f.request.target } }, async run(action: Parameters<typeof control>[0]) {
        assert.equal(this, follower, "Captured run preserves its callable owner");
        calls.push("mode" in action ? action.mode : "save");
        if (!(workCase && "mode" in action && action.mode === "observe" && action.selectedCommand === undefined))
          assert.deepEqual(action.selectedCommand, { name: selectedName, target: f.request.target });
        const result = await control(action);
        if (fault === "chooser-port-lost" && result?.status === "saved") liveFollower.isSelectedCommandAvailable = () => false;
        if (!result) return result;
        if (result.status === "saved") {
          if (integrated) { assert.ok(result.preparedSource); preparedSource = structuredClone(result.preparedSource); }
          if (fault === "proof-copy") setImmediate(() => { result.preparedSource!.sourceSha256 = "f".repeat(64); });
          if (fault === "wrong-proof") return { ...result, preparedSource: { ...result.preparedSource!, journalBindingKey: "foreign" } };
          if (fault === "wrong-branch") return { ...result, selectedCommand: undefined };
        }
        if (result.status === "command-observed") {
          if (integrated) {
            assert.equal(result.command, fault === "chooser-integrated-report-lost" || fault === "chooser-integrated-work-report-lost" ? "unknown" : "completed");
            assert.equal(!!result.sourceAck, fault !== "chooser-integrated-ack-lost");
            if (result.sourceAck) assert.deepEqual(result.sourceAck, preparedSource, "Exact ACK binds the independently authenticated saved recipient source");
          }
          if (fault === "run-replaced") follower.run = async () => { assert.fail("Cannot adopt a new runner"); };
          if (fault === "marker-replaced") follower.selectedCommand.target.threadId = 99;
          if (fault === "source-lost") current = false;
          if (fault === "release-only") return { ...result, status: "released", action: "release" } as unknown as typeof result;
          if (fault === "unknown-ack") return { ...result, command: "unknown" as const };
          if (fault === "complete-no-ack") return { ...result, sourceAck: undefined };
          if (fault === "wrong-source") return { ...result, sourceAck: { ...result.sourceAck!, sourceSha256: "f".repeat(64) } };
        }
        return result;
      } };
      const registry = Bus.createTelegramBusFollowerRegistry();
      registry.register({ instanceId: "old", sessionId: "session", registrationGeneration: generation, target: f.request.binding.target, slot: "A", cwd: "/repo",
        profileKey: f.request.owner.profileKey, busSocketPath: socketPath, protocol, pid: process.pid, processBirthId: `${process.pid}:status`, sessionGeneration: 1,
        // A real connection time: the leader's prune loop would treat a heartbeat at epoch 1 as stale after its first tick.
        connectedAtMs: Date.now() });
      const liveFollower = { getJournalBindingKey: () => recipientKey, run: follower.run.bind(follower),
        isSelectedCommandAvailable(input: Readonly<Bus.TelegramBusFollowerView>, name: string) {
          if (fault === "chooser-preflight-copy") (input as Bus.TelegramBusFollowerView).sessionId = "not-the-retained-follower";
          if (fault === "chooser-preflight-registry") registry.register({ ...registry.get("old")!, registrationGeneration: "replacement", connectedAtMs: Date.now() });
          if (fault === "chooser-preflight-replaced") liveFollower.isSelectedCommandAvailable = () => true;
          return fault !== "chooser-unavailable" && status.canPrepareHeldCommand(name);
        } };
      if (fault === "chooser-no-preflight") Reflect.deleteProperty(liveFollower, "isSelectedCommandAvailable");
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.caller-admission`, profileKey: "scope",
        owner: { processId: process.pid, processBirthId: `${process.pid}:caller-status` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const endpoint = join(dirname(f.path), "integrated-menu.sock");
      const localOwnership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: "old", getProfileKey: () => "fixture", listFollowers: () => [] });
      const remoteOwnership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => "fixture", listFollowers: registry.list });
      const model = { id: "fixture", provider: "fixture", reasoning: true };
      const menuState: Menu.TelegramModelMenuState<typeof model> = { chatId: 7, threadId: 42, messageId: 0, mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [{ model }] };
      const menuPorts = { async getModelMenuState() { await render.promise; return menuState; }, getActiveModel: () => model, getThinkingLevel: () => "medium" as const,
        buildStatusHtml: () => "<b>Combined status</b>", isIdle: () => fault !== "chooser-integrated-busy", canOfferInFlightModelSwitch: () => false,
        storeModelMenuState(state: typeof menuState) { assertRecipient(); assert.equal(state, menuState); publications++; finishedMenu.resolve(); } };
      const selectedCaller = createTelegramBusFollowerSelectedMenuCaller({ client: { instanceId: "old", socketPath: endpoint,
        getAuthSecret: () => "secret", getRegistrationGeneration: registration.getGeneration, createRequestId: () => `selected-menu-${++nonce}` }, protocolIdentity: protocol,
        recipient: { registrationState: registration, getJournalBindingKey: admission.getJournalBindingKey,
          getProcessIdentity: () => ({ processId: process.pid, processBirthId: `${process.pid}:status` }),
          getContextAuthority: createTelegramBusFollowerTargetContextGetter({ capability: Bus.TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
            isContextCurrent: value => value === ctx && current, getSessionId: () => "session", getCwd: () => "/repo", getGeneration: () => recipientGeneration,
            getProfileBindingKey: () => f.request.owner.profileKey, getOperatorUserId: () => 7, getAuthenticatedSecret: () => "secret", getLeaderProtocol: () => protocol,
            getLeaderState: () => ({ kind: "active-elsewhere", lock: { pid: process.pid, instanceId: "leader", leaderEpoch: epoch, busSecret: "secret" } }) }) } });
      const selectedDelivery = BusLeader.createTelegramBusSelectedMenuDeliveryHandler({ followerRegistry: registry, protocolIdentity: protocol,
        workspace: { getScopeKey: ledger.getProfileKey, captureAuthority: () => ({ ...f.auth, executor: { ...f.auth.executor, leaderEpoch: epoch }, isCurrent: () => current }),
          getStore: () => f.store, threadStore: f.threads, getJournalBindingKey: () => recipientKey, run: operations.run },
        api: { runtime: createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} }),
          authorize: Bus.createTelegramFollowerApiCallAuthorizer({ isMessageOwned: remoteOwnership.isOwnedByFollower }),
          record(record, assertCurrent) { assertCurrent(); remoteOwnership.recordFollower(record); assertCurrent(); publishedIds.push(record.messageId); return remoteOwnership.isOwnedByFollower(record); } } });
      const leaderRuntime = integrated ? BusLeader.createTelegramBusLeaderRuntime({ socketPath: endpoint, followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret",
        selectedMenuDelivery: selectedDelivery, isFollowerProcessAlive: () => true, startPolling() {}, stopPolling() {}, callApi() { assert.fail("No ordinary API fallback"); } }) : undefined;
      if (integrated) globalThis.fetch = async (_url, init) => {
        apiRequests.push(JSON.parse(String(init?.body))); assert.ok(ledger.read().leases.some(value => value.operationKind === "workspace.selected-menu-delivery"));
        enteredApi.resolve(); await finishApi.promise;
        if (issuedLoss) throw new Error("Issued API response lost");
        return new Response(JSON.stringify({ ok: true, result: { message_id: 800 } }));
      };
      const createChooserHarness = () => createRouteHarness({ instanceId: "leader", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getAdmissionJournalBinding: () => f.request.source.journalBindingKey, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch", isContextActive: value => value === ctx,
        runWorkspaceOperation: operations.run, hasWorkspaceLiveRebindAuthority: () => true, hasWorkspaceRestoreAuthority: () => false, getLiveThreadTargets: () => [f.request.binding.target],
        workspaceRestoreRecipient: { getSessionId: () => "caller-session", getCwd: () => "/caller", getLeaderIdentity: () => ({ target: { chatId: 7, threadId: 80 }, slot: "B" }), followerRegistry: registry,
          liveFollower },
        async sendInteractiveMessage(_chat, _text, _mode, markup) { markups.push(JSON.stringify(markup)); return 500; } });
      if (chooser) harness = createChooserHarness();
      if (prelaunch) {
        harness!.routingDeps.canUsePreDispatchRebind = () => true;
        harness!.routingDeps.liveRebindCleanupSchedule = { delaysMs: [10], intervalMs: 60_000, windowMs: 600_000 };
        harness!.routingDeps.callApi = async (method, _body, options) => {
          if (method === "editForumTopic") return true as never;
          assert.equal(method, "deleteForumTopic"); assert.equal(options?.maxAttempts, 1);
          assert.equal(menus, 0); assert.equal(apiRequests.length, 0);
          assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
          return true as never;
        };
      }
      if (fault === "chooser-busy" || fault === "chooser-integrated-busy") {
        const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: { chatId: 7, threadId: 80 }, replyToMessageId: 90, queueOrder: 1,
          queueLane: "priority", laneOrder: 1, sourceMessageIds: [90], queuedAttachments: [], content: [{ type: "text", text: "existing work" }], historyText: "existing work", statusSummary: "existing work" };
        harness!.telegramQueueStore.setQueuedItems([old]); harness!.activeTurnRuntime.set(old); harness!.bridgeRuntime.lifecycle.setDispatchPending(true);
        harness!.bridgeRuntime.lifecycle.setCompactionInProgress(true); harness!.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      }
      if (fault === "null-marker") follower.selectedCommand = null as unknown as typeof follower.selectedCommand;
      try {
        if (workCase || prelaunch) { peerActivity.onSessionStart?.(); await peerDelivery.onSessionStart(); }
        sourceWorker.start("source"); await sourceWorker.waitForDrain();
        caller.appendBatch(f.request.source.updateIds.map(update_id => ({ update_id, ...(fault === "mixed" ? { edited_message: {} } : {}), message: { message_id: update_id, message_thread_id: chooser ? 42 : 11,
          chat: { id: 7, type: "private" }, from: { id: fault === "foreign-source" ? 8 : 7, is_bot: false }, ...(fault === "album" || fault === "chooser-album" ? { media_group_id: "group" } : {}),
          ...(fault === "chooser-caption" || fault === "chooser-album" ? { caption: "/status" } : { text: fault === "wrong-command" || fault === "chooser-model" ? "/model" : fault === "non-text" ? 17 : `/${selectedName}` }) } })));
        sourceWorker.signal(); await sourceWorker.waitForDrain(); await admission.onSessionStart(ctx); await worker.waitForDrain(); await receiver.start(); await leaderRuntime?.startPolling({});
        if (fault === "chooser-album") await new Promise<void>(resolve => setTimeout(resolve, 1250));
        const before = caller.read();
        if (chooser) {
          assert.equal(markups.length, 1);
          const id = markups[0]!.match(/reroutemenu:([a-z0-9]+)/)![1], rowsBefore = caller.read().entries, busyBefore = harness!.telegramQueueStore.getQueuedItems();
          let clickId = 200;
          const click = async () => { const message = { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } };
            const update_id = clickId++;
            caller.appendBatch([{ update_id, callback_query: { id: `selected-${update_id}`, from: { id: 7, is_bot: false }, data: `reroutenew:${id}:10`, message } }]);
            sourceWorker.signal(); await sourceWorker.waitForDrain();
          };
          await click(); await worker.waitForDrain();
          if (fault === "chooser-preflight-replaced" || fault === "chooser-preflight-registry") { assert.equal(donorRemovals, 0); assert.equal(prepares, 0); assert.deepEqual(calls, []);
            assert.deepEqual(caller.read().entries, rowsBefore); assert.deepEqual(f.store.listLiveRebindings(), []); return; }
          await click(); await click();
          const success = integrated ? !["chooser-integrated-report-lost", "chooser-integrated-work-report-lost", "chooser-integrated-ack-lost"].includes(fault) : ["chooser-current", "chooser-busy", "chooser-preflight-copy"].includes(fault), preRefused = !integrated && fault !== "chooser-port-lost" && !success;
          assert.equal(donorRemovals, success ? 1 : 0); assert.equal(menus, success || integrated ? 1 : 0);
          assert.equal(harness!.events.filter(event => event === "delete-message:7:500").length, success ? 1 : 0,
            "A released live rebind deletes its one-shot chooser once; later taps read as expired"); assert.equal(prepares, preRefused ? 0 : 1); assert.equal(appends, preRefused ? 0 : 1);
          assert.equal(applications, success || integrated ? 1 : 0); assert.equal(defaults, 0);
          if (preRefused) { assert.deepEqual(caller.read().entries, rowsBefore, "Refusal cannot select clock or freeze originals"); assert.deepEqual(f.store.listLiveRebindings(), []); assert.deepEqual(calls, []); }
          if (success) assert.deepEqual(caller.read().entries, []);
          if (fault === "chooser-busy" || fault === "chooser-integrated-busy") { assert.deepEqual(harness!.telegramQueueStore.getQueuedItems(), busyBefore); assert.deepEqual(harness!.activeTurnRuntime.get(), busyBefore[0]);
            assert.equal(harness!.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true); assert.equal(harness!.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness!.bridgeRuntime.lifecycle.isCompactionInProgress(), true); }
          if (integrated) {
            assert.equal(menus, 1); assert.equal(recipientRemovals, 1); assert.equal(getters, 1); assert.equal(prepares, 1); assert.equal(appends, 1);
            assert.equal(calls.filter(value => value === "release").length, 1); assert.equal(apiRequests.length, 0); assert.equal(publications, 0);
            assert.equal(commandPublication.hasPending(), true, "Detached selected status stays observable after source/donor completion");
            assert.equal(f.store.listLiveRebindings()[0]?.phase, prelaunch ? "finished" : "released");
            if (prelaunch) {
              assert.equal(f.store.listLiveRebindings()[0]?.cleanup, "confirmed");
              assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "accepted");
            }
            assert.equal(targetJournal.read().entries.some(value => value.updateId === 100), false);
            if (!success) assert.deepEqual(caller.read().entries.map(value => value.update), rowsBefore.map(value => value.update), "Lost recipient report/ACK protects the unchanged donor original");
            const callerBytes = readFileSync(`${f.path}.caller`, "utf8"), workspaceBytes = readFileSync(f.path, "utf8");
            const recipientBytes = readFileSync(targetOptions.path, "utf8"), bindingsBeforeWork = structuredClone(f.threads.listWorkspaceBindings());
            const workInput = () => ({ operationId: f.store.listLiveRebindings()[0]!.request.operationId, instanceId: "old", sessionId: "session", recipientBindingKey: recipientKey,
              mode: "observe" as const, sourceUpdateIds: [100], slot: "A", target: { ...f.request.target }, oldTarget: { ...f.request.binding.target },
              selectedCommand: { name: "status" as const, target: { ...f.request.target } }, preparedSource: { ...preparedSource! }, isCurrent: () => current });
            if (workCase) {
              assert.equal(await harness!.routeRuntime.prepareLiveRebindFollowerCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined,
                "Held selected-status rendering keeps Routing's cleanup preparation refused");
              assert.equal(workSamples, 1, "Routing passes the chooser-scoped saved reference through the marked observation");
              assert.deepEqual(workRequests, [{ selectedCommand: workInput().selectedCommand, preparedSource }]); assert.deepEqual(workErrors, []);
              const observed = await control(workInput());
              assert.equal(observed?.status, "observed");
              assert.deepEqual((observed as Bus.TelegramBusLiveRebindWorkObservation).work, { sessionBusy: false, targetWork: false, deliveryPending: true, unknown: reportLost },
                "Unconfirmed selected execution cannot project known idle");
              assert.equal(workSamples, 2, "Exact marked read-only observation can use the existing warm carrier");
              assert.deepEqual(workRequests[1], { selectedCommand: workInput().selectedCommand, preparedSource });
            }
            if (!workCase || stopped) await worker.stop();
            integratedOwner!.assertRecipientCurrent(); assert.deepEqual(ledger.read().leases, []);
            if (stopped) {
              const statusInput = { ...workInput(), mode: "observe-command" as const };
              assert.equal(await control(statusInput), undefined, "Completion ACK inspection still expires with its source owner");
              const { selectedCommand: _marker, preparedSource: _proof, ...generic } = workInput();
              assert.equal(await control(generic), undefined, "Generic unmarked observation keeps its source-owner fence");
              assert.equal(workErrors.at(-1), "Error: Live-rebind settlement has no exact current carrier.");
              for (const substituted of [{ ...workInput(), preparedSource: { ...preparedSource!, sourceSha256: "f".repeat(64) } },
                { ...workInput(), selectedCommand: { name: "status" as const, target: { ...f.request.target, threadId: 99 } } }])
                assert.equal(await control(substituted), undefined, "Substituted proof or branch target cannot reconstruct readiness");
              assert.equal(workSamples, 2);
              const observed = await control(workInput());
              assert.equal(observed?.status, "observed", "Current independent recipient authority survives source-worker stop");
              assert.deepEqual((observed as Bus.TelegramBusLiveRebindWorkObservation).work, { sessionBusy: false, targetWork: false, deliveryPending: true, unknown: false });
              assert.equal(workSamples, 3);
              if (fault === "chooser-integrated-work-stop-cleanup") {
                f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
                assert.equal(await control(workInput()), undefined, "A terminal cleanup outcome revokes the released recipient work observer");
                assert.equal(workSamples, 3);
              }
              if (fault === "chooser-integrated-work-stop-loss") {
                recipientGeneration++;
                assert.equal(await control(workInput()), undefined, "Recipient session-generation loss revokes the independent work observer");
                assert.equal(workSamples, 3);
              }
            }
            if (fault === "chooser-integrated-recipient-loss") recipientGeneration++;
            const recipientGone = fault === "chooser-integrated-recipient-loss" || recipientLost;
            render.resolve();
            if (!recipientGone) await Promise.race([enteredApi.promise, finishedMenu.promise.then(() => assert.fail(`No selected API attempt ${JSON.stringify({ calls, workErrors, statusEvents, events: harness?.events })}`))]);
            if (workCase) {
              const observed = await control(workInput());
              assert.equal(observed?.status, recipientLost ? undefined : "observed",
                "The held selected-menu IPC/API wait is observable only by current recipient authority");
              if (observed?.status === "observed") assert.equal(observed.work.deliveryPending, true);
              assert.equal(commandPublication.hasPending(), !recipientLost); assert.equal(publications, 0);
            }
            if (fault === "chooser-integrated-epoch-loss") epoch = "replacement";
            finishApi.resolve(); await finishedMenu.promise; await new Promise(resolve => setImmediate(resolve));
            // Detached publication settles after the menu; a loaded runner needs a bounded wait, not one tick.
            for (const started = Date.now(); commandPublication.hasPending() && Date.now() - started < 3000;) await new Promise(resolve => setTimeout(resolve, 20));
            const delivered = !issuedLoss && !recipientGone && fault !== "chooser-integrated-epoch-loss";
            assert.equal(apiRequests.length, recipientGone ? 0 : 1); assert.equal(publications, delivered ? 1 : 0);
            assert.equal(commandPublication.hasPending(), false);
            if (fault === "chooser-integrated-epoch-loss" || issuedLoss) assert.equal(commandPublication.hasUnconfirmed(), true);
            if (delivered) assert.equal(commandPublication.hasUnconfirmed(), false);
            if (workCase) {
              const observed = await control(workInput());
              if (recipientLost) assert.equal(observed, undefined, "No late all-clear after recipient loss");
              else { assert.equal(observed?.status, "observed"); assert.deepEqual((observed as Bus.TelegramBusLiveRebindWorkObservation).work,
                { sessionBusy: false, targetWork: false, deliveryPending: false, unknown: issuedLoss || reportLost },
                "Settled delivery cannot clear an older unconfirmed command outcome"); }
              const intent = f.store.listLiveRebindings()[0]!, settledIdle = !recipientLost && !issuedLoss && !reportLost;
              const prepared = await harness!.routeRuntime.prepareLiveRebindFollowerCleanup(intent, ctx);
              if (settledIdle) assert.deepEqual(prepared, { status: "prepared", operationId: intent.request.operationId, target: f.request.binding.target,
                recipientTarget: f.request.target, leaderEpoch: "epoch" }, `Settled current recipient work yields only a non-destructive candidate ${JSON.stringify({ calls, workErrors, statusEvents, events: harness?.events })}`);
              else assert.equal(prepared, undefined, "Unknown or revoked recipient work cannot become a cleanup candidate");
              assert.deepEqual(workRequests.at(-1), { selectedCommand: workInput().selectedCommand, preparedSource },
                "Routing's request carries the exact chooser-scoped reference");
              assert.equal(readFileSync(targetOptions.path, "utf8"), recipientBytes); assert.deepEqual(f.threads.listWorkspaceBindings(), bindingsBeforeWork);
            }
            assert.deepEqual(publishedIds, delivered ? [800] : []); assert.equal(localOwnership.store.entries().length, delivered ? 1 : 0);
            if (apiRequests[0]) { assert.equal(apiRequests[0].chat_id, 7); assert.equal(apiRequests[0].message_thread_id, 42); assert.equal(apiRequests[0].parse_mode, "HTML"); assert.equal(apiRequests[0].reply_parameters, undefined); }
            assert.equal(readFileSync(`${f.path}.caller`, "utf8"), callerBytes); if (fault !== "chooser-integrated-work-stop-cleanup") assert.equal(readFileSync(f.path, "utf8"), workspaceBytes);
            await click(); await sourceWorker.waitForDrain(); await new Promise(resolve => setImmediate(resolve));
            assert.equal(apiRequests.length, recipientGone ? 0 : 1); assert.equal(calls.filter(value => value === "release").length, 1);
            assert.equal(donorRemovals, success ? 1 : 0); assert.equal(menus, 1); assert.equal(prepares, 1); assert.equal(recipientRemovals, 1); assert.deepEqual(ledger.read().leases, []);
            if (fault === "chooser-integrated-busy") { assert.deepEqual(harness!.telegramQueueStore.getQueuedItems(), busyBefore); assert.deepEqual(harness!.activeTurnRuntime.get(), busyBefore[0]);
              assert.equal(harness!.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true); assert.equal(harness!.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness!.bridgeRuntime.lifecycle.isCompactionInProgress(), true); }
          }
          if (workCase && !recipientLost) {
            const before = workRequests.length;
            assert.equal(await createChooserHarness().routeRuntime.prepareLiveRebindFollowerCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined,
              "A replacement runtime has no chooser reference; no generic request or journal absence reconstructs it");
            assert.deepEqual(workRequests.slice(before), [{ selectedCommand: undefined, preparedSource: undefined }], JSON.stringify({ calls, workErrors, statusEvents, events: harness?.events }));
          }
          assert.deepEqual(f.threads.listPendingCleanups(), []); return;
        }
        const coordinator = ThreadLiveRebind.createTelegramLiveRebindCoordinator({ request: f.request, messages: f.request.source.updateIds.map(id => originals.get(id)),
          authority: { ...f.auth, isCurrent: () => current }, restoreStore: f.store, threadStore: f.threads,
          getRecipient: () => ({ ...recipient("follower"), generation, bindingKey: recipientKey }), follower });
        const first = await coordinator.advance(); await worker.waitForDrain(); const second = await coordinator.advance(); const third = await coordinator.advance();
        const successful = ["current", "query-lost", "proof-copy", "release-lost"].includes(fault), refused = ["wrong-command", "group", "null-marker", "non-text", "album", "foreign-source", "mixed"].includes(fault), saveFailed = ["wrong-proof", "wrong-branch"].includes(fault);
        if (successful) { assert.equal(second, "released"); assert.equal(third, "released"); assert.deepEqual(caller.read().entries, []); }
        else { assert.notEqual(first, "released"); assert.notEqual(second, "released"); assert.notEqual(third, "released");
          if (fault !== "donor-after" && fault !== "donor-ack") assert.deepEqual(caller.read(), before); }
        assert.equal(donorRemovals, successful || fault.startsWith("donor-") ? 1 : 0);
        if (refused) assert.equal(calls.length, 0, "Unsupported marked input refuses before any peer call");
        assert.equal(getters, refused ? 0 : 1); assert.equal(prepares, refused ? 0 : 1); assert.equal(appends, refused ? 0 : 1);
        assert.equal(applications, refused || saveFailed ? 0 : 1); assert.equal(menus, refused || saveFailed ? 0 : 1); assert.equal(defaults, 0);
        assert.equal(calls.filter(value => value === "release").length, refused || saveFailed ? 0 : 1, "Confirmed release is never repeated for a command observation");
        assert.deepEqual(f.threads.listPendingCleanups(), []); assert.equal(caller.read().sourceCompletions, undefined);
      } finally { render.resolve(); finishApi.resolve(); await leaderRuntime?.stopPolling(); if (integrated) globalThis.fetch = originalFetch;
        if (workCase) { peerActivity.onSessionShutdown(); await peerDelivery.onSessionShutdown(); }
        await receiver.stop(); await admission.onSessionShutdown(); await sourceWorker.stop(); }

    }, "follower");
  });
}

for (const fault of ["normal", "cancel", "source-key", "group", "unbound", "cold", "authority", "context", "owner", "bad-read", "changed", "after-check", "reported", "reported-sibling", "stop"] as const) {
  test(`Live leader original preparation reuses its current deferred group without another execution (${fault})`, async () => {
    await fixture(async f => {
      const journal = Journal.createTelegramUpdateJournalStore({ path: join(dirname(f.path), "original.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "live-original" }) });
      const scope = { current: true, authority: true, context: true, generation: 1, badRead: false, changed: false };
      const originals = new Map<number, unknown>(), executed: number[] = [], ready: number[][] = [];
      const updates = f.request.source.updateIds.map(update_id => ({ update_id, message: { message_id: update_id, chat: { id: 7 }, text: "saved original" } }));
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, string>({
        journal: { ...journal, read() {
          if (scope.badRead) throw new Error("Original unreadable");
          const value = journal.read(); if (scope.changed) value.entries[0]!.update.changed = true; return value;
        } }, getJournalBindingKey: () => f.request.source.journalBindingKey, hasAuthority: () => scope.authority,
        isContextCurrent: () => scope.context, getQueueOwnerIdentity: () => ({ instanceId: "leader", processId: process.pid,
          processBirthId: `${process.pid}:original`, sessionGeneration: scope.generation }),
        async defaultHandle(update) {
          executed.push(update.update_id);
          if (f.request.source.updateIds.includes(update.update_id)) {
            originals.set(update.update_id, update.message);
            Updates.reportTelegramUpdateDeferred(update.message);
          }
        }, onQueueReceiptCommitted(receipt) { ready.push([...receipt.sourceUpdateIds]); },
      });
      if (fault === "cold") journal.appendBatch(updates);
      worker.start("ctx"); await worker.waitForDrain();
      if (fault !== "cold") { journal.appendBatch(updates); worker.signal(); await worker.waitForDrain(); }
      const messages = f.request.source.updateIds.map(id => originals.get(id));
      const request = structuredClone(f.request);
      if (fault === "source-key") request.source.journalBindingKey = "foreign";
      if (fault === "group") request.source.updateIds = [900];
      const input = { request, messages: fault === "unbound" ? updates.map(update => update.message) : messages,
        isCurrent: () => scope.current };
      try {
        if (["source-key", "group", "unbound", "cold"].includes(fault)) {
          assert.equal(ThreadLiveRebind.prepareTelegramLiveLeaderOriginal(input), undefined); return;
        }
        const before = journal.read();
        const prepared = ThreadLiveRebind.prepareTelegramLiveLeaderOriginal(input); assert.ok(prepared);
        assert.equal(prepared.confirmSaved(), true); assert.equal(worker.getState().preparedInputCount, updates.length);
        assert.equal(ThreadLiveRebind.prepareTelegramLiveLeaderOriginal(input), undefined, "Overlapping selected originals cannot get another preparation");
        assert.equal(worker.prepareLiveInput!("ctx", [900]), undefined, "The same owner slot cannot prepare a second fresh input");
        if (fault === "cancel") {
          assert.equal(prepared.cancel(), true); assert.deepEqual(journal.read(), before);
          assert.equal(prepared.beginRelease(() => true), false);
          const next = ThreadLiveRebind.prepareTelegramLiveLeaderOriginal(input); assert.ok(next); assert.equal(next.cancel(), true); return;
        }
        if (fault === "authority") scope.authority = false;
        if (fault === "context") scope.context = false;
        if (fault === "owner") scope.generation++;
        if (fault === "bad-read") scope.badRead = true;
        if (fault === "changed") scope.changed = true;
        if (fault === "stop") await worker.stop();
        if (fault === "reported" || fault === "reported-sibling") {
          Updates.reportTelegramUpdateCompleted(messages[fault === "reported" ? 0 : 1]); await Promise.resolve();
        }
        let checks = 0;
        const permitted = () => { if (fault === "after-check" && ++checks === 2) scope.current = false; return true; };
        if (fault !== "normal") {
          assert.equal(prepared.beginRelease(permitted), false); assert.deepEqual(journal.read(), before);
          assert.deepEqual(ready, []); return;
        }
        assert.equal(prepared.beginRelease(() => false), false, "Canonical/local target must be confirmed by routing");
        assert.equal(prepared.beginRelease(permitted), true);
        assert.equal(prepared.beginRelease(() => true), false, "One preparation permits one continuation, not replay");
        assert.equal(ThreadLiveRebind.prepareTelegramLiveLeaderOriginal(input), undefined, "A released original cannot acquire another grant before queue publication");
        worker.signal(); await worker.waitForDrain(); assert.deepEqual(executed, f.request.source.updateIds, "Worker never reexecutes the deferred originals");
        assert.deepEqual(journal.read(), before, "Preparation/release writes no copy or completion proof");
        const receipt = { receiptId: "live-original", queueKind: "prompt" as const, sourceUpdateIds: f.request.source.updateIds,
          journalBindingKey: f.request.source.journalBindingKey };
        assert.equal(Updates.reportTelegramQueueAdmission(messages, [receipt]), true);
        for (let attempt = 0; attempt < 20 && !ready.length; attempt++) await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(ready, [f.request.source.updateIds]); assert.equal(prepared.isOwnerCurrent(), true);
        assert.ok(journal.read().entries.every(entry => entry.state === "queued" && entry.queueReceiptId === receipt.receiptId));
        journal.appendBatch([{ update_id: 999 }]); worker.signal(); await worker.waitForDrain();
        assert.deepEqual(executed, [...f.request.source.updateIds, 999]);
      } finally { await worker.stop(); }
    }, "leader");
  });
}
for (const role of ["leader", "follower"] as const) {
  for (const fault of ["normal", "save-lost", "commit-before", "commit-after", "apply-before", "apply-after", "release-after",
    "continuation-after", "continuation-refused", "local-drift", "peer-release-lost", "source-lost", "recipient-lost", "canonical-drift", "wrong-ack", "concurrent", "single", "carrier-projection", "donor-before", "donor-after", "donor-ack"] as const) {
    if (role === "leader" && fault.startsWith("donor-")) continue;
    if ((role === "leader" && ["save-lost", "wrong-ack", "peer-release-lost", "carrier-projection"].includes(fault)) || (role === "follower" && ["continuation-after", "continuation-refused", "local-drift"].includes(fault))) continue;
    test(`Live routing coordinator joins existing save/bind/release owners (${role}, ${fault})`, async () => {
      await fixture(async f => {
        if (fault === "single") f.request.source.updateIds = [100];
        let driftOnRead = false, drifted = false;
        const sourceJournal = Journal.createTelegramUpdateJournalStore({ path: join(dirname(f.path), "caller.json"), profileName: "default",
          botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "coordinator-caller" }) });
        const originals = new Map<number, unknown>(), sourceExecuted: number[] = [], recipientExecuted: number[] = [], recipientInputs: unknown[] = [];
        let sourceCurrent = true, recipientGeneration = "registration", applications = 0, continuations = 0, commits = 0, appends = 0, donorRemovals = 0, dropped = false;
        const updates = f.request.source.updateIds.map(update_id => ({ update_id, message: { message_id: update_id, chat: { id: 7 }, text: "selected" } }));
        const sourceWorker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, string>({
          journal: { ...sourceJournal, read() {
            if (fault === "local-drift" && driftOnRead) { drifted = true; leaderTarget = structuredClone(f.request.binding.target); }
            return sourceJournal.read();
          }, removeCompletedExact(...args) {
            donorRemovals++;
            if (fault === "donor-before") throw new Error("Donor settlement reply lost before effect");
            const result = sourceJournal.removeCompletedExact(...args);
            if (fault === "donor-after") throw new Error("Donor settlement reply lost after effect");
            return fault === "donor-ack" ? { ...result, removedUpdateIds: [] } : result;
          } }, getJournalBindingKey: () => f.request.source.journalBindingKey, hasAuthority: () => true,
          getQueueOwnerIdentity: () => ({ instanceId: "leader", processId: process.pid, processBirthId: `${process.pid}:caller`, sessionGeneration: 1 }),
          async defaultHandle(update) { sourceExecuted.push(update.update_id); originals.set(update.update_id, update.message); Updates.reportTelegramUpdateDeferred(update.message); },
        });
        const protocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "coordinator", capabilities: [
          Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE] });
        const registration = createTelegramBusFollowerRegistrationState();
        registration.setRegistered(true, f.request.binding.target, { slot: "A", generation: "registration", leaderProtocol: protocol });
        let leaderTarget = structuredClone(f.request.binding.target);
        const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
        const store: Threads.TelegramWorkspaceRestore = { ...f.store,
          async commitLiveRebind(...args) {
            commits++;
            if (fault === "commit-before") throw new Error("Commit response lost before publication");
            const intent = await f.store.commitLiveRebind(...args);
            if (fault === "commit-after") throw new Error("Commit response lost after publication");
            return intent;
          },
          advanceLiveRebind(...args) {
            const result = f.store.advanceLiveRebind(...args);
            if (fault === "release-after" && !dropped) { dropped = true; throw new Error("Metadata release reply lost"); }
            return result;
          },
        };
        const localApply = async (mode: "apply" | "inspect") => {
          if (mode === "apply") {
            applications++;
            if (fault === "concurrent") { entered.resolve(); await proceed.promise; }
            if (fault === "apply-before") throw new Error("Local setter not confirmed");
            if (role === "leader") leaderTarget = structuredClone(f.request.target);
            if (fault === "apply-after" && role === "leader") throw new Error("Local setter reply lost");
            if (fault === "source-lost") sourceCurrent = false;
            if (fault === "recipient-lost") recipientGeneration = "replaced";
            if (fault === "canonical-drift") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          }
        };
        const recipientPath = join(dirname(f.path), "recipient.json"), botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "coordinator-recipient" });
        const recipientKey = Journal.createTelegramUpdateJournalBindingKey({ path: recipientPath, profileName: "default", botIdentity });
        const recipientJournal = Journal.createTelegramUpdateJournalStore({ path: recipientPath, profileName: "default", botIdentity });
        let recipientWorker!: Updates.TelegramUpdateWorkerRuntime<{ cwd: string }>;
        const ctx = { cwd: "/repo" };
        const admission = Updates.createTelegramUpdateAdmissionLifecycleRuntime<typeof ctx>({
          resolveBinding: () => ({ runtimeKey: "recipient", recoveryKey: recipientKey, journal: { ...recipientJournal,
            appendBatch(batch) { appends++; return recipientJournal.appendBatch(batch); } } }),
          createWorker(journal) { return recipientWorker = Updates.createTelegramUpdateWorkerRuntime({ journal,
            getJournalBindingKey: () => recipientKey, isContextCurrent: value => value === ctx, hasAuthority: () => true,
            async executeUpdate(update) { recipientExecuted.push(update.update_id); recipientInputs.push(structuredClone(update)); return { kind: "complete" }; } }); },
        });
        const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(dirname(f.path), "admission.json"), profileKey: "scope",
          owner: { processId: process.pid, processBirthId: `${process.pid}:coordinator` }, getProcessLiveness: () => "alive" });
        const owner = createTelegramBusFollowerLiveRebindTarget({ instanceId: "old", getContextAuthority: () => ({
          executor: f.auth.executor, operatorUserId: 7, profileBindingKey: "scope", cwd: "/repo", sessionId: "session", generation: 1, leaderProtocol: protocol }),
          readLiveRebindIntent: () => f.store.listLiveRebindings()[0], topicTargetStore: f.threads,
          registrationState: { ...registration, setRegistered(...args) { registration.setRegistered(...args);
            if (fault === "apply-after") throw new Error("Local registration reply lost"); } }, getWorkspaceAdmission: () => ledger,
        });
        const peer = createTelegramBusFollowerLiveRebindRuntime({ getAdmission: () => admission,
          async applyTarget(action, context) { await localApply(action.mode); return owner(action, context); } });
        const socketPath = Bus.getTelegramBusFollowerSocketPath("old", dirname(f.path));
        const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId: "old", getAuthSecret: () => "secret",
          getRegistrationGeneration: () => recipientGeneration, getRecipientBindingKey: () => "manual:old",
          getLiveRebindJournalBindingKey: () => recipientKey, getSessionId: () => "session",
          getContext: () => ctx, getLeaderProtocol: () => protocol, getLocalProtocol: () => protocol,
          isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true, isLiveRebindSettleEnabled: () => true,
          handleLiveRebindSave(envelope, context, current) {
            const result = peer.save(envelope, context, current);
            if (fault === "save-lost" && !dropped) { dropped = true; throw new Error("Save ACK lost"); }
            return result;
          }, handleLiveRebindApply: peer.apply, async handleLiveRebindSettle(envelope, context, current) {
            const result = await peer.settle(envelope, context, current);
            if (fault === "peer-release-lost" && !dropped) {
              dropped = true; await recipientWorker.waitForDrain(); throw new Error("Release ACK lost after source completion");
            }
            return result;
          },
          durableAdmission: { async admit() { assert.fail("Live coordinator cannot enter ordinary forwarding"); } },
        });
        let requestId = 0;
        const busControl = Bus.createTelegramBusLiveRebindController({ getFollower: () => ({ instanceId: "old", sessionId: "session", slot: "A",
          registrationGeneration: recipientGeneration, target: registration.getTarget(), busSocketPath: socketPath, protocol, connectedAtMs: 1, lastHeartbeatMs: 1 }),
          localProtocolIdentity: protocol, getAuthSecret: () => "secret", createRequestId: () => `coordinator-${++requestId}`, timeoutMs: 1000 });
        try {
          sourceWorker.start("ctx"); await sourceWorker.waitForDrain(); sourceJournal.appendBatch(updates); sourceWorker.signal(); await sourceWorker.waitForDrain();
          const before = sourceJournal.read(), messages = f.request.source.updateIds.map(id => originals.get(id));
          if (fault === "carrier-projection") {
            (messages[0] as Record<string, unknown>).text = "routed projection";
            updates[0]!.message.text = "routed projection";
          }
          if (role === "follower") { await admission.onSessionStart(ctx); await recipientWorker.waitForDrain(); await receiver.start(); }
          const coordinator = ThreadLiveRebind.createTelegramLiveRebindCoordinator({ request: f.request, messages,
            authority: { ...f.auth, isCurrent: () => sourceCurrent }, restoreStore: store, threadStore: f.threads,
            getRecipient: () => ({ ...recipient(role), generation: recipientGeneration, bindingKey: role === "leader" ? f.request.source.journalBindingKey : recipientKey }),
            leader: { apply: (_intent, mode) => localApply(mode), isApplied: () => {
              const applied = isDeepStrictEqual(leaderTarget, f.request.target);
              if (fault === "local-drift" && applied) driftOnRead = true;
              return applied;
            },
              async continue(values, current) {
                assert.equal(current(), true); assert.deepEqual(values, messages); continuations++;
                if (fault === "continuation-refused") return false;
                assert.equal(Updates.reportTelegramQueueAdmission(values, [{ receiptId: "live", queueKind: "prompt", sourceUpdateIds: f.request.source.updateIds,
                  journalBindingKey: f.request.source.journalBindingKey }]), true);
                if (fault === "continuation-after") throw new Error("Continuation reply lost");
                return true;
              } },
            follower: { async run(action) {
              const result = await busControl(action);
              return fault === "wrong-ack" && result ? { ...result, recipient: { ...result.recipient, bindingKey: "foreign" } } : result;
            } },
          });
          let first: Awaited<ReturnType<typeof coordinator.advance>>;
          if (fault === "concurrent") {
            const advancing = coordinator.advance(); await entered.promise;
            assert.equal(await coordinator.advance(), "protected"); proceed.resolve(); first = await advancing;
          } else first = await coordinator.advance();
          const retry = await coordinator.advance();
          const succeeds = ["normal", "single", "save-lost", "commit-after", "apply-after", "release-after", "peer-release-lost", "concurrent", "carrier-projection"].includes(fault);
          assert.equal(retry, succeeds ? "released" : ["source-lost", "recipient-lost", "canonical-drift"].includes(fault) ? "protected" : "unknown");
          if (fault === "local-drift") {
            assert.equal(drifted, true);
            assert.equal(f.store.listLiveRebindings()[0]?.phase, "rebound", "Revoked local target cannot publish a release grant");
          }
          assert.equal(await coordinator.advance(), retry, "Same warm attempt never replays continuation/application");
          assert.equal(commits, fault === "wrong-ack" ? 0 : 1);
          assert.equal(applications, fault === "commit-before" || fault === "wrong-ack" ? 0 : 1);
          // The lost commit response is resolved from its exact retained row, never another commit.
          if (fault === "commit-after") assert.equal(first, "unknown");
          if (role === "leader") {
            for (let attempt = 0; attempt < 20 && continuations && sourceJournal.read().entries.some(entry => entry.state !== "queued"); attempt++) await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(continuations, succeeds || ["continuation-after", "continuation-refused"].includes(fault) ? 1 : 0);
            if (!continuations || fault === "continuation-refused") assert.deepEqual(sourceJournal.read(), before, "Unknown work retains leader originals without readiness");
            else assert.ok(sourceJournal.read().entries.every(entry => entry.state === "queued"));
          } else {
            await recipientWorker.waitForDrain();
            assert.equal(appends, 1, "Lost saves reobserve the carrier without another append");
            const peerReleased = succeeds || fault.startsWith("donor-");
            assert.deepEqual(recipientExecuted, peerReleased ? f.request.source.updateIds : []);
            assert.equal(donorRemovals, peerReleased ? 1 : 0, "Only positive recipient release permits one donor CAS");
            if (fault === "carrier-projection") assert.deepEqual(recipientInputs, before.entries.map(entry => entry.update),
              "Peer payload must be captured from the exact journal owner, not mutable routed projections with equal IDs");
            if (succeeds || ["donor-after", "donor-ack"].includes(fault)) assert.deepEqual(sourceJournal.read().entries, [], "Only confirmed recipient release permits the exact donor-group settlement");
            else assert.deepEqual(sourceJournal.read(), before, "Unconfirmed recipient release retains all donor originals");
            assert.equal(sourceJournal.read().sourceCompletions, undefined, "Live donor settlement never mints a legacy Restore ACK");
          }
          assert.deepEqual(sourceExecuted, f.request.source.updateIds, "No original handler replay");
          assert.deepEqual(f.threads.listPendingCleanups(), [], "This coordinator issues no deletion");
        } finally { proceed.resolve(); await receiver.stop(); await admission.onSessionShutdown(); await sourceWorker.stop(); }
      }, role);
    });
  }
}
for (const fault of ["single", "group", "held-report", "generic", "partial", "no-report", "report-throw", "lost-before", "lost-after",
  "wrong-ack", "source-drift", "caller", "recipient", "canonical", "local", "worker", "adapter-mutation", "observation-error", "post-check-loss",
  "ambiguous-port", "missing-port"] as const) {
  test(`Live coordinator command disposition observes exact ACK without replay (${fault})`, async () => {
    await fixture(async f => {
      if (!["group", "partial"].includes(fault)) f.request.source.updateIds = [100];
      const journalPath = join(dirname(f.path), "command-originals.json");
      const journal = Journal.createTelegramUpdateJournalStore({ path: journalPath, profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "coordinator-command" }) });
      const originals = new Map<number, unknown>();
      let callerCurrent = true, generation = "1", localTarget = structuredClone(f.request.binding.target);
      let commands = 0, applications = 0, commits = 0, reads = 0, removals = 0, executions = 0;
      let report: (() => void) | undefined;
      let observing = false, localChecks = 0, errors = 0;
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, string>({
        journal: { ...journal, read() { reads++; return journal.read(); }, removeCompletedExact(...args) {
          removals++;
          if (fault === "lost-before") throw new Error("Removal unavailable before publication");
          const result = journal.removeCompletedExact(...args);
          if (fault === "lost-after") throw new Error("Removal ACK lost after publication");
          return fault === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
        } }, getJournalBindingKey: () => f.request.source.journalBindingKey, hasAuthority: () => true,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid,
          processBirthId: `${process.pid}:command`, sessionGeneration: 1 }),
        async defaultHandle(update) { executions++; originals.set(update.update_id, update.message); Updates.reportTelegramUpdateDeferred(update.message); },
      });
      try {
        worker.start("ctx"); await worker.waitForDrain();
        journal.appendBatch(f.request.source.updateIds.map(update_id => ({ update_id, message: { message_id: update_id,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/status" } })));
        worker.signal(); await worker.waitForDrain();
        const messages = f.request.source.updateIds.map(id => originals.get(id)!);
        const sources = messages.map(value => Updates.inspectTelegramDeferredSource(value)!);
        const pending = journal.read();
        const heldDelivery = Promise.withResolvers<void>();
        const leader = { async apply(intent: Threads.TelegramWorkspaceLiveRebindIntent, mode: "apply" | "inspect") {
          if (mode === "apply") { applications++; localTarget = structuredClone(intent.request.target); }
        }, isApplied: (intent: Threads.TelegramWorkspaceLiveRebindIntent) => {
          if (observing && fault === "post-check-loss" && ++localChecks === 2) callerCurrent = false;
          return isDeepStrictEqual(localTarget, intent.request.target);
        },
        complete(values: readonly unknown[], current: () => boolean) {
          commands++; assert.equal(current(), true); assert.deepEqual(values, messages);
          report = () => {
            for (let index = 0; index < values.length; index++) {
              if (fault === "partial" && index > 0) continue;
              assert.equal(Updates.reportTelegramUpdateCompleted(values[index], fault === "generic" ? undefined : sources[index]), true);
            }
          };
          if (fault === "source-drift") withTelegramFileTransaction(`${journalPath}.transaction`, () => {
            const snapshot = JSON.parse(readFileSync(journalPath, "utf8"));
            snapshot.entries[0].update.message.text = "/model";
            writeFileSync(journalPath, JSON.stringify(snapshot), { mode: 0o600 });
          });
          if (!["held-report", "no-report"].includes(fault)) report();
          if (fault === "report-throw") throw new Error("Command reply lost after completion report");
          if (fault === "adapter-mutation") (values as unknown[]).splice(0);
          return heldDelivery.promise;
        } };
        if (fault === "ambiguous-port") Object.assign(leader, { continue: async () => { assert.fail("Ambiguous branch must refuse"); } });
        if (fault === "missing-port") Reflect.deleteProperty(leader, "complete");
        const coordinator = ThreadLiveRebind.createTelegramLiveRebindCoordinator({ request: f.request, messages, restoreStore: { ...f.store,
          async commitLiveRebind(...args) { commits++; return f.store.commitLiveRebind(...args); } }, threadStore: { ...f.threads,
          withWorkspaceRestoreSnapshot(...args) {
            if (observing && fault === "observation-error") throw new Error("Canonical observation unavailable");
            return f.threads.withWorkspaceRestoreSnapshot(...args);
          } }, recordRuntimeEvent: () => { errors++; },
          authority: { ...f.auth, isCurrent: () => callerCurrent },
          getRecipient: () => ({ ...recipient("leader"), generation, bindingKey: f.request.source.journalBindingKey }), leader });
        if (fault === "adapter-mutation") {
          leader.complete = () => { assert.fail("Replacement command adapter must not issue"); };
          leader.isApplied = () => false;
        }
        if (["ambiguous-port", "missing-port"].includes(fault)) {
          assert.equal(await coordinator.advance(), "protected"); assert.equal(await coordinator.advance(), "protected");
          assert.deepEqual({ commands, commits, applications, removals }, { commands: 0, commits: 0, applications: 0, removals: 0 });
          assert.deepEqual(journal.read(), pending); assert.deepEqual(f.store.listLiveRebindings(), []);
          assert.deepEqual(f.threads.listPendingCleanups(), []); return;
        }
        assert.equal(await coordinator.advance(), "unknown", "Reporting cannot confirm removal or await held delivery");
        assert.equal(commands, 1); assert.equal(commits, 1); assert.equal(applications, 1);
        if (fault === "held-report") {
          const before = reads;
          assert.equal(await coordinator.advance(), "unknown"); assert.equal(reads, before, "Pre-report observation does not reread originals");
          report!();
        }
        for (let attempt = 0; attempt < 20; attempt++) await new Promise<void>(resolve => setImmediate(resolve));
        if (fault === "caller") callerCurrent = false;
        if (fault === "recipient") generation = "replacement";
        if (fault === "canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        if (fault === "local") localTarget = structuredClone(f.request.binding.target);
        if (fault === "worker") { await worker.stop(); worker.start("ctx"); await worker.waitForDrain(); }
        observing = true;
        const before = { reads, removals, executions };
        const result = ["single", "group", "held-report", "report-throw", "adapter-mutation"].includes(fault) ? "released"
          : ["caller", "recipient", "worker"].includes(fault) ? "protected" : "unknown";
        assert.equal(await coordinator.advance(), result);
        assert.equal(coordinator.observeCommandCompletion(), result === "released" ? "released" : "unknown", "Observation cannot issue or replay a command");
        assert.equal(await coordinator.advance(), fault === "post-check-loss" ? "protected" : result, "Reobservation cannot issue another command");
        if (fault === "observation-error") assert.equal(errors, 3, "Unavailable readback remains diagnostic, not an uncaught continuation or replay");
        assert.deepEqual({ reads, removals, executions }, before, "Issued observation does not execute, read journals or remove again");
        assert.equal(commands, 1); assert.equal(commits, 1); assert.equal(applications, 1);
        const retained = journal.read();
        if (["generic", "lost-after", "wrong-ack", "canonical", "local", "observation-error", "post-check-loss"].includes(fault)) {
          assert.deepEqual(retained.entries, [], "Source absence and valid unrelated effects cannot replace exact current ACK authority");
        }
        if (["no-report", "lost-before"].includes(fault)) assert.deepEqual(retained, pending);
        if (fault === "partial") assert.deepEqual(retained.entries.map(value => value.updateId), [101]);
        assert.equal(retained.sourceCompletions, undefined, "No persistent or legacy Restore proof");
        assert.ok(retained.entries.every(value => value.state !== "queued"), "Command completion creates no queue receipt");
        assert.deepEqual(f.threads.listPendingCleanups(), []);
        heldDelivery.resolve();
      } finally { await worker.stop(); }
    }, "leader");
  });
}

for (const fault of ["group", "single", "all-source", "reply-lost", "prelaunch-refused", "prelaunch-reply-lost", "caller", "canonical", "local", "source", "context", "owner"] as const) {
  test(`Live coordinator leader continuation uses route queue admission without replay or unrelated folding (${fault})`, async () => {
    await fixture(async f => {
      if (fault === "single") f.request.source.updateIds = [100];
      const ctx = { cwd: "/repo" }, originals = new Map<number, TestMessage>();
      const journalPath = join(dirname(f.path), "route-originals.json");
      const journal = Journal.createTelegramUpdateJournalStore({ path: journalPath,
        profileName: "default", botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "live-route-originals" }) });
      let sourceCurrent = true, contextCurrent = true, ownerUserId = 7, executions = 0, admissions = 0, calls = 0;
      const local = Threads.createTelegramLeaderThreadStateRuntime();
      local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads,
        configStore: { get: () => ({}), getAllowedUserId: () => ownerUserId, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => f.request.source.journalBindingKey, getSessionGeneration: () => 1,
        isContextActive: value => value === ctx && contextCurrent,
        async processInbound(files, rawText) {
          // A real asynchronous inbound boundary, not a synchronous coordinator fixture continuation.
          await new Promise<void>(resolve => setImmediate(resolve));
          if (fault === "caller") sourceCurrent = false;
          if (fault === "context") contextCurrent = false;
          if (fault === "owner") ownerUserId = 8;
          if (fault === "local") local.set({ target: f.request.binding.target, slot: "A" });
          if (fault === "canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "source") withTelegramFileTransaction(`${journalPath}.transaction`, () => {
            const snapshot = JSON.parse(readFileSync(journalPath, "utf8"));
            snapshot.entries[0].update.message.text = "changed journal original";
            writeFileSync(journalPath, JSON.stringify(snapshot), { mode: 0o600 });
          });
          return { rawText, promptFiles: files, handlerOutputs: [], handledFiles: [] };
        },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated", reactionSuppressionEmoji: "👎" };
      const active = { ...old, replyToMessageId: 91, sourceMessageIds: [91] };
      const waiting = { ...old, queueOrder: 92, laneOrder: 92, sourceMessageIds: [92] };
      harness.telegramQueueStore.setQueuedItems([old, waiting]);
      harness.activeTurnRuntime.set(active);
      harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal, getJournalBindingKey: () => f.request.source.journalBindingKey, hasAuthority: () => true,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:route-live`, sessionGeneration: 1 }),
        isContextCurrent: value => value === ctx,
        async defaultHandle(update) { executions++; originals.set(update.update_id, update.message!); Updates.reportTelegramUpdateDeferred(update.message); },
        onQueueReceiptCommitted() { admissions++; },
      });
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch(f.request.source.updateIds.map(update_id => ({ update_id, message: { message_id: update_id,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
          ...(fault === "all-source" ? {} : { message_thread_id: f.request.target.threadId }), text: `selected ${update_id}` } })));
        worker.signal(); await worker.waitForDrain();
        const messages = f.request.source.updateIds.map(id => originals.get(id)!);
        const coordinator = ThreadLiveRebind.createTelegramLiveRebindCoordinator({ request: f.request, messages, restoreStore: f.store, threadStore: f.threads,
          authority: { ...f.auth, isCurrent: () => sourceCurrent },
          getRecipient: () => ({ ...recipient("leader"), bindingKey: f.request.source.journalBindingKey }),
          ...(fault.startsWith("prelaunch-") ? { async cleanupBeforeRelease(intent: Threads.TelegramWorkspaceLiveRebindIntent) {
            if (fault === "prelaunch-refused") return false;
            const issued = f.store.advanceLiveRebind(intent, "issue-cleanup", f.auth)!;
            return !!f.store.advanceLiveRebind(issued, "confirmed", f.auth);
          } } : {}),
          leader: { async apply(intent, mode) { if (mode === "apply") local.set({ target: intent.request.target, slot: "A" }); },
            isApplied: intent => isDeepStrictEqual(local.getTarget(), intent.request.target),
            async continue(values, current) {
              calls++;
              const admitted = await harness.routeRuntime.continueLiveRebindPrompt(values as TestMessage[], ctx, f.request.target, current);
              if (fault === "reply-lost" || fault === "prelaunch-reply-lost") throw new Error("Queue admission reply lost after effect");
              return admitted;
            } },
        });
        const success = ["group", "single", "all-source"].includes(fault), queued = success || fault === "reply-lost" || fault === "prelaunch-reply-lost";
        assert.equal(await coordinator.advance(), success ? "released" : "unknown", JSON.stringify(harness.events));
        const retry = await coordinator.advance();
        assert.equal(retry, success ? "released" : fault === "caller" ? "protected" : "unknown");
        assert.equal(calls, fault === "prelaunch-refused" ? 0 : 1, "Refused cleanup never releases input; issued continuation never replays after lost caller/queue authority");
        if (fault.startsWith("prelaunch-")) assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, fault === "prelaunch-refused" ? "held" : "issued");
        for (let attempt = 0; attempt < 20 && queued && admissions === 0; attempt++) await new Promise<void>(resolve => setImmediate(resolve));
        const items = harness.telegramQueueStore.getQueuedItems();
        assert.equal(items.length, queued ? 3 : 2);
        assert.equal(items[0], old, "Keep suppressed/priority unrelated physical work, never history-fold it");
        assert.equal(items[1], waiting, "Preserve unrelated work beyond the Pi-owned pending head");
        assert.deepEqual(harness.activeTurnRuntime.get(), active);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(executions, messages.length, "Selected originals never reexecute through the update handler");
        assert.equal(admissions, queued ? 1 : 0);
        assert.equal(harness.events.filter(event => event === "dispatch").length, queued ? 1 : 0, "Only the ordinary dispatcher is requested");
        if (queued) {
          const turn = items[2] as Queue.PendingTelegramTurn;
          assert.deepEqual(turn.target, f.request.target);
          assert.deepEqual(turn.admissionReceipts?.[0]?.sourceUpdateIds, f.request.source.updateIds);
          assert.equal(turn.admissionReceipts?.[0]?.journalBindingKey, f.request.source.journalBindingKey);
          assert.ok(journal.read().entries.every(entry => entry.state === "queued"));
          assert.deepEqual(turn.sourceMessageIds, fault === "all-source" ? [0] : f.request.source.updateIds);
          assert.equal(turn.replyToMessageId, fault === "all-source" ? 0 : f.request.source.updateIds[0]);
        } else assert.ok(journal.read().entries.every(entry => entry.state === "pending"));
        assert.equal(journal.read().sourceCompletions, undefined);
        assert.deepEqual(f.threads.listPendingCleanups(), []);
      } finally { await worker.stop(); }
    });
  });
}

async function retainLiveChooserIsolation(store: Threads.TelegramTopicTargetStore, path: string, fault: string) {
  if (!fault.startsWith("isolation-")) return () => {};
  const target = { chatId: 7, threadId: fault === "isolation-binding" ? 42 : 80 };
  const identity = Threads.createTelegramWorkspaceBindingIdentity("/neighbor", 0, "neighbor-session")!;
  store.upsert({ profileKey: "manual:neighbor", owner: { kind: "manual-follower", instanceId: "neighbor" },
    instanceId: "neighbor", target, status: "active", slot: "B", threadName: "Birch", createdAtMs: 1, updatedAtMs: 1 });
  store.upsertWorkspaceBinding({ ...identity, target, slot: "B", threadName: "Birch", updatedAtMs: 1 });
  const claim = fault === "isolation-claim"
    ? store.claimWorkspaceIdentity("/repo", "contender", "old", { existingBindingOnly: true, sessionId: "session" }) : undefined;
  if (fault === "isolation-claim") assert.ok(claim, "The same-session competing claim must be real, not a mock refusal");
  await store.persist();
  const record = store.getByProfileKey("manual:neighbor"), binding = store.getWorkspaceBinding("/neighbor", undefined, "neighbor-session");
  assert.ok(record); assert.ok(binding);
  const before = JSON.parse(readFileSync(path, "utf8"));
  const diskRecord = before.threads.find((value: Threads.TelegramTopicTargetRecord) => value.instanceId === "neighbor");
  const diskBinding = before.workspaceBindings.find((value: Threads.TelegramWorkspaceThreadBinding) => value.bindingKey === identity.bindingKey);
  assert.ok(diskRecord); assert.ok(diskBinding);
  return () => {
    assert.deepEqual(store.getByProfileKey("manual:neighbor"), record, "The selected attempt cannot mutate another live owner");
    assert.deepEqual(store.getWorkspaceBinding("/neighbor", undefined, "neighbor-session"), binding, "Independent binding identity/slot/target stays intact");
    const snapshot = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(snapshot.threads.find((value: Threads.TelegramTopicTargetRecord) => value.instanceId === "neighbor"),
      diskRecord, "Canonical publication preserves the neighbor, not merely its warm projection");
    assert.deepEqual(snapshot.workspaceBindings.find((value: Threads.TelegramWorkspaceThreadBinding) => value.bindingKey === identity.bindingKey),
      diskBinding);
    if (claim) {
      assert.equal(store.claimWorkspaceIdentity("/repo", "challenger", undefined, { existingBindingOnly: true, sessionId: "session" }), undefined,
        "A refused live selection cannot erase the contender's claim");
      assert.deepEqual(store.claimWorkspaceIdentity("/repo", "contender", undefined, { existingBindingOnly: true, sessionId: "session" }), claim);
    }
  };
}

async function withLiveChooserProfileFixture(
  run: (f: Parameters<Parameters<typeof fixture>[0]>[0] & { assertOtherProfile: () => void; otherJournalKey?: string }) => Promise<void>,
  role: "leader" | "follower", consolidated: boolean,
) {
  await fixture(async f => {
    if (!consolidated) return run({ ...f, assertOtherProfile() {} });
    const path = join(dirname(f.path), "shared-state.json");
    const owners = ["default", "work"].map(profile => createTelegramLockRuntime({ statePath: path, key: profile,
      instanceId: `profile-${profile}`, pid: process.pid, isProcessAlive: () => true }));
    const stores = owners.map((owner, index) => {
      assert.equal(owner.acquire({ cwd: "/repo" }).ok, true);
      return Threads.createTelegramTopicTargetStore({ path, telegramProfile: index ? "work" : "default", getNowMs: () => 1000,
        consolidated: { captureAuthority() {
          const epoch = owner.getOwnedLeaderEpoch();
          return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
        }, publishIfOwned: owner.publishStateSectionIfOwned! } });
    });
    const [threads, other] = stores as [Threads.TelegramTopicTargetStore, Threads.TelegramTopicTargetStore];
    for (const [index, store] of stores.entries()) {
      await store.load();
      // Deliberately collide session/CWD/slot/instance and destination address across bot profiles.
      const target = index ? f.request.target : f.request.binding.target;
      const owner = f.request.owner.owner;
      assert.ok(owner?.kind === "leader" || owner?.kind === "manual-follower");
      store.upsert({ ...f.request.owner, owner: { ...owner, telegramProfile: index ? "work" : "default" }, target });
      store.upsertWorkspaceBinding({ ...f.request.binding, target });
      await store.persist();
    }
    const options = { path: join(dirname(path), "other-profile-originals.json"), profileName: "work",
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "other-profile-bot" }) };
    const journal = Journal.createTelegramUpdateJournalStore(options), otherJournalKey = Journal.createTelegramUpdateJournalBindingKey(options);
    const ctx = { cwd: "/repo" }, receipt = { receiptId: "other-profile-receipt", queueKind: "prompt" as const,
      journalBindingKey: otherJournalKey, sourceUpdateIds: [100] };
    let executions = 0;
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & TestUpdate, TestContext>({
      journal, getJournalBindingKey: () => otherJournalKey, hasAuthority: () => true, isContextCurrent: value => value === ctx,
      getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:other-profile`, sessionGeneration: 1 }),
      async defaultHandle(update) { executions++; assert.equal(Updates.reportTelegramQueueAdmission([update.message!], [receipt]), true); },
    });
    try {
      worker.start(ctx); await worker.waitForDrain();
      journal.appendBatch([{ update_id: 100, message: { message_id: 100, message_thread_id: 42, chat: { id: 7, type: "private" },
        from: { id: 7, is_bot: false }, text: "other profile accepted input" } }]);
      worker.signal(); await worker.waitForDrain();
      assert.equal(journal.read().entries[0]?.state, "queued");
      const claim = other.claimWorkspaceIdentity("/repo", "profile-contender", "old", { existingBindingOnly: true, sessionId: "session" });
      assert.ok(claim);
      const before = readTelegramRuntimeState(path).profiles.work, original = readFileSync(options.path, "utf8");
      const records = other.list(), bindings = other.listWorkspaceBindings();
      const open: typeof f.open = (overrides = {}) => {
        const { threadStore = threads, ...scope } = overrides;
        return threadStore.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000, ...scope });
      };
      await run({ ...f, path, threads, open, store: open(), request: { ...f.request, owner: threads.list()[0]!, binding: threads.listWorkspaceBindings()[0]! },
        otherJournalKey, assertOtherProfile() {
          assert.deepEqual(readTelegramRuntimeState(path).profiles.work, before, "Selected-profile publication preserves every foreign profile section");
          assert.equal(readFileSync(options.path, "utf8"), original, "Equal source IDs/targets cannot settle or rewrite another profile's exact receipt");
          assert.deepEqual(other.list(), records); assert.deepEqual(other.listWorkspaceBindings(), bindings);
          assert.deepEqual(other.claimWorkspaceIdentity("/repo", "profile-contender", undefined, { existingBindingOnly: true, sessionId: "session" }), claim);
          assert.equal(other.claimWorkspaceIdentity("/repo", "challenger", undefined, { existingBindingOnly: true, sessionId: "session" }), undefined);
          assert.equal(executions, 1, "Other-profile work never reexecutes");
        } });
    } finally { await worker.stop(); }
  }, role);
}

for (const scenario of ["pre-dispatch-template", "pre-dispatch-template-busy", "pre-dispatch-continue", "pre-dispatch-continue-busy", "normal", "busy", "clock", "clock-busy", "apply-before", "apply-after", "receipt-lost", "caller", "source", "session", "canonical", "no-local", "follower", "command", "inactive",
  "profile-neighbor", "profile-journal",
  "isolation-binding", "isolation-binding-late", "isolation-claim", "isolation-neighbor",
  "template", "template-busy", "template-changed", "template-source", "template-caller", "template-session", "template-receipt-lost", "template-follower", "template-shadow", "forwarded-template-syntax",
  "continue", "continue-busy", "continue-source", "continue-caller", "continue-session", "continue-order", "continue-receipt-lost", "continue-follower",
  "group", "group-busy", "group-source", "group-receipt-lost", "extension-command", "extension-prompt", "extension-group", "extension-legacy-group",
  "guard-model", "guard-pending", "guard-compaction", "guard-dispatch"] as const) {
  test(`Admitted live chooser composes leader originals canonical/local target and ordinary prompt admission (${scenario})`, async () => {
    const prelaunch = scenario.startsWith("pre-dispatch-");
    const fault = scenario === "pre-dispatch-template" ? "template" : scenario === "pre-dispatch-template-busy" ? "template-busy" :
      scenario === "pre-dispatch-continue" ? "continue" : scenario === "pre-dispatch-continue-busy" ? "continue-busy" : scenario;
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-live-leader" });
      let foreignJournal = false;
      const journalPath = join(dirname(f.path), "chooser-originals.json");
      const queueCommand = fault.startsWith("template") || fault.startsWith("continue");
      const sourceBinding = queueCommand ? Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "default",
        getBotToken: () => "admitted-live-leader", getBotId: () => undefined, getJournalPath: () => journalPath,
        getQueueRuntimeIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:live-chooser`, sessionGeneration: 1 }),
        withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dirname(f.path), "journals.transaction")) })() : undefined;
      const journal = sourceBinding?.journal ?? Journal.createTelegramUpdateJournalStore({ path: journalPath, profileName: "default", botIdentity });
      const key = Journal.createTelegramUpdateJournalBindingKey({ path: journalPath, profileName: "default", botIdentity });
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:live-chooser` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime();
      local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      const choosers: string[] = [], effects: string[] = [], originals = new Map<number, TestMessage>();
      let enabled = fault !== "inactive", sessionId = "session", applications = 0, admissions = 0, dropped = false, callbacks = 200;
      let snapshots = 0, assertIsolation = () => {};
      const isolationStore: Threads.TelegramWorkspaceRestore = { ...f.store, async commitLiveRebind(...args) {
        if (fault === "isolation-binding-late") assertIsolation = await retainLiveChooserIsolation(f.threads, f.path, "isolation-binding");
        return f.store.commitLiveRebind(...args);
      } };
      const isTemplate = fault.startsWith("template"), isContinue = fault.startsWith("continue"), isExtension = fault.startsWith("extension-");
      const grouped = fault.startsWith("group") || isExtension && fault.endsWith("group"), selectedIds = grouped ? [100, 101] : [100];
      const busy = fault === "busy" || fault === "clock-busy" || fault === "template-busy" || fault === "continue-busy" || fault === "group-busy" || isExtension;
      // Guard cases compose the real queue dispatcher: Pi model/tool work, Pi pending messages, compaction or pending dispatch.
      const guard = fault.startsWith("guard-") ? fault.slice("guard-".length) : undefined;
      let guardHeld = !!guard, settlement: ReturnType<typeof Updates.createTelegramQueueAdmissionSettlementMuxRuntime<TestContext>> | undefined;
      let extensionCalls = 0;
      const unregister = isExtension ? Commands.registerTelegramCommand({ name: "selected_template",
        ...(fault === "extension-group" ? { selected: { prepare() { assert.fail("Grouped commands cannot prepare a single-input producer"); } } } : {}),
        async handler(command) {
        extensionCalls++;
        if (fault === "extension-prompt") await command.enqueuePrompt(`Generated ${command.args}`);
        else await command.reply(`Handled ${command.args}`);
      } }) : fault === "template-shadow" ? Commands.registerTelegramCommand({ name: "selected_template",
        handler() { assert.fail("Extension command cannot borrow selected-template continuation"); } }) : undefined;
      const templatePath = join(dirname(f.path), "selected-template.md");
      writeFileSync(templatePath, "---\ndescription: Selected test\n---\nExecute $1 then $ARGUMENTS", { mode: 0o600 });
      const harness = createRouteHarness({ instanceId: "old",
        getCommands: () => [{ name: "selected-template", source: "prompt", sourceInfo: { path: templatePath } }],
        threadStore: { ...f.threads, withWorkspaceRestoreSnapshot(intent, observe) {
        if (fault === "canonical" && ++snapshots === 2) withTelegramFileTransaction(`${f.path}.transaction`, () => {
          const snapshot = JSON.parse(readFileSync(f.path, "utf8"));
          snapshot.threads = snapshot.threads.filter((row: Threads.TelegramTopicTargetRecord) => row.instanceId !== "old");
          writeFileSync(f.path, JSON.stringify(snapshot), { mode: 0o600 });
        });
        return f.threads.withWorkspaceRestoreSnapshot(intent, observe);
      } }, getWorkspaceRestoreStore: () => isolationStore,
        getAdmissionJournalBinding: () => foreignJournal ? f.otherJournalKey : key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => enabled,
        getLiveThreadTargets: () => [f.request.binding.target],
        workspaceRestoreRecipient: { getSessionId: () => sessionId, getCwd: () => "/repo",
          getLeaderIdentity: () => fault === "no-local" ? undefined : local.getIdentity(), followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        },
        setCurrentLeaderIdentity(identity) {
          assert.ok(ledger.read().leases.length > 0, "Actual Workspace admission spans local application");
          applications++;
          if (fault === "apply-before") throw new Error("Setter reply lost before effect");
          local.set(identity);
          if (fault === "apply-after" && !dropped) { dropped = true; throw new Error("Setter reply lost after effect"); }
        },
        async processInbound(files, rawText) {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (fault === "caller" || fault === "template-caller" || fault === "continue-caller") enabled = false;
          if (fault === "session" || fault === "template-session" || fault === "continue-session") sessionId = "replacement";
          if (fault === "profile-journal") foreignJournal = true;
          if (fault === "template-changed") writeFileSync(templatePath, "Replacement template body", { mode: 0o600 });
          if (fault === "source" || fault === "template-source" || fault === "continue-source" || fault === "group-source") withTelegramFileTransaction(`${journalPath}.transaction`, () => {
            const snapshot = JSON.parse(readFileSync(journalPath, "utf8"));
            const entry = snapshot.entries.find((entry: { updateId: number }) => entry.updateId === (grouped ? 101 : 100));
            if (grouped) entry.update.message.caption = "changed group sibling";
            else entry.update.message.text = "changed source";
            writeFileSync(journalPath, JSON.stringify(snapshot), { mode: 0o600 });
          });
          return { rawText, promptFiles: files, handledFiles: [], handlerOutputs: [] };
        },
        async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          effects.push(method);
          if (method === "deleteForumTopic") {
            assert.equal(prelaunch, true); assert.equal(admissions, 0);
            assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
            assert.equal(journal.read().entries.find(entry => entry.updateId === 100)?.state, "pending");
          }
          return true as never;
        },
        ...(guard ? { isIdle: () => !(guard === "model" && guardHeld), hasPendingMessages: () => guard === "pending" && guardHeld,
          queueAdmission: { getSettlement: () => settlement, hasPendingQueueMutationForItem: () => false } } : {}),
      });
      if (prelaunch) {
        harness.routingDeps.canUsePreDispatchRebind = () => true;
        harness.routingDeps.liveRebindCleanupSchedule = { delaysMs: [10], intervalMs: 60_000, windowMs: 600_000 };
        harness.routingDeps.workspaceRestoreRecipient!.observeLeaderWork = () => ({ sessionBusy: busy, targetWork: busy, deliveryPending: false, unknown: false });
      }
      if (guard === "compaction") harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      if (guard === "dispatch") harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      if (busy) {
        harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old);
        harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
        harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      }
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:live-chooser`, sessionGeneration: 1 }),
        async defaultHandle(update, current, execution) {
          if (update.message) originals.set(update.update_id!, update.message);
          await harness.routeRuntime.handleUpdate(update, current, execution);
        }, beforeQueueReceiptPublished: queueCommand ? harness.routeRuntime.prepareHeldQueueReceipt : undefined,
        onQueueReceiptCommitted() { admissions++; if (fault === "receipt-lost" || fault === "template-receipt-lost" || fault === "continue-receipt-lost" || fault === "group-receipt-lost") throw new Error("Receipt hint lost after publication"); },
        expireRoutingInput: fault === "clock" || fault === "clock-busy" ? harness.routeRuntime.expireRoutingInput : undefined,
      });
      if (guard) settlement = Updates.createTelegramQueueAdmissionSettlementMuxRuntime([Updates.createTelegramQueueAdmissionSettlementRuntime(worker)]);
      if (fault === "continue-order") {
        const allocate = harness.bridgeRuntime.queue.allocateControlOrder;
        harness.bridgeRuntime.queue.allocateControlOrder = () => { enabled = false; return allocate(); };
      }
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbacks++, callback_query: { id: `live-${callbacks}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      try {
        worker.start(ctx); await worker.waitForDrain();
        const selected = selectedIds.map(update_id => ({ update_id, message: { message_id: update_id, message_thread_id: 42,
          chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false },
          ...(fault === "forwarded-template-syntax" ? { forward_origin: { type: "user", sender_user: { id: 88, username: "alice" } } } : {}),
          ...(grouped ? { caption: isExtension ? '/selected_template "quoted argument" tail' : `selected live input ${update_id}`, media_group_id: "live-leader-group" }
            : { text: isTemplate || isExtension || fault === "forwarded-template-syntax" ? '/selected_template "quoted argument" tail' : isContinue ? "/continue" : fault === "command" ? "/stop" : "selected live input" }) } }));
        journal.appendBatch(selected);
        worker.signal(); await worker.waitForDrain();
        if (grouped) {
          await new Promise<void>(resolve => setTimeout(resolve, 1250));
          assert.equal(choosers.length, 1, "One admitted chooser owns the complete selected album");
          journal.appendBatch([{ update_id: 150, message: { message_id: 150, message_thread_id: 42,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "unselected sibling" } }]);
          worker.signal(); await worker.waitForDrain();
          assert.equal(choosers.length, 2, "An unrelated pending input keeps its own chooser");
        }
        const unrelated = journal.read().entries.find(entry => entry.updateId === 150);
        if (fault !== "isolation-binding-late") assertIsolation = await retainLiveChooserIsolation(f.threads, f.path, fault);
        const beforeIsolation = journal.read().entries.filter(entry => selectedIds.includes(entry.updateId));
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        await click(`reroutenew:${rerouteId}:10`);
        const afterFirst = journal.read();
        await click(`reroutenew:${rerouteId}:10`);
        if (!fault.startsWith("isolation-") && !isExtension && !["inactive", "command", "follower", "template-follower", "template-shadow", "continue-follower"].includes(fault)) await click(`reroute:${rerouteId}:10`);
        const succeeded = !!guard || ["normal", "busy", "clock", "clock-busy", "apply-after", "receipt-lost", "template", "template-busy", "template-receipt-lost", "forwarded-template-syntax", "continue", "continue-busy", "continue-receipt-lost", "group", "group-busy", "group-receipt-lost", "isolation-neighbor", "profile-neighbor"].includes(fault);
        assert.equal(applications, isExtension || ["inactive", "command", "follower", "template-follower", "template-shadow", "continue-follower", "no-local", "canonical", "isolation-binding", "isolation-binding-late", "isolation-claim"].includes(fault) ? 0 : 1, JSON.stringify(harness.events));
        assert.equal(admissions, succeeded ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, (busy ? 1 : 0) + (succeeded ? 1 : 0));
        assert.equal(originals.size, selectedIds.length + (grouped ? 1 : 0), "Original update handler is never replayed");
        if (grouped) assert.deepEqual(journal.read().entries.find(entry => entry.updateId === 150), unrelated,
          "Group continuation cannot consume or rewrite an unrelated deferred source");
        assert.equal(f.threads.listPendingCleanups().length, 0);
        assert.equal(effects.filter(method => method === "deleteForumTopic").length, prelaunch && !busy ? 1 : 0);
        assert.equal(effects.includes("closeForumTopic"), false);
        if (succeeded) {
          assert.deepEqual(local.getTarget(), f.request.target);
          assert.equal(f.store.listLiveRebindings()[0]?.phase, prelaunch && !busy ? "finished" : "released");
          if (prelaunch) assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "accepted");
          assert.equal(effects.filter(method => method === "editForumTopic").length, 1,
            "Restore renames the tab to its new owner's display title");
          const turn = harness.telegramQueueStore.getQueuedItems().find(item =>
            item.kind === "prompt" && item.admissionReceipts?.some(receipt => receipt.sourceUpdateIds.includes(100))) as Queue.PendingTelegramTurn;
          assert.deepEqual(turn.target, f.request.target); assert.deepEqual(turn.admissionReceipts?.[0]?.sourceUpdateIds, selectedIds);
          if (grouped) {
            assert.deepEqual(turn.sourceMessageIds, selectedIds);
            assert.deepEqual(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.update), selected,
              "Group admission retains both exact journal originals");
            assert.ok(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).every(entry => entry.state === "queued"));
          }
          assert.equal(turn.admissionReceipts?.[0]?.journalBindingKey, key);
          assert.equal(journal.read().entries.find(entry => entry.updateId === 100)?.state, "queued");
          if (fault === "clock" || fault === "clock-busy") {
            assert.equal(beforeIsolation[0]!.routingInput?.phase, "waiting");
            assert.equal(journal.read().entries.find(entry => entry.updateId === 100)?.routingInput?.phase, "selected");
            assert.deepEqual(journal.read().entries.find(entry => entry.updateId === 100)?.update, selected[0],
              "Real clock selection/admission preserves the exact original payload");
          }
          if (isContinue) {
            assert.equal(turn.queueLane, "control"); assert.equal(turn.statusSummary, "continue");
            assert.equal(turn.historyText, "continue"); assert.ok(!turn.historyText.includes("/continue"));
            assert.equal((journal.read().entries.find(entry => entry.updateId === 100)!.update.message as TestMessage).text, "/continue");
            assert.equal(harness.events.some(event => event.startsWith("abort") || event.startsWith("clear")), false);
          }
          if (fault === "forwarded-template-syntax") {
            assert.match(turn.historyText, /\[forward\|from:alice\]/u);
            assert.ok(turn.historyText.includes('/selected_template "quoted argument" tail'));
            assert.doesNotMatch(turn.historyText, /Execute quoted argument/u);
          }
          if (isTemplate) {
            assert.ok(turn.historyText.includes("Execute quoted argument then quoted argument tail"), "Command owner expands args/frontmatter exactly once into admitted content");
            assert.ok(!turn.historyText.includes("/selected_template"), "Command text is not borrowed as a raw prompt");
            assert.equal(turn.replyToMessageId, 100);
            assert.equal(journal.read().entries.find(entry => entry.updateId === 100)?.update.message &&
              (journal.read().entries.find(entry => entry.updateId === 100)!.update.message as TestMessage).text,
              '/selected_template "quoted argument" tail', "Template expansion never rewrites retained original bytes");
          }
        } else {
          assert.ok(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).every(entry => entry.state === "pending"),
            "A changed sibling refuses the entire group before queue admission");
          if (fault === "apply-before") assert.deepEqual(local.getTarget(), f.request.binding.target);
        }
        if (guard) {
          harness.queueBinding!.dispatchNext(ctx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(harness.events.filter(event => event === "queue-model-send").length, 0, "A held dispatch guard keeps the rebound input queued");
          assert.equal(journal.read().entries.find(entry => entry.updateId === 100)?.state, "queued");
        }
        if (busy) {
          assert.ok(harness.telegramQueueStore.getQueuedItems().includes(old)); assert.deepEqual(harness.activeTurnRuntime.get(), old);
          assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
          assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        }
        assertIsolation(); f.assertOtherProfile();
        if (isExtension) {
          assert.equal(extensionCalls, 0, "Neither command-only nor generated-prompt handlers may discover admission after binding");
          assert.deepEqual(local.getTarget(), f.request.binding.target);
          assert.deepEqual(f.threads.getWorkspaceBinding("/repo", undefined, "session"), f.request.binding);
          assert.equal(f.store.listLiveRebindings().length, 0, "Missing producer completion/admission authority refuses before creating an operation");
          assert.deepEqual(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation,
            "Repeated selection cannot freeze, complete, queue or dispose an unsupported extension original");
          assert.equal(journal.read().sourceCompletions, undefined);
          assert.equal(harness.events.some(event => event.startsWith("reply:Handled") || event === "reply:Command failed."), false);
        }
        if (fault === "profile-journal") {
          assert.deepEqual(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation);
          assert.deepEqual(local.getTarget(), f.request.target, "Lost source namespace does not undo the published binding");
          assert.equal(f.store.listLiveRebindings()[0]?.phase, "released", "Release metadata is not proof of queue admission");
        }
        if (fault.startsWith("isolation-") && fault !== "isolation-neighbor") {
          assert.deepEqual(local.getTarget(), f.request.binding.target);
          assert.deepEqual(f.threads.getWorkspaceBinding("/repo", undefined, "session"), f.request.binding);
          assert.deepEqual(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation,
            "Competing authority refuses without disposing or admitting the original");
          assert.equal(f.store.listLiveRebindings().length, 0);
        }
        if (fault !== "apply-after") assert.deepEqual(journal.read().entries.filter(entry => selectedIds.includes(entry.updateId)),
          afterFirst.entries.filter(entry => selectedIds.includes(entry.updateId)), "Later choices cannot replay or cancel any selected original");
        if (guard) {
          guardHeld = false;
          if (guard === "compaction") harness.bridgeRuntime.lifecycle.setCompactionInProgress(false);
          if (guard === "dispatch") harness.bridgeRuntime.lifecycle.setDispatchPending(false);
          harness.queueBinding!.dispatchNext(ctx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(harness.events.filter(event => event === "queue-model-send").length, 1, "Released guards dispatch the rebound input once, ordinarily");
          harness.queueBinding!.dispatchNext(ctx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(harness.events.filter(event => event === "queue-model-send").length, 1, "Handed-off input is not dispatched again");
          assert.equal(journal.read().entries.some(entry => entry.updateId === 100), false, "Ordinary hand-off settles the exact receipt");
          assert.deepEqual(local.getTarget(), f.request.target); assert.equal(f.store.listLiveRebindings()[0]?.phase, "released");
        }
      } finally { await worker.stop(); unregister?.(); }
    }, fault === "follower" || fault === "template-follower" || fault === "continue-follower" ? "follower" : "leader", fault.startsWith("profile-") || fault.startsWith("extension-"));
  });
}

for (const fault of ["idle", "local", "telegram", "all-source", "context-loss", "operator-loss", "canonical-loss", "local-loss",
  "response-loss", "transport-failed", "lost-before", "lost-after", "wrong-ack", "abort-loss", "abort-throw", "source", "follower", "inactive", "apply-after"] as const) {
  test(`Admitted live abort chooser preserves command semantics and separates exact disposal from reply (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "abort-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-abort" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:abort` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime();
      local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let contextCurrent = true, userId = 7, applications = 0, aborts = 0, removals = 0, executions = 0, admissions = 0, dropApply = true;
      const delivery = Promise.withResolvers<void>(), choosers: string[] = [], requests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(String(init?.body))); await delivery.promise;
        if (fault === "response-loss") contextCurrent = false;
        if (fault === "transport-failed") return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), { status: 400 });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 800 + requests.length } }));
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }, { text: "abort-tail" }],
        sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        configStore: { get: () => ({}), getAllowedUserId: () => userId, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && contextCurrent, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        },
        setCurrentLeaderIdentity(identity) {
          assert.ok(ledger.read().leases.length > 0); applications++; local.set(identity);
          if (fault === "source") withTelegramFileTransaction(`${options.path}.transaction`, () => {
            const snapshot = JSON.parse(readFileSync(options.path, "utf8")); snapshot.entries.find((row: { updateId: number }) => row.updateId === 100).update.message.text = "/stop";
            writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
          });
          if (fault === "apply-after" && dropApply) { dropApply = false; throw new Error("Application reply lost"); }
        },
        sendTextReply: rendered.sendTextReply,
        async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      harness.telegramQueueStore.setQueuedItems([old]);
      harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1); harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      if (fault === "telegram") { harness.activeTurnRuntime.set(old); harness.activeTurnRuntime.markNextAbortAnnouncement(); }
      if (fault !== "idle") harness.bridgeRuntime.abort.setHandler(() => {
        aborts++;
        if (fault === "abort-loss") contextCurrent = false;
        if (fault === "abort-throw") throw new Error("Abort result lost");
      });
      const originals = new Map<number, TestMessage>();
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, removeCompletedExact(...args) {
          if (args[0].includes(100)) {
            removals++; if (fault === "lost-before") throw new Error("Removal unavailable");
            const result = journal.removeCompletedExact(...args);
            if (fault === "lost-after") throw new Error("Removal ACK lost");
            return fault === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
          }
          return journal.removeCompletedExact(...args);
        } }, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:abort`, sessionGeneration: 1 }),
        async defaultHandle(update, current, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, current, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `abort-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/abort retained args" } }]);
        worker.signal(); await worker.waitForDrain();
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        await click(`reroutenew:${rerouteId}:10`); await flush();
        if (fault === "apply-after") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        const issued = !["source", "follower", "inactive"].includes(fault);
        const reported = issued && !["abort-loss", "abort-throw"].includes(fault);
        const ack = reported && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
        assert.equal(applications, ["follower", "inactive"].includes(fault) ? 0 : 1);
        assert.equal(aborts, issued && fault !== "idle" ? 1 : 0); assert.equal(removals, reported ? 1 : 0);
        assert.equal(requests.length, reported ? 1 : 0); assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.equal(ledger.read().leases.length, 0, "Held reply cannot retain chooser admission or source disposal");
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !reported || fault === "lost-before");
        assert.equal(journal.read().sourceCompletions, undefined);
        if (reported) {
          await click(`reroutenew:${rerouteId}:10`); await flush();
          assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
          assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")));
        }
        if (fault === "abort-loss" || fault === "abort-throw") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        if (fault === "context-loss") contextCurrent = false;
        if (fault === "operator-loss") userId = 8;
        if (fault === "canonical-loss") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        if (fault === "local-loss") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
        originals.get(100)!.chat.id = 99; originals.get(100)!.message_thread_id = 99;
        delivery.resolve(); await flush();
        const delivered = reported && !["context-loss", "operator-loss", "canonical-loss", "local-loss", "response-loss", "transport-failed"].includes(fault);
        assert.equal(requests.length, delivered ? 2 : reported ? 1 : 0); assert.equal(ownership.length, delivered ? 2 : 0);
        if (reported) assert.equal(requests[0]?.text, fault === "idle" ? "<b>💤 No active turn.</b>" : "<b>⏹️ Aborted current turn.</b>");
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !("assertAuthority" in row)));
        if (fault === "all-source") assert.ok(requests.every(row => !row.reply_parameters));
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [old]);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), !issued || fault === "idle" || fault === "telegram");
        if (fault === "telegram") { assert.equal(harness.activeTurnRuntime.get()?.announceNextAbortOnEnd, undefined); assert.deepEqual(harness.activeTurnRuntime.get()?.target, old.target); }
        assert.equal(aborts, issued && fault !== "idle" ? 1 : 0); assert.equal(removals, reported ? 1 : 0);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        delivery.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}

for (const mode of ["idle", "empty", "empty-all-source", "busy-no-abort", "telegram-busy", "local-busy", "notice-held", "notice-failed", "notice-recipient-loss", "superseded",
  "blocked-idle", "all-source", "reply-context-loss", "reply-canonical-loss", "reply-response-loss", "lost-before", "lost-after", "wrong-ack",
  "abort-loss", "abort-throw", "dispatch-loss", "dispatch-throw", "source", "journal-source", "follower", "inactive", "missing-adapter", "apply-after"] as const) {
  test(`Admitted live next chooser separates exact disposal from prompt-owned dispatch and notices (${mode})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "next-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-next" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:next` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime();
      local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      const isEmpty = mode === "empty" || mode === "empty-all-source", allSource = mode === "all-source" || mode === "empty-all-source";
      const isReply = isEmpty || mode === "busy-no-abort" || mode.startsWith("reply-");
      let idle = ["idle", "blocked-idle", "dispatch-loss", "dispatch-throw"].includes(mode) || isEmpty, current = true;
      let applications = 0, aborts = 0, removals = 0, executions = 0, admissions = 0, dispatches = 0, dropApply = true;
      const reply = Promise.withResolvers<void>(), notice = Promise.withResolvers<void>(), events: string[] = [], choosers: string[] = [];
      let settlement: Promise<void> | undefined;
      const requests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(String(init?.body))); await reply.promise;
        if (mode === "reply-response-loss") current = false;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 + requests.length } }));
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }, { text: "next-tail" }],
        sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      let dispatcher: ReturnType<typeof Queue.createTelegramQueueDispatchController<TestContext>>;
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => mode !== "inactive",
        getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        },
        setCurrentLeaderIdentity(identity) {
          assert.ok(ledger.read().leases.length > 0); applications++; local.set(identity);
          if (mode === "source") originals.get(100)!.text = "/stop";
          if (mode === "apply-after" && dropApply) { dropApply = false; throw new Error("Application reply lost"); }
        },
        isIdle: () => idle,
        dispatchNextQueuedTelegramTurn(value) {
          dispatches++; events.push("dispatch-request");
          if (mode === "dispatch-throw") throw new Error("Dispatch result lost");
          if (mode === "dispatch-loss") { current = false; return; }
          dispatcher.dispatchNext(value);
        },
        requestNextDispatchAnnouncement: mode === "missing-adapter" ? undefined : () => dispatcher.requestNextDispatchAnnouncement(),
        cancelNextDispatchAnnouncement: () => dispatcher.cancelNextDispatchAnnouncement(), sendTextReply: rendered.sendTextReply,
        async sendInteractiveMessage(_chat, _text, _parse, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          if (allSource && method === "createForumTopic") return { message_thread_id: 42 } as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      const turn = (id: number, threadId: number): Queue.PendingTelegramTurn => ({ kind: "prompt", chatId: 7,
        target: { chatId: 7, threadId }, replyToMessageId: id, queueOrder: id, queueLane: "default", laneOrder: id,
        sourceMessageIds: [id], queuedAttachments: [], content: [{ type: "text", text: `turn ${id}` }], historyText: `turn ${id}`, statusSummary: `turn ${id}` });
      const active = turn(90, 10), next = turn(91, 11), tail = turn(92, 12), originalQueue = isEmpty ? [] : [next, tail];
      harness.telegramQueueStore.setQueuedItems(originalQueue);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      if (!idle && !isReply && mode !== "local-busy") harness.activeTurnRuntime.set(active);
      if (mode === "blocked-idle") {
        harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
        harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      }
      dispatcher = Queue.createTelegramQueueDispatchController<TestContext>({
        getQueuedItems: harness.telegramQueueStore.getQueuedItems, setQueuedItems: harness.telegramQueueStore.setQueuedItems,
        canDispatch: () => idle && !harness.activeTurnRuntime.has() && !harness.bridgeRuntime.lifecycle.hasDispatchPending() &&
          !harness.bridgeRuntime.lifecycle.isCompactionInProgress() && !harness.bridgeRuntime.lifecycle.getActiveToolExecutions(),
        updateStatus() {}, async sendTextReply(chat, anchor, _text, sendOptions) {
          assert.deepEqual([chat, anchor, sendOptions?.target], [7, 91, { chatId: 7, threadId: 11 }]);
          events.push("dispatch-notice"); await notice.promise; return 600;
        }, onPromptDispatchStart: () => events.push("dispatch-start"), sendUserMessage: () => events.push("model-send"),
        onPromptDispatchFailure: () => assert.fail("No dispatch failure"),
      });
      if (!isReply) harness.bridgeRuntime.abort.setHandler(() => {
        aborts++; events.push("abort");
        if (mode === "abort-loss") current = false;
        if (mode === "abort-throw") throw new Error("Abort result lost");
      });
      const originals = new Map<number, TestMessage>();
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, removeCompletedExact(...args) {
          if (args[0].includes(100)) {
            removals++; events.push("remove"); if (mode === "lost-before") throw new Error("Removal unavailable");
            const result = journal.removeCompletedExact(...args);
            if (mode === "lost-after") throw new Error("Removal ACK lost");
            return mode === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
          }
          return journal.removeCompletedExact(...args);
        } }, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:next`, sessionGeneration: 1 }),
        async defaultHandle(update, value, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `next-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(allSource ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/next retained args" } }]);
        worker.signal(); await worker.waitForDrain();
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        if (mode === "journal-source") withTelegramFileTransaction(`${options.path}.transaction`, () => {
          const snapshot = JSON.parse(readFileSync(options.path, "utf8")); snapshot.entries.find((row: { updateId: number }) => row.updateId === 100).update.message.text = "/stop";
          writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
        });
        await click(`reroutenew:${rerouteId}:10`); await flush();
        if (mode === "apply-after") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        const issued = !["source", "journal-source", "follower", "inactive", "missing-adapter"].includes(mode);
        const reported = issued && !["abort-loss", "abort-throw", "dispatch-loss", "dispatch-throw"].includes(mode);
        const ack = reported && !["lost-before", "lost-after", "wrong-ack"].includes(mode);
        assert.equal(applications, ["journal-source", "follower", "inactive", "missing-adapter"].includes(mode) ? 0 : 1);
        assert.equal(aborts, issued && !idle && !isReply ? 1 : 0); assert.equal(removals, reported ? 1 : 0);
        assert.equal(executions, 1); assert.equal(admissions, 0); assert.equal(requests.length, reported && isReply ? 1 : 0);
        assert.equal(ledger.read().leases.length, 0, "Held replies/notices cannot retain chooser admission or postpone source disposal");
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !reported || mode === "lost-before");
        assert.equal(journal.read().sourceCompletions, undefined);
        const effects = [aborts, removals, dispatches];
        await click(`reroutenew:${rerouteId}:10`); await flush();
        assert.deepEqual([aborts, removals, dispatches], effects, "Warm choice cannot repeat issued semantics, removal or dispatch");
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")));
        if (mode === "notice-recipient-loss") current = false;
        if (reported && !isReply && !["idle", "blocked-idle"].includes(mode)) {
          assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [next, tail]);
          if (harness.activeTurnRuntime.has()) assert.deepEqual(harness.activeTurnRuntime.get()?.target, active.target);
          if (mode === "superseded") { harness.activeTurnRuntime.clearNextAbortAnnouncement(); dispatcher.cancelNextDispatchAnnouncement(); }
          idle = true;
          if (mode === "local-busy") dispatcher.dispatchNext(ctx);
          else settlement = Queue.handleTelegramAgentEndRuntime({
            turn: harness.activeTurnRuntime.get(), assistant: { stopReason: "aborted" }, foldQueuedPromptsIntoHistory: false,
            resetRuntimeState: harness.activeTurnRuntime.clear, updateStatus() {}, dispatchNextQueuedTelegramTurn: () => dispatcher.dispatchNext(ctx),
            clearPreview: async () => {}, setPreviewPendingText() {}, finalizeMarkdownPreview: async () => false,
            sendMarkdownReply: async () => {}, sendQueuedAttachments: async () => {},
            async sendTextReply(chat, anchor, _text, sendOptions) {
              assert.deepEqual([chat, anchor, sendOptions?.target], [7, 90, { chatId: 7, threadId: 10 }]); events.push("abort-notice");
              if (mode === "notice-failed") throw new Error("Notice lost");
              if (mode === "notice-held") await notice.promise;
            }, recordRuntimeEvent: (_category, _error, detail) => events.push(`diagnostic:${detail?.phase}`),
          });
          await flush();
        }
        if (reported && !isReply && mode !== "blocked-idle") {
          assert.equal(events.includes("model-send"), mode === "superseded");
          if (mode === "notice-held") assert.equal(events.includes("dispatch-notice"), false);
          else if (mode !== "superseded") assert.ok(events.includes("dispatch-notice"));
          if (events.includes("abort-notice")) assert.ok(events.indexOf("remove") < events.indexOf("abort-notice"));
          if (mode === "notice-failed") assert.ok(events.includes("diagnostic:next-abort-announcement"));
        }
        if (mode === "reply-context-loss") current = false;
        if (mode === "reply-canonical-loss") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        originals.get(100)!.chat.id = 99; originals.get(100)!.message_thread_id = 99;
        reply.resolve(); notice.resolve(); await settlement; await flush();
        const delivered = reported && isReply && !mode.startsWith("reply-");
        assert.equal(requests.length, delivered ? 2 : reported && isReply ? 1 : 0); assert.equal(ownership.length, delivered ? 2 : 0);
        if (requests.length) assert.equal(requests[0]?.text, isEmpty ? "<b>⌛ Queue is empty</b>" : "<b>⏳ Pi is busy. Send /abort or /stop first.</b>");
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !row.assertAuthority));
        if (allSource) assert.ok(requests.every(row => !row.reply_parameters));
        assert.equal(events.filter(value => value === "model-send").length, reported && !isReply && mode !== "blocked-idle" ? 1 : 0);
        if (events.includes("abort-notice") && events.includes("dispatch-notice")) assert.ok(events.indexOf("abort-notice") < events.indexOf("dispatch-notice"));
        assert.equal(executions, 1, "Selection never reexecutes the original handler");
        assert.equal(removals, reported ? 1 : 0, "Issued/unknown source removal never repeats");
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), originalQueue);
        assert.deepEqual([next.target, tail.target, active.target], [{ chatId: 7, threadId: 11 }, { chatId: 7, threadId: 12 }, { chatId: 7, threadId: 10 }]);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), !issued || isReply || mode === "idle" || mode === "blocked-idle" || mode.startsWith("dispatch-"));
        if (mode === "blocked-idle") {
          assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
          assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        }
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        reply.resolve(); notice.resolve(); await settlement; await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
      }
    }, mode === "follower" ? "follower" : "leader", true);
  });
}

for (const mode of ["idle", "busy-telegram", "busy-local", "empty", "all-source", "missing-settlement", "discard-before", "discard-after",
  "discard-partial", "owner-changed", "offered", "recipient-after-discard", "source", "journal-source", "lost-before", "lost-after", "wrong-ack",
  "abort-loss", "abort-throw", "reply-context-loss", "reply-canonical-loss", "reply-response-loss", "follower", "inactive", "missing-adapter", "apply-after"] as const) {
  test(`Admitted live stop chooser separates whole queued disposal, semantics and exact source ACK (${mode})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "stop-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-stop" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:stop` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, applications = 0, aborts = 0, removals = 0, discards = 0, executions = 0, admissions = 0, dropApply = true;
      const busy = ["busy-telegram", "busy-local", "abort-loss", "abort-throw"].includes(mode), empty = mode === "empty";
      const reply = Promise.withResolvers<void>(), requests: Record<string, unknown>[] = [], ownership: number[] = [], choosers: string[] = [], effects: string[] = [], workerErrors: string[] = [];
      const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(String(init?.body))); await reply.promise;
        if (mode === "reply-response-loss") current = false;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 950 + requests.length } }));
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({ renderTelegramMessage: text => [{ text: String(text) }, { text: "stop-tail" }],
        sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); } });
      let settlement: Updates.TelegramQueueAdmissionSettlementRuntime<TestContext>;
      const originals = new Map<number, TestMessage>();
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => mode !== "inactive",
        getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) {
          assert.ok(ledger.read().leases.length > 0); applications++; local.set(identity);
          if (mode === "source") originals.get(100)!.text = "/next";
          if (mode === "apply-after" && dropApply) { dropApply = false; throw new Error("Application reply lost"); }
        }, isIdle: () => !busy, sendTextReply: rendered.sendTextReply,
        queueAdmission: mode === "missing-adapter" ? undefined : { getSettlement: () => mode === "missing-settlement" ? undefined : settlement,
          hasPendingQueueMutationForItem: () => false },
        async sendInteractiveMessage(_chat, _text, _parse, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          if (mode === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      const turn = (id: number): Queue.PendingTelegramTurn => ({ kind: "prompt", chatId: 7, target: { chatId: 7, threadId: id },
        replyToMessageId: id, queueOrder: id, queueLane: "default", laneOrder: id, statusSummary: "waiting", sourceMessageIds: [id],
        queuedAttachments: [], content: [{ type: "text", text: `turn ${id}` }], historyText: `turn ${id}` });
      const promptReceipt = { queueKind: "prompt" as const, receiptId: "stop-group", sourceUpdateIds: [60, 61], journalBindingKey: key };
      const controlReceipt = { queueKind: "control" as const, receiptId: "stop-control", sourceUpdateIds: [62], journalBindingKey: key };
      const waiting = { ...turn(60), admissionReceipts: [promptReceipt] };
      const control: Queue.PendingTelegramControlItem<TestContext> = { kind: "control", controlType: "status", chatId: 7, target: { chatId: 7, threadId: 62 },
        replyToMessageId: 62, queueOrder: 62, queueLane: "control", laneOrder: 62, statusSummary: "control",
        admissionReceipts: [controlReceipt], execute: async () => assert.fail("Stop never executes waiting control") };
      const active = turn(50); harness.activeTurnRuntime.set(active); harness.activeTurnRuntime.markNextAbortAnnouncement();
      if (mode === "busy-local") harness.activeTurnRuntime.clear();
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      harness.bridgeRuntime.lifecycle.setCompactionInProgress(true); harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      harness.queueBinding?.requestNextDispatchAnnouncement();
      if (busy) harness.bridgeRuntime.abort.setHandler(() => {
        aborts++; effects.push("abort");
        if (mode === "abort-loss") current = false;
        if (mode === "abort-throw") throw new Error("Abort result lost");
      });
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, completeQueued(receipts) {
          discards++; effects.push("discard"); assert.deepEqual(receipts.map(row => [...row.sourceUpdateIds]), [[60, 61], [62]]);
          if (mode === "discard-before") throw new Error("Queued removal unavailable");
          const result = journal.completeQueued(mode === "discard-partial" ? receipts.slice(0, 1) : receipts);
          if (mode === "discard-after") throw new Error("Queued removal ACK lost");
          if (mode === "recipient-after-discard") current = false;
          return result;
        }, removeCompletedExact(...args) {
          if (!args[0].includes(100)) return journal.removeCompletedExact(...args);
          removals++; effects.push("source-remove");
          if (mode === "lost-before") throw new Error("Source removal unavailable");
          const result = journal.removeCompletedExact(...args);
          if (mode === "lost-after") throw new Error("Source ACK lost");
          return mode === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
        } }, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:stop`, sessionGeneration: 1 }),
        recordRuntimeEvent: (_domain, error) => { workerErrors.push(String(error)); },
        async defaultHandle(update, value, execution) {
          if (update.message) originals.set(update.update_id, update.message);
          if (update.update_id === 60 || update.update_id === 61) { Updates.reportTelegramUpdateDeferred(update.message); return; }
          if (update.update_id === 62) { assert.equal(Updates.reportTelegramQueueAdmission([update.message], [controlReceipt]), true); return; }
          if (update.message) executions++;
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      settlement = Updates.createTelegramQueueAdmissionSettlementMuxRuntime([Updates.createTelegramQueueAdmissionSettlementRuntime(worker)]);
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `stop-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        if (!empty) {
          journal.appendBatch([60, 61, 62].map(update_id => ({ update_id, message: { message_id: update_id, message_thread_id: update_id,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "retained waiting work" } })));
          worker.signal(); await worker.waitForDrain();
          assert.equal(Updates.reportTelegramQueueAdmission([originals.get(60), originals.get(61)], [promptReceipt]), true);
          await flush();
          assert.equal(admissions, 2, workerErrors.join("\n")); assert.ok(settlement.isItemReady(waiting)); assert.ok(settlement.isItemReady(control));
          harness.telegramQueueStore.setQueuedItems([waiting, control]);
        }
        if (mode === "owner-changed" || mode === "offered") {
          const handoff = { ...promptReceipt, expectedOwner: settlement.getQueueReceiptOwner(promptReceipt)!,
            recipientOwner: { instanceId: "replacement", processId: process.pid, processBirthId: `${process.pid}:replacement`, sessionGeneration: 2 },
            handoffToken: Journal.createTelegramUpdateQueueHandoffToken() };
          journal.offerQueuedHandoff(handoff); if (mode === "owner-changed") journal.acceptQueuedHandoff(handoff);
        }
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(mode === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/stop retained args" } }]);
        worker.signal(); await worker.waitForDrain();
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        if (mode === "journal-source") {
          const { exists: _exists, serializedBytes: _serializedBytes, ...snapshot } = journal.read();
          withTelegramFileTransaction(`${options.path}.transaction`, () => {
            const entry = snapshot.entries.find(row => row.updateId === 100)!;
            (entry.update.message as TestMessage).text = "/next";
            writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
          });
        }
        await click(`reroutenew:${rerouteId}:10`); await flush();
        if (mode === "apply-after") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        const prepared = !["journal-source", "follower", "inactive", "missing-adapter"].includes(mode);
        const issued = prepared && mode !== "source";
        const discarded = issued && !["missing-settlement", "discard-before", "discard-after", "discard-partial", "owner-changed", "offered"].includes(mode);
        const reported = discarded && !["recipient-after-discard", "abort-loss", "abort-throw"].includes(mode);
        const ack = reported && !["lost-before", "lost-after", "wrong-ack"].includes(mode);
        const nativeDiscard = issued && !empty && !["missing-settlement", "owner-changed", "offered"].includes(mode);
        assert.equal(applications, prepared ? 1 : 0); assert.equal(executions, 1); assert.equal(admissions, empty ? 0 : 2);
        assert.equal(discards, nativeDiscard ? 1 : 0); assert.equal(removals, reported ? 1 : 0);
        assert.equal(aborts, discarded && busy ? 1 : 0); assert.equal(requests.length, reported ? 1 : 0);
        assert.equal(ledger.read().leases.length, 0, "Held stop reply cannot postpone source disposal or retain chooser admission");
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !reported || mode === "lost-before", workerErrors.join("\n"));
        assert.equal(journal.read().sourceCompletions, undefined, "Ordinary discard creates no Restore source proofs");
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), empty || discarded ? [] : [waiting, control]);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), !discarded || mode === "recipient-after-discard");
        assert.equal(harness.activeTurnRuntime.get()?.announceNextAbortOnEnd, issued ? undefined : mode === "busy-local" ? undefined : true);
        assert.deepEqual(harness.activeTurnRuntime.get()?.target, mode === "busy-local" ? undefined : active.target);
        assert.deepEqual([waiting.target, control.target], [{ chatId: 7, threadId: 60 }, { chatId: 7, threadId: 62 }]);
        assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true); assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        const queuedIds = journal.read().entries.filter(row => row.state === "queued").map(row => row.updateId);
        assert.deepEqual(queuedIds, empty || discarded || mode === "discard-after" ? [] : mode === "discard-partial" ? [62] : [60, 61, 62]);
        const counts = [discards, aborts, removals]; await click(`reroutenew:${rerouteId}:10`); await flush();
        assert.deepEqual([discards, aborts, removals], counts, "Warm choice cannot repeat uncertain discard, abort or source removal");
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")));
        if (mode === "reply-context-loss") current = false;
        if (mode === "reply-canonical-loss") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        originals.get(100)!.chat.id = 99; originals.get(100)!.message_thread_id = 99;
        reply.resolve(); await flush();
        const delivered = reported && !mode.startsWith("reply-");
        assert.equal(requests.length, delivered ? 2 : reported ? 1 : 0); assert.equal(ownership.length, delivered ? 2 : 0);
        if (reported) assert.equal(requests[0]?.text, `<b>${busy ? "⏹️ Aborted current turn." : "💤 No active turn."}${empty ? "" : " Cleared 2 queued turns."}</b>`);
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !("assertAuthority" in row)));
        if (mode === "all-source") assert.ok(requests.every(row => !row.reply_parameters));
        if (reported) {
          const fresh = turn(70); harness.telegramQueueStore.setQueuedItems([fresh]);
          harness.bridgeRuntime.lifecycle.setCompactionInProgress(false); harness.bridgeRuntime.lifecycle.setActiveToolExecutions(0);
          harness.activeTurnRuntime.clear(); harness.queueBinding!.dispatchNext(ctx); await flush();
          assert.equal(harness.events.includes("queue-notice"), false, "Stop cancels superseded dispatch notice before later work");
          assert.equal(harness.events.filter(value => value === "queue-model-send").length, busy ? 0 : 1);
        }
        if (effects.includes("abort")) assert.ok(effects.indexOf("discard") < effects.indexOf("abort"));
        if (effects.includes("source-remove") && !empty) assert.ok(effects.indexOf("discard") < effects.indexOf("source-remove"));
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        reply.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
      }
    }, mode === "follower" ? "follower" : "leader", true);
  });
}


for (const fault of ["current", "all-source", "source-before", "source-held", "native-held", "worker-held", "recipient-held", "canonical-held",
  "response", "expiry", "invalid-id", "failed", "missing-send", "missing-capture", "follower", "inactive", "lost-before", "lost-after", "wrong-ack"] as const) {
  test(`Admitted live bare name separates exact publication, source ACK and independent input (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "dialog-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-dialog" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:dialog` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, applications = 0, removals = 0, executions = 0, admissions = 0, selecting = false, cancellationEdits = 0;
      let effectGuard: (() => void) | undefined;
      const responseGate = Promise.withResolvers<void>(), originals = new Map<number, TestMessage>(), choosers: string[] = [];
      const requests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY, originalNow = Date.now;
      let now = originalNow(); Date.now = () => now;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (input, init) => {
        const method = String(input).split("/").at(-1);
        if (method !== "sendMessage") return new Response(JSON.stringify({ ok: true, result: true }));
        requests.push(JSON.parse(String(init?.body))); await responseGate.promise;
        if (fault === "response") current = false;
        return new Response(JSON.stringify(fault === "failed" ? { ok: false, error_code: 400, description: "Dialog refused" }
          : { ok: true, result: { message_id: fault === "invalid-id" ? 0 : 980 } }), { status: fault === "failed" ? 400 : 200 });
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }], sendMessage: direct.sendMessage, editMessage: direct.editMessageText,
        sendRichMessage: direct.sendRichMessage, recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        configStore: { get: () => ({}), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [local.getTarget()!], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) {
          applications++; local.set(identity);
          if (fault === "source-before") originals.get(100)!.text = "/name Azure";
        }, sendTextReply: rendered.sendTextReply,
        async editInteractiveMessage(...args) { cancellationEdits++; return rendered.editInteractiveMessage(...args); },
        async sendInteractiveMessage(...args) {
          if (!selecting) { choosers.push(JSON.stringify(args[3])); return 500; }
          effectGuard = args[4]?.assertAuthority; return rendered.sendInteractiveMessage(...args);
        }, async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (method === "editForumTopic") return true as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      harness.routingDeps.captureThreadNameRecipientAuthority = fault === "missing-capture" ? undefined : target =>
        Threads.createTelegramWorkspaceThreadRenameRecipient({ store: f.threads, instanceId: "old", target, assertAuthority() {
          if (!current) throw new Error("Recipient lost");
        }, getAuthority: () => ({ context: ctx, sessionId: "session", sessionGeneration: 1, cwd: "/repo", botToken: "123:fixture",
          operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true, followerRegistered: false,
          localTarget: local.getTarget(), localSlot: "A" }) }).assertAuthority;
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true); harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      harness.bridgeRuntime.lifecycle.setCompactionInProgress(true); harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      harness.bridgeRuntime.abort.setHandler(() => assert.fail("Dialog cannot abort active work"));
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: injectCompletedRemovalFault(journal, fault, () => { removals++; }), getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx && current,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:dialog`, sessionGeneration: 1 }),
        async defaultHandle(update, value, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string, messageId = 500) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `dialog-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: messageId, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100,
          ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/name" } }]);
        worker.signal(); await worker.waitForDrain();
        const id = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        selecting = true;
        if (fault === "missing-send") harness.routingDeps.sendInteractiveMessage = undefined;
        await click(`reroutenew:${id}:10`); await flush();
        const prepared = !["missing-send", "missing-capture", "follower", "inactive"].includes(fault);
        const issued = prepared && fault !== "source-before";
        assert.equal(applications, prepared ? 1 : 0); assert.equal(requests.length, issued ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(removals, 0, "Held delivery cannot certify publication or source disposal");
        assert.equal(ledger.read().leases.length, 0, "Held dialog does not retain ended chooser admission");
        if (issued) {
          assert.equal(typeof effectGuard, "function"); assert.doesNotThrow(effectGuard!);
          if (fault === "source-held") originals.get(100)!.text = "/name Azure";
          if (fault === "native-held") {
            const { exists: _exists, serializedBytes: _serializedBytes, ...snapshot } = journal.read();
            withTelegramFileTransaction(`${options.path}.transaction`, () => {
              (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = "/name Azure";
              writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
            });
          }
          if (fault === "worker-held") await worker.stop();
          if (fault === "recipient-held") current = false;
          if (fault === "canonical-held") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "expiry") now += 5 * 60_000;
        }
        responseGate.resolve(); await flush();
        const published = issued && ["current", "all-source", "lost-before", "lost-after", "wrong-ack"].includes(fault);
        const ack = published && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
        assert.equal(removals, published ? 1 : 0, JSON.stringify(harness.events));
        if (published || ["source-held", "native-held", "worker-held", "expiry"].includes(fault)) assert.deepEqual(ownership, [980]);
        if (["recipient-held", "canonical-held", "response", "failed"].includes(fault)) assert.deepEqual(ownership, []);
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !published || fault === "lost-before");
        if (current && fault !== "worker-held") { await click(`reroutenew:${id}:10`); await flush(); }
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        if (published) {
          originals.get(100)!.text = "changed after completion";
          assert.doesNotThrow(effectGuard!, "Source completion cannot invalidate current input/effects");
          await click("thread-name:cancel", 980); await flush();
          assert.doesNotThrow(effectGuard!, "Ended input cannot revoke independent recipient delivery");
          assert.equal(cancellationEdits, 1, "Current input remains usable after completion/source disposal");
          await click("thread-name:cancel", 980); await flush();
          assert.equal(cancellationEdits, 1, "Consumed input cannot repeat cancellation");
          assert.ok(harness.events.some(value => value.includes("Rename dialog expired")));
        }
        assert.equal(requests.length, issued ? 1 : 0); assert.equal(removals, published ? 1 : 0);
        assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !row.reply_parameters && !("assertAuthority" in row)));
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [old]); assert.deepEqual(harness.activeTurnRuntime.get(), old);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        responseGate.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch; Date.now = originalNow;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}

for (const fault of ["current", "selected-clock", "clock-source", "clock-native", "clock-registration", "clock-context", "clock-ack-lost", "all-source", "prepare-refused", "prepare-throw", "prepare-source", "prepare-native", "prepare-recipient", "prepare-registration", "prepare-canonical", "generated-missing-owner", "missing-capture", "capture-refused", "follower", "inactive", "source-held", "native-held", "worker-held", "recipient-held", "canonical-held", "local-held", "registration-held", "no-report", "execute-throw", "lost-before", "lost-after", "wrong-ack", "reply-recipient", "reply-canonical", "reply-local", "reply-registration", "reply-response"] as const) {
  test(`Admitted live selected extension separates preparation, execution, worker ACK and recipient reply (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "producer-original.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "selected-producer" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:producer` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, applications = 0, removals = 0, executions = 0, admissions = 0, preparations = 0, issued = 0, selections = 0;
      let original: TestMessage | undefined, execution: Commands.SelectedCommandExecution | undefined;
      const workGate = Promise.withResolvers<void>(), responseGate = Promise.withResolvers<void>(), choosers: string[] = [];
      const requests: Record<string, unknown>[] = [], ownership: number[] = [], reports: boolean[] = [];
      const changeNative = () => {
        const { exists: _exists, serializedBytes: _bytes, ...snapshot } = journal.read();
        withTelegramFileTransaction(`${options.path}.transaction`, () => {
          (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = "/selected_producer changed";
          writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
        });
      };
      const unregister = Commands.registerTelegramCommand({ name: "selected_producer",
        handler() { assert.fail("Selected preparation/execution cannot invoke ordinary handler or colliding template"); },
        selected: { async prepare(input) {
          preparations++;
          assert.deepEqual(input, { name: "selected_producer", args: "quoted tail" }); assert.ok(Object.isFrozen(input));
          assert.equal(applications, 0); assert.equal(f.store.listLiveRebindings().length, 0);
          await new Promise<void>(resolve => setImmediate(resolve));
          if (fault === "prepare-refused") return undefined;
          if (fault === "prepare-throw") throw new Error("Invalid producer input");
          if (fault === "prepare-source") original!.text = "/selected_producer changed";
          if (fault === "prepare-native") changeNative();
          if (fault === "prepare-recipient") current = false;
          if (fault === "prepare-registration") unregister();
          if (fault === "prepare-canonical") f.threads.markStaleByTarget(f.request.binding.target, "deleted");
          if (fault === "generated-missing-owner") return { kind: "generated-prompt", prompt: "Generated input requires its own available receipt owner" };
          return { kind: "command-only", async execute(value) {
            issued++; execution = value; value.assertCurrent();
            assert.deepEqual(local.getTarget(), f.request.target);
            assert.equal(f.store.listLiveRebindings()[0]?.phase, "released");
            await workGate.promise;
            value.assertCurrent();
            if (fault === "execute-throw") throw new Error("Producer failed before completion");
            value.reply("Selected producer reply");
            if (fault !== "no-report") { reports.push(value.reportCompleted()); assert.equal(value.reportCompleted(), false); }
          } };
        } },
      });
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (input, init) => {
        assert.equal(String(input).split("/").at(-1), "sendMessage");
        requests.push(JSON.parse(String(init?.body))); await responseGate.promise;
        if (fault === "reply-response") current = false;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 980 } }));
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({ renderTelegramMessage: text => [{ text: String(text) }],
        sendMessage: direct.sendMessage, editMessage: direct.editMessageText, sendRichMessage: direct.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); } });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [local.getTarget()!], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) { applications++; local.set(identity); },
        sendTextReply: rendered.sendTextReply,
        async sendInteractiveMessage(...args) { choosers.push(JSON.stringify(args[3])); return 500; },
        async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (method === "editForumTopic") return true as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      harness.routingDeps.captureThreadNameRecipientAuthority = fault === "missing-capture" ? undefined : target => fault === "capture-refused" ? undefined :
        Threads.createTelegramWorkspaceThreadRenameRecipient({ store: f.threads, instanceId: "old", target,
          assertAuthority() { if (!current) throw new Error("Recipient lost"); },
          getAuthority: () => ({ context: ctx, sessionId: "session", sessionGeneration: 1, cwd: "/repo", botToken: "123:fixture",
            operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true, followerRegistered: false,
            localTarget: local.getTarget(), localSlot: "A" }) }).assertAuthority;
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true); harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      harness.bridgeRuntime.lifecycle.setCompactionInProgress(true); harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: injectCompletedRemovalFault(journal, fault, () => { removals++; }), getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx && current,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:producer`, sessionGeneration: 1 }),
        async defaultHandle(update, value, fence) {
          if (update.message) { original = update.message; executions++; }
          await harness.routeRuntime.handleUpdate(update, value, fence);
        }, onQueueReceiptCommitted() { admissions++; },
        expireRoutingInput: fault === "selected-clock" || fault.startsWith("clock-") ? harness.routeRuntime.expireRoutingInput : undefined,
      });
      const select = worker.selectRoutingInput!;
      worker.selectRoutingInput = input => {
        selections++;
        const result = select(input);
        if (fault === "clock-source") original!.text = "/selected_producer changed";
        if (fault === "clock-native") changeNative();
        if (fault === "clock-registration") unregister();
        if (fault === "clock-context") current = false;
        if (fault === "clock-ack-lost") throw new Error("Selected clock ACK lost");
        return result;
      };
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `producer-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/selected_producer quoted tail" } }]);
        worker.signal(); await worker.waitForDrain();
        const before = journal.read().entries.find(row => row.updateId === 100), id = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        if (fault === "selected-clock" || fault.startsWith("clock-")) {
          assert.equal(before!.routingInput?.phase, "waiting", "The real chooser owns an armed clock");
          assert.deepEqual(Updates.inspectTelegramDeferredSource(original), { journalBindingKey: key,
            ...Journal.createTelegramUpdateJournalEntryDigest(before!) }, "The armed original retains exact worker/source authority");
        }
        await click(`reroutenew:${id}:10`); await flush();
        const admitted = !fault.startsWith("prepare-") && !fault.startsWith("clock-") && !["generated-missing-owner", "missing-capture", "capture-refused", "follower", "inactive"].includes(fault);
        assert.equal(applications, admitted ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(issued, admitted ? 1 : 0); assert.equal(removals, 0);
        if (admitted) {
          const retained = journal.read().entries.find(row => row.updateId === 100)!;
          assert.deepEqual(retained, fault === "selected-clock" ? { ...before,
            routingInput: { ...before!.routingInput!, phase: "selected" } } : before,
            "Only the source owner's selected clock phase may change; the exact original is neither rewritten nor disposed");
          if (fault === "selected-clock") assert.equal(before!.routingInput?.phase, "waiting", "The real chooser owns an armed clock");
        }
        assert.equal(ledger.read().leases.length, 0, "Producer awaits do not retain chooser admission");
        if (admitted) {
          assert.equal(preparations, 1);
          if (fault === "source-held") original!.text = "/selected_producer changed";
          if (fault === "native-held") changeNative();
          if (fault === "worker-held") await worker.stop();
          if (fault === "recipient-held") current = false;
          if (fault === "canonical-held") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "local-held") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
          if (fault === "registration-held") unregister();
        } else {
          assert.equal(f.store.listLiveRebindings().length, 0);
          assert.deepEqual(local.getTarget(), f.request.binding.target);
          const retained = journal.read().entries.find(row => row.updateId === 100)!;
          assert.equal(retained.state, "pending", "Refusal never adopts or settles changed/unknown selected input");
          if (fault !== "prepare-native" && fault !== "clock-native") assert.deepEqual(retained, fault.startsWith("clock-")
            ? { ...before, routingInput: { ...before!.routingInput!, phase: "selected" } } : before);
        }
        workGate.resolve(); await flush();
        const reported = admitted && !["source-held", "native-held", "worker-held", "recipient-held", "canonical-held", "local-held", "registration-held", "no-report", "execute-throw"].includes(fault);
        const ack = reported && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
        assert.equal(removals, reported ? 1 : 0, JSON.stringify(harness.events));
        assert.deepEqual(reports, reported ? [true] : []);
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(original), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !reported || fault === "lost-before");
        if (current && fault !== "worker-held") { await click(`reroutenew:${id}:10`); await flush(); }
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        assert.equal(issued, admitted ? 1 : 0, "Read-only repeat observes ACK, never reexecutes");
        if (fault === "selected-clock" || fault.startsWith("clock-")) {
          assert.equal(preparations, 1, "No preparation replay after selected-clock uncertainty or body/authority changes");
          assert.equal(selections, 1, "No repeat clock selection after an issued or lost result");
        }
        if (reported) {
          original!.text = "disposed source mutation";
          assert.doesNotThrow(() => execution!.reply("Reply after disposal/report")); await flush();
          assert.equal(requests.length, 2, "Both replies are detached from disposed source and held transport");
          if (fault === "reply-recipient") current = false;
          if (fault === "reply-canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "reply-local") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
          if (fault === "reply-registration") unregister();
          if (["reply-recipient", "reply-canonical", "reply-local", "reply-registration"].includes(fault)) assert.throws(() => execution!.reply("Stale reply"));
        }
        responseGate.resolve(); await flush();
        const delivered = reported && !["reply-recipient", "reply-canonical", "reply-local", "reply-registration", "reply-response"].includes(fault);
        assert.deepEqual(ownership, delivered ? [980, 980] : fault === "no-report" ? [980] : []);
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42));
        if (requests.length) {
          assert.equal((requests[0]!.reply_parameters as { message_id: number } | undefined)?.message_id,
            fault === "all-source" ? undefined : 100);
          assert.ok(requests.slice(1).every(row => !row.reply_parameters), "Existing reply-header dedup remains intact");
        }
        assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [old]); assert.deepEqual(harness.activeTurnRuntime.get(), old);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        workGate.resolve(); responseGate.resolve(); await flush(); await worker.stop(); unregister(); globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}

for (const fault of ["current", "idle", "all-source", "media-source", "slash-payload", "plan-mutated", "invalid-control-plan", "prepare-refused", "prepare-native", "prepare-registration", "missing-reader", "missing-owner",
  "follower", "inactive", "build-context", "build-native", "build-carrier", "build-registration", "build-local", "build-canonical", "build-binding",
  "lost-before", "lost-after", "wrong-ack", "foreign-ack", "hint-lost", "held-publication", "changed-turn", "extra-receipt", "priority-after", "recipient-after", "local-after", "canonical-after", "registration-after", "binding-after", "renewed-worker"] as const) {
  test(`Admitted generated producer binds one prepared normal payload to exact worker receipt (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, path = join(dirname(f.path), "generated-original.json");
      const identity = { instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:generated`, sessionGeneration: 1 };
      const resolve = Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "default", getBotToken: () => "123:generated",
        getBotId: () => undefined, getJournalPath: () => path,
        withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dirname(path), "journals.transaction")) });
      const binding = resolve()!, journal = binding.journal, key = binding.recoveryKey;
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:generated` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      const prompt = fault === "slash-payload" ? "/stop" : "Prepared normal text\nexact generated tail", plan = { kind: "generated-prompt" as const, prompt };
      let current = true, foreignBinding = false, preparations = 0, applications = 0, executions = 0, commits = 0, admissions = 0;
      let original: TestMessage | undefined;
      const publication = Promise.withResolvers<void>(), publicationStarted = Promise.withResolvers<void>(), choosers: string[] = [];
      const held = ["held-publication", "changed-turn", "extra-receipt", "priority-after", "recipient-after", "local-after", "canonical-after", "registration-after", "binding-after", "renewed-worker"].includes(fault);
      let publicationReleased = false;
      const changeNative = () => {
        const { exists: _exists, serializedBytes: _bytes, ...snapshot } = journal.read();
        withTelegramFileTransaction(`${path}.transaction`, () => {
          (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = "/selected_generated changed";
          writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 });
        });
      };
      const unregister = Commands.registerTelegramCommand({ name: "selected_generated", handler() { assert.fail("No ordinary handler or colliding template replay"); },
        selected: { async prepare(input) {
          preparations++; assert.deepEqual(input, { name: "selected_generated", args: '"quoted tail"' });
          assert.ok(Object.isFrozen(input)); assert.equal(applications, 0); assert.equal(commits, 0); assert.equal(f.store.listLiveRebindings().length, 0);
          await new Promise<void>(resolve => setImmediate(resolve));
          if (fault === "prepare-refused") return undefined;
          if (fault === "invalid-control-plan") return { ...plan, queueLane: "control" };
          if (fault === "prepare-native") changeNative();
          if (fault === "prepare-registration") unregister();
          return plan;
        } },
      });
      const templatePath = join(dirname(path), "selected-generated.md"); writeFileSync(templatePath, "Do not borrow this template", { mode: 0o600 });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getCommands: () => [{ name: "selected-generated", source: "prompt", sourceInfo: { path: templatePath } }],
        getAdmissionJournalBinding: () => foreignBinding ? f.otherJournalKey : key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [local.getTarget()!], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(value) { applications++; local.set(value); },
        async processInbound() { assert.fail("Prepared text cannot borrow raw command media/inbound transformation semantics"); },
        async sendInteractiveMessage(...args) { choosers.push(JSON.stringify(args[3])); return 500; },
        async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (method === "editForumTopic") return true as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      harness.routingDeps.captureThreadNameRecipientAuthority = target => Threads.createTelegramWorkspaceThreadRenameRecipient({ store: f.threads,
        instanceId: "old", target, assertAuthority() { if (!current) throw new Error("Recipient lost"); },
        getAuthority: () => ({ context: ctx, sessionId: "session", sessionGeneration: 1, cwd: "/repo", botToken: "123:fixture",
          operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true, followerRegistered: false, localTarget: local.getTarget(), localSlot: "A" }) }).assertAuthority;
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      if (fault !== "idle") { harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old); }
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      harness.bridgeRuntime.lifecycle.setDispatchPending(fault !== "idle"); harness.bridgeRuntime.lifecycle.setCompactionInProgress(fault !== "idle");
      harness.bridgeRuntime.lifecycle.setActiveToolExecutions(fault === "idle" ? 0 : 1);
      const allocate = harness.bridgeRuntime.queue.allocateItemOrder;
      harness.bridgeRuntime.queue.allocateItemOrder = () => {
        assert.equal(f.store.listLiveRebindings()[0]?.phase, "released", "Payload construction follows canonical/local binding and release");
        assert.deepEqual(local.getTarget(), f.request.target);
        if (fault === "plan-mutated") plan.prompt = "Mutated producer plan must not replace captured text";
        if (fault === "build-context") current = false;
        if (fault === "build-native") changeNative();
        if (fault === "build-carrier") original!.text = "/selected_generated changed";
        if (fault === "build-registration") unregister();
        if (fault === "build-local") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
        if (fault === "build-canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        if (fault === "build-binding") foreignBinding = true;
        return allocate();
      };
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, isQueueReceiptCurrent: fault === "missing-reader" ? undefined : journal.isQueueReceiptCurrent,
          markQueued(input) {
            if (!input.sourceUpdateIds.includes(100)) return journal.markQueued(input);
            commits++; if (fault === "lost-before") throw new Error("Receipt commit unavailable");
            const result = journal.markQueued(input);
            if (fault === "lost-after") throw new Error("Receipt ACK lost");
            if (fault === "foreign-ack") return { ...result, queueOwner: { ...result.queueOwner!, instanceId: "other" } };
            return fault === "wrong-ack" ? { ...result, queuedUpdateIds: [], duplicateUpdateIds: [] } : result;
          } }, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: fault === "missing-owner" ? undefined : () => identity,
        async defaultHandle(update, value, fence) { if (update.message) { original = update.message; executions++; } await harness.routeRuntime.handleUpdate(update, value, fence); },
        expireRoutingInput: harness.routeRuntime.expireRoutingInput,
        beforeQueueReceiptPublished: held ? async () => { publicationStarted.resolve(); await publication.promise; } : undefined,
        onQueueReceiptCommitted() { admissions++; if (fault === "hint-lost") throw new Error("Receipt hint lost"); },
      });
      let callbackId = 200;
      const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `generated-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal();
        if (held && !publicationReleased) await Promise.race([publicationStarted.promise, worker.waitForDrain()]);
        else await worker.waitForDrain();
        await flush();
      };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, ...(fault === "media-source"
            ? { caption: '/selected_generated "quoted tail"', document: { file_id: "unborrowed-file", file_name: "unborrowed.bin" } }
            : { text: '/selected_generated "quoted tail"' }) } }]);
        worker.signal(); await worker.waitForDrain();
        const before = journal.read().entries.find(row => row.updateId === 100)!, id = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        assert.equal(before.routingInput?.phase, "waiting");
        await click(`reroutenew:${id}:10`);
        const rebound = !fault.startsWith("prepare-") && !["invalid-control-plan", "missing-reader", "missing-owner", "follower", "inactive"].includes(fault);
        const appended = rebound && !fault.startsWith("build-");
        const ready = appended && !["lost-before", "lost-after", "wrong-ack", "foreign-ack"].includes(fault);
        assert.equal(applications, rebound ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(preparations, ["follower", "inactive"].includes(fault) ? 0 : 1);
        assert.equal(commits, appended ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(admissions, ready && !held ? 1 : 0);
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, (fault === "idle" ? 0 : 1) + (appended ? 1 : 0));
        assert.equal(ledger.read().leases.length, 0, "Warm receipt inspection/publication cannot keep chooser admission");
        const turn = harness.telegramQueueStore.getQueuedItems().find(item => item.kind === "prompt" && item.historyText === prompt) as Queue.PendingTelegramTurn | undefined;
        if (appended) {
          assert.ok(turn); assert.equal(turn.queueLane, "default"); assert.deepEqual(turn.target, f.request.target); assert.equal(turn.kind, "prompt");
          assert.equal(turn.content.length, 1); assert.equal(turn.content[0]!.type, "text"); assert.equal(turn.historyText, prompt);
          assert.deepEqual(turn.queuedAttachments, []); assert.deepEqual(turn.admissionReceipts?.[0]?.sourceUpdateIds, [100]);
          assert.equal(turn.admissionReceipts?.length, 1); assert.equal(turn.admissionReceipts?.[0]?.journalBindingKey, key);
          assert.equal(turn.replyToMessageId, fault === "all-source" ? 0 : 100);
          if (fault !== "lost-before") {
            const row = journal.read().entries.find(row => row.updateId === 100)!;
            assert.equal(row.state, "queued"); assert.deepEqual(row.update, before.update); assert.equal(row.routingInput?.phase, "selected");
            assert.equal(row.queueOwner?.instanceId, "old"); assert.equal(row.queueOwner?.sessionGeneration, 1); assert.equal(row.queueOwner?.processBirthId, identity.processBirthId);
            assert.equal(worker.isQueueReceiptCommitted(turn.admissionReceipts![0]!), ready && !held);
          }
        } else {
          assert.equal(journal.read().entries.find(row => row.updateId === 100)!.state, "pending");
          if (fault !== "prepare-native" && fault !== "build-native") assert.deepEqual(journal.read().entries.find(row => row.updateId === 100)!.update, before.update);
          if (!rebound) { assert.equal(f.store.listLiveRebindings().length, 0); assert.deepEqual(local.getTarget(), f.request.binding.target); }
        }
        if (fault === "held-publication") {
          assert.equal(harness.events.some(value => value.includes("Input queued in the rebound Thread")), false,
            "An unfinished publication is not a receipt; the actual worker drain may still await that owner");
          assert.equal(commits, 1);
        }
        if (fault === "changed-turn") turn!.historyText = "changed queued payload";
        if (fault === "extra-receipt") turn!.admissionReceipts!.push({ ...turn!.admissionReceipts![0]!, receiptId: "unrelated", sourceUpdateIds: [150] });
        if (fault === "priority-after") { turn!.queueLane = "priority"; turn!.laneOrder = 1000; turn!.priorityEmoji = "⚡️"; }
        if (fault === "recipient-after") current = false;
        if (fault === "local-after") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
        if (fault === "canonical-after") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        if (fault === "registration-after") unregister();
        if (fault === "binding-after") foreignBinding = true;
        publicationReleased = true; publication.resolve(); await flush();
        if (fault === "renewed-worker") { await worker.stop(); worker.start(ctx); await worker.waitForDrain(); }
        await click(`reroutenew:${id}:10`); await click(`reroutenew:${id}:10`);
        // Only the existing same warm worker may resolve queued readback after a lost/mismatched commit reply.
        const confirmed = appended && fault !== "lost-before" && !["changed-turn", "extra-receipt", "recipient-after", "local-after", "canonical-after", "registration-after", "binding-after", "renewed-worker"].includes(fault);
        assert.equal(harness.events.some(value => value.includes("Input queued in the rebound Thread")), confirmed, JSON.stringify(harness.events));
        assert.equal(commits, appended ? 1 : 0);
        assert.equal(preparations, ["follower", "inactive"].includes(fault) ? 0 : ["invalid-control-plan", "prepare-refused", "missing-reader", "missing-owner"].includes(fault) ? 3 : 1,
          "Only unissued preflight refusals may prepare again; captured admitted plans never recompute");
        assert.equal(executions, 1, "No update-handler replay"); assert.equal(Updates.inspectTelegramDeferredSourceCompletion(original), undefined, "Queue admission is not source disposal");
        assert.equal(harness.events.some(value => value.startsWith("abort") || value.startsWith("clear")), false,
          "Slash-looking prepared text grants no command/control semantics");
        if (fault !== "idle") { assert.ok(harness.telegramQueueStore.getQueuedItems().includes(old)); assert.deepEqual(harness.activeTurnRuntime.get(), old); }
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), fault !== "idle"); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), fault !== "idle");
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally { publication.resolve(); await flush(); await worker.stop(); unregister(); }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}

for (const mode of ["work", "cleanup", "issue"] as const) {
for (const fault of ["clear", "local-model", "tools", "messages", "control", "dispatch", "compaction", "old-active", "old-queue", "new-queue", "unknown-queue",
  "publication", "logical-delivery", "api-chat", "api-other-thread", "command-render", "command-api", "command-unknown", "unstarted", "missing-collector", "context-before", "profile-before", "wrong-old-target", "follower",
  "admission-work", "admission-context", "after-context", "after-generation", "after-session", "after-epoch", "after-operator", "after-profile", "after-local", "after-canonical", "after-port", "malformed", "target-mutated", "getter-loss", "caller-mutated", "source-stopped", "chooser-expired",
  ...(mode !== "work" ? ["after-work", "after-delivery", "after-claim", "admission-claim", "after-veto-port", "missing-veto", "veto-unknown", "after-provision"] as const : []),
  ...(mode === "issue" ? ["delete-absent", "delete-rejected", "delete-lost", "schedule-clear", "schedule-busy", "schedule-settled", "schedule-drain-publication", "schedule-drain-activity", "schedule-drain-delivery", "schedule-drain-api", "schedule-running-hint", "schedule-first-delay", "schedule-stale-scope", "schedule-drain-lost", "schedule-drain-busy-stream", "schedule-running-busy", "schedule-drain-idle-unknown", "prelaunch-clear", "prelaunch-lost", "prelaunch-rejected", "prelaunch-busy", "prelaunch-source-stop", "prelaunch-voice", "prelaunch-file", "prelaunch-album"] as const : [])] as const) {
  test(`Released leader ${mode === "work" ? "work observation" : mode === "cleanup" ? "cleanup preparation" : "cleanup issuance"} fences fresh existing owners independently of source (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, path = join(dirname(f.path), "work-original.json"), commandCase = fault.startsWith("command-"), prelaunchCase = fault.startsWith("prelaunch-");
      const commandEntered = Promise.withResolvers<void>(), commandRender = Promise.withResolvers<void>(), commandApiEntered = Promise.withResolvers<void>(), commandApi = Promise.withResolvers<void>(), commandDone = Promise.withResolvers<void>();
      const commandBodies: Record<string, unknown>[] = [];
      const journal = Journal.createTelegramUpdateJournalStore({ path, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "work" }) });
      const key = Journal.createTelegramUpdateJournalBindingKey({ path, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "work" }) });
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:work` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, generation = 1, sessionId = "session", epoch = "epoch", operator = 7, foreignProfile = false, idle = true, messages = false, control = false, samples = 0, readAdmissions = 0;
      let stage: "none" | "before" | "after" = "none", original: TestMessage | undefined;
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const drainCase = fault.startsWith("schedule-drain-") || ["schedule-running-hint", "schedule-running-busy", "schedule-first-delay", "schedule-stale-scope"].includes(fault);
      const captureDrain = drainCase ? Lifecycle.createTelegramSessionDrainObserver({
        context: { get: () => ctx, getGeneration: () => generation, isCurrent: (value, expected) => value === ctx && current && expected === generation },
        captureAuthority: () => ({ epoch, operator, foreignProfile }),
        isAuthorityActive: value => value.epoch === epoch && value.operator === operator && value.foreignProfile === foreignProfile,
        onDrained: value => harness.routeRuntime.onDeliverySettled(value),
      }) : undefined;
      const publication = Activity.createTelegramActivityPublicationRuntime({ captureDrain: () => captureDrain?.() }),
        activity = Activity.createTelegramActivityBridgeRuntime({ generation: "work", captureDrain: () => captureDrain?.() });
      const api = createTelegramApiTargetActivityRuntime({ captureDrain: () => captureDrain?.() });
      const delivery = Delivery.createTelegramDeliveryLifecycleHooks(() => Delivery.createTelegramDeliveryRuntime({ generation: "work", captureDrain: () => captureDrain?.(), getActiveTurnTarget: () => f.request.binding.target,
        getInstanceTarget: () => f.request.target, getAggregateTarget: () => f.request.target, isExplicitTargetAuthorized: () => true,
        renderView: view => [{ text: view.text, parseMode: "markdown" }], async sendChunk() { started.resolve(); await finish.promise; return 1; },
        async editChunk() {}, async deleteMessage() { assert.fail("Work observation cannot delete"); }, async sendChatAction() {},
      }));
      const oldMenuState: Menu.TelegramModelMenuState = { chatId: 7, threadId: 10, messageId: 0, mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [] };
      const commandRendered = createTelegramRenderedMessageDeliveryRuntime({ async sendMessage(body) {
        const end = api.begin("sendMessage", body); commandBodies.push(body as unknown as Record<string, unknown>); commandApiEntered.resolve();
        try { await commandApi.promise; if (fault === "command-unknown") throw new Error("Issued old-target command outcome unconfirmed"); return { message_id: 750 }; } finally { end(); }
      }, async sendRichMessage() { assert.fail("No rich fallback"); }, async editMessage() { assert.fail("No edit"); } });
      const oldMenus = Menu.createTelegramMenuActionRuntime({ async getModelMenuState() { commandEntered.resolve(); await commandRender.promise; return oldMenuState; },
        storeModelMenuState() { commandDone.resolve(); }, buildStatusHtml: () => "<b>Old command</b>", getActiveModel: () => undefined, getThinkingLevel: () => "medium",
        isIdle: () => true, canOfferInFlightModelSwitch: () => false, sendTextReply: commandRendered.sendTextReply,
        sendInteractiveMessage: commandRendered.sendInteractiveMessage, editInteractiveMessage: commandRendered.editInteractiveMessage });
      const choosers: string[] = [], deletions: Record<string, unknown>[] = [];
      // Issuance reaches the real Bot API runtime so absent/rejected/lost outcomes use its actual error classes.
      const deleteApi = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const originalFetch = globalThis.fetch;
      if (mode === "issue") globalThis.fetch = async () => {
        // A plain lost response, not a connection failure: transport fallback must never reach a real network.
        if (fault === "delete-lost" || fault === "schedule-drain-lost" || fault === "prelaunch-lost") throw new Error("Issued deleteForumTopic response lost");
        if (fault === "delete-absent") return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }), { status: 400 });
        if (fault === "delete-rejected" || fault === "prelaunch-rejected") return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: not enough rights to delete topic" }), { status: 400 });
        return new Response(JSON.stringify({ ok: true, result: true }));
      };
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        ...(prelaunchCase ? { liveRebindCleanupSchedule: { delaysMs: [25], intervalMs: 60_000, windowMs: 600_000 } } : {}),
        ...(fault.startsWith("schedule-") ? { liveRebindCleanupSchedule: fault === "schedule-settled" || drainCase
          ? { delaysMs: [400], intervalMs: 60_000, windowMs: 600_000 }
          : { delaysMs: [400], intervalMs: 50, windowMs: fault === "schedule-busy" ? 800 : 60_000 } } : {}),
        beginCommandEffectWork: commandCase ? publication.beginWork : undefined,
        async sendStatusMessage(...args) { if (args[3] === 10 && commandCase) await oldMenus.sendStatusMessage(...args); },
        recordRuntimeEvent(_category, _error, details) {
          if (commandCase && details?.phase === "menu-render") commandDone.resolve();
        },
        downloadFile: async (fileId, fileName) => {
          const path = join(dirname(f.path), `${fileId}-${fileName}`);
          writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5mkAAAAASUVORK5CYII=", "base64"));
          return path;
        },
        configStore: { get: () => ({}), getAllowedUserId: () => operator, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => foreignProfile ? f.otherJournalKey : key, getSessionGeneration: () => generation, getCurrentLeaderEpoch: () => epoch,
        isContextActive: value => value === ctx && current, hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => true,
        getLiveThreadTargets: () => [local.getTarget()!], workspaceRestoreRecipient: { getSessionId: () => sessionId, getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry() },
        async runWorkspaceOperation(input, action) { return operations.run(input, async () => {
          if (stage !== "none") { readAdmissions++; if (stage === "before") { entered.resolve(); await resume.promise; } }
          const result = await action();
          if (stage === "after") { entered.resolve(); await resume.promise; }
          return result;
        }); }, setCurrentLeaderIdentity(value) { local.set(value); }, isIdle: () => idle,
        async sendInteractiveMessage(...args) { choosers.push(JSON.stringify(args[3])); return 500; }, async callApi(method, body, options) {
          if (prelaunchCase && method === "createForumTopic") return { message_thread_id: 42, name: "Temporary" } as never;
          if (method === "editForumTopic") return true as never;
          if (mode === "issue" && method === "deleteForumTopic") {
            assert.ok(ledger.read().leases.length > 0, "Deletion is issued inside the same fresh Workspace admission");
            assert.equal(f.store.listLiveRebindings()[0]?.cleanup, "issued", "The durable issue marker precedes the request");
            assert.equal(options?.maxAttempts, 1, "Live cleanup deletion is never retried by transport");
            if (prelaunchCase) {
              assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0, "Deletion must precede admission of the moved prompt");
              assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
            }
            deletions.push(structuredClone(body));
            const end = api.begin(method, body);
            try { return await deleteApi.call(method, body, options) as never; } finally { end(); }
          }
          assert.fail(`Observation cannot issue API ${method}`);
        },
      });
      const getter = Bindings.createTelegramLiveTargetWorkObserver({ queue: harness.telegramQueueStore, activeTurn: harness.activeTurnRuntime,
        lifecycle: harness.bridgeRuntime.lifecycle, isIdle: () => idle, hasPendingMessages: () => messages, hasPendingControl: () => control, publication, activity, delivery, api });
      harness.routingDeps.canUsePreDispatchRebind = () => prelaunchCase;
      const admissionErrors: string[] = [];
      const record = harness.routingDeps.recordRuntimeEvent;
      harness.routingDeps.recordRuntimeEvent = (category, error, details) => {
        if (details?.phase === "live-rebind-input-admission" || prelaunchCase) admissionErrors.push(`${String(details?.phase)}: ${String(error)}`);
        return record?.(category, error, details);
      };
      let busyAtRelease: Threads.TelegramWorkspaceLiveRebindIntent | undefined;
      if (fault === "schedule-busy" || fault === "schedule-settled") {
        const advance = f.store.advanceLiveRebind;
        f.store.advanceLiveRebind = (...args) => {
          const result = advance.apply(f.store, args);
          if (args[1] === "release" && result) {
            // Install old-target work at the real release, before the first cleanup timer can run.
            busyAtRelease = structuredClone(result);
            harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
          }
          return result;
        };
      }
      const ports = harness.routingDeps.workspaceRestoreRecipient!;
      ports.observeLeaderWork = fault === "missing-collector" ? undefined : (target, value) => {
        samples++; assert.deepEqual(target, f.request.binding.target, "Only the operation's old target may be sampled"); assert.equal(value, ctx);
        assert.ok(ledger.read().leases.length > 0 || ((mode !== "work" || commandCase) && samples > 1), "Initial collection requires actual admission; later refusal samples grant no retained lease");
        if (fault === "prelaunch-source-stop") worker.stop();
        if (fault === "target-mutated") target.threadId = 99;
        if (fault === "malformed") return { ...getter(target, value), deliveryPending: undefined! };
        if (fault === "getter-loss") return { ...getter(target, value), get sessionBusy() { current = false; return false; } };
        return getter(target, value);
      };
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({ journal,
        getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:work`, sessionGeneration: 1 }),
        expireRoutingInput: harness.routeRuntime.expireRoutingInput,
        async defaultHandle(update, value, fence) { if (update.message) original = update.message; await harness.routeRuntime.handleUpdate(update, value, fence); },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90, sourceMessageIds: [90],
        queueOrder: 90, queueLane: "default", laneOrder: 90, queuedAttachments: [], content: [], historyText: "old work", statusSummary: "held", reactionSuppressionEmoji: "💩",
        admissionReceipts: [{ queueKind: "prompt", receiptId: "unready-old", sourceUpdateIds: [90], journalBindingKey: key }] };
      let sending: Promise<unknown> | undefined, reservation: ReturnType<typeof publication.reserve> | undefined, endApi: (() => void) | undefined;
      const originalNow = Date.now;
      try {
        activity.onSessionStart?.(); if (fault !== "unstarted") await delivery.onSessionStart();
        worker.start(ctx); await worker.waitForDrain();
        if (commandCase) {
          journal.appendBatch([{ update_id: 50, message: { message_id: 50, message_thread_id: 10, text: "/status", chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } } }]);
          worker.signal(); await worker.waitForDrain(); await commandEntered.promise; assert.equal(journal.read().entries.some(entry => entry.updateId === 50), false);
        }
        const sources = fault === "prelaunch-album" ? [100, 101] : [100];
        journal.appendBatch(sources.map(update_id => ({ update_id, message: { message_id: update_id,
          ...(prelaunchCase ? {} : { message_thread_id: 42 }), chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
          ...(fault === "prelaunch-voice" ? { voice: { file_id: "voice", file_unique_id: "voice", duration: 1 } }
            : fault === "prelaunch-file" ? { document: { file_id: "file", file_unique_id: "file", file_name: "input.txt" } }
            : fault === "prelaunch-album" ? { media_group_id: "album", photo: [{ file_id: `photo-${update_id}`, file_unique_id: `photo-${update_id}`, width: 1, height: 1 }] }
            : { text: prelaunchCase ? "Hello from All" : "/status" }),
        } })));
        worker.signal(); await worker.waitForDrain();
        if (fault === "prelaunch-album") await harness.routingDeps.mediaGroupRuntime.flushMessage(100);
        if (fault === "prelaunch-busy") idle = false;
        assert.ok(choosers[0], JSON.stringify({ events: harness.events, entries: journal.read().entries }));
        const id = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        journal.appendBatch([{ update_id: 200, callback_query: { id: "choose-work", from: { id: 7, is_bot: false }, data: `reroutenew:${id}:10`,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
        for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve));
        // A late observer must still see the original busy veto, even after the 800ms cleanup window.
        if (fault === "schedule-busy") await new Promise(resolve => setTimeout(resolve, 900));
        if (prelaunchCase) {
          const value = f.store.listLiveRebindings()[0]!;
          assert.ok(value, JSON.stringify({ events: harness.events, admissionErrors }));
          if (fault === "prelaunch-source-stop") {
            assert.equal(current, true, "Pi context is unchanged; only the originating update generation stopped");
            assert.equal(value.inputRelease, "held");
            assert.equal(value.cleanup, undefined);
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.deepEqual(deletions, [], "Source stop fences issuance and cannot arm the deferred scheduler");
            assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
            assert.deepEqual(ledger.read().leases, []); f.assertOtherProfile(); return;
          }
          assert.equal(value.inputRelease, "accepted", JSON.stringify({ admissionErrors, events: harness.events }));
          assert.equal(choosers.length, 1, "One chooser for the whole coalesced source");
          assert.deepEqual(value.request.source.updateIds, sources);
          const turn = harness.telegramQueueStore.getQueuedItems()[0];
          assert.ok(turn?.kind === "prompt");
          if (["prelaunch-voice", "prelaunch-file", "prelaunch-album"].includes(fault))
            assert.ok(turn.historyText.includes("[attachments]"));
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 1, "Preserved input is admitted once on the new target");
          assert.deepEqual(harness.telegramQueueStore.getQueuedItems()[0]?.target, f.request.target);
          if (fault === "prelaunch-busy") {
            assert.equal(value.phase, "released"); assert.equal(value.cleanup, undefined); assert.deepEqual(deletions, []);
            current = false;
          } else {
            assert.equal(value.phase, "finished");
            assert.equal(value.cleanup, fault === "prelaunch-lost" ? "unknown" : fault === "prelaunch-rejected" ? "failed" : "confirmed");
            assert.equal(deletions.length, 1);
            const protectedTargets = f.threads.listProtectedLiveRebindTargets();
            assert.deepEqual(protectedTargets, fault === "prelaunch-lost" ? [f.request.binding.target] : []);
            await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(deletions.length, 1);
          }
          assert.deepEqual(ledger.read().leases, []); f.assertOtherProfile(); return;
        }
        assert.ok(Updates.inspectTelegramDeferredSourceCompletion(original), "The real command original is already disposed by worker ACK");
        const intent = fault === "schedule-busy" || fault === "schedule-settled" ? busyAtRelease : structuredClone(f.store.listLiveRebindings()[0]!);
        assert.ok(intent); assert.equal(intent.phase, "released");
        if (drainCase) {
          const held = publication.beginWork();
          if (fault === "schedule-first-delay") {
            held.settle("settled");
            for (let i = 0; i < 10; i++) harness.routeRuntime.onDeliverySettled(ctx);
            await new Promise(resolve => setTimeout(resolve, 150));
            assert.deepEqual(deletions, [], "Hints cannot shorten the whole first delay");
          } else if (fault === "schedule-running-hint" || fault === "schedule-running-busy") {
            stage = "after";
            await entered.promise;
            const beforeSamples = samples;
            if (fault === "schedule-running-busy") idle = false;
            held.settle("settled");
            for (let i = 0; i < 10; i++) harness.routeRuntime.onDeliverySettled(ctx);
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.deepEqual(deletions, [], "A running attempt cannot be duplicated while its admission is held");
            stage = "none"; resume.resolve();
            if (fault === "schedule-running-busy") {
              await harness.routeRuntime.waitForRestoreSettlement();
              assert.equal(samples, beforeSamples, "A retained running hint cannot launch another attempt while the agent is now busy");
              assert.deepEqual(deletions, []);
              idle = true; harness.routeRuntime.onSessionSettled(ctx);
            }
          } else if (fault === "schedule-stale-scope") {
            await new Promise(resolve => setTimeout(resolve, 600));
            generation += 1;
            held.settle("settled");
            harness.routeRuntime.onDeliverySettled(ctx);
            await new Promise(resolve => setTimeout(resolve, 150));
            assert.deepEqual(deletions, [], "Neither a late drain nor a new-context hint can wake the old chain");
            assert.equal(f.store.listLiveRebindings()[0]?.cleanup, undefined);
            current = false;
            return;
          } else if (fault === "schedule-drain-busy-stream" || fault === "schedule-drain-idle-unknown") {
            idle = false; held.settle("settled");
            await new Promise(resolve => setTimeout(resolve, 600));
            if (fault === "schedule-drain-idle-unknown") harness.routingDeps.isIdle = () => undefined!;
            const beforeSamples = samples;
            for (let i = 0; i < 173; i++) {
              await publication.enqueue(async () => {});
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            await harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(samples, beforeSamples, "A sequential publication stream must not spend fresh Workspace admissions while busy or not proven idle");
            assert.deepEqual(deletions, []);
            const final = publication.reserve();
            idle = true; harness.routeRuntime.onSessionSettled(ctx);
            await harness.routeRuntime.waitForRestoreSettlement();
            assert.deepEqual(deletions, [], "Settlement cannot bypass remaining final delivery");
            harness.routingDeps.isIdle = () => idle;
            await final.publish(async () => {});
            await new Promise<void>(resolve => setImmediate(resolve));
            await harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(samples, beforeSamples + 2, "Only settlement and actual final delivery may start additional cleanup checks");
          } else if (fault === "schedule-drain-lost") {
            await new Promise(resolve => setTimeout(resolve, 600)); held.settle("settled");
          } else {
            const activityEntered = Promise.withResolvers<void>(), activityFinish = Promise.withResolvers<void>();
            const unregister = Activity.registerTelegramActivityHandler({ id: "cleanup-drain", async handle() { activityEntered.resolve(); await activityFinish.promise; } });
            const end = api.begin("editMessageText", { chat_id: 7, message_id: 999 });
            const send = Delivery.sendTelegramView({ text: "held" }, { scope: { kind: "target", target: f.request.binding.target } });
            activity.onAgentStart(f.request.binding.target);
            await Promise.all([started.promise, activityEntered.promise]);
            const release = {
              publication: async () => { held.settle("settled"); },
              activity: async () => { activityFinish.resolve(); for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve)); },
              delivery: async () => { finish.resolve(); await send; assert.equal(delivery.hasPendingTarget(f.request.binding.target), false); },
              api: async () => { end(); },
            };
            try {
              await new Promise(resolve => setTimeout(resolve, 600));
              harness.routeRuntime.onSessionSettled(ctx);
              await harness.routeRuntime.waitForRestoreSettlement();
              const last = fault.slice("schedule-drain-".length) as keyof typeof release;
              for (const key of Object.keys(release) as Array<keyof typeof release>) if (key !== last) {
                await release[key](); await new Promise(resolve => setTimeout(resolve, 25));
                await harness.routeRuntime.waitForRestoreSettlement();
                assert.deepEqual(deletions, [], "Every remaining owner still blocks deletion");
              }
              await release[last]();
            } finally { activityFinish.resolve(); finish.resolve(); await send; end(); unregister(); }
          }
          for (let i = 0; i < 100 && f.store.listLiveRebindings()[0]?.phase !== "finished"; i++) await new Promise(resolve => setTimeout(resolve, 10));
          await harness.routeRuntime.waitForRestoreSettlement();
          const row = f.store.listLiveRebindings()[0]!;
          assert.equal(row.phase, "finished", "A drain or retained running hint beats the 60-second fallback");
          assert.equal(row.cleanup, fault === "schedule-drain-lost" ? "unknown" : "confirmed");
          assert.equal(deletions.length, 1);
          assert.deepEqual(ledger.read().leases, []); assert.deepEqual(local.getTarget(), f.request.target); f.assertOtherProfile();
          await new Promise(resolve => setTimeout(resolve, 150));
          assert.equal(deletions.length, 1, "API drain after an issued or unknown delete cannot trigger replay");
          return;
        }
        if (fault.startsWith("schedule-")) {
          // The confirmed chooser release schedules bounded attempts; only a running attempt joins settlement.
          if (fault === "schedule-settled") {
            // The busy first attempt leaves a minute-long wait; the settled session wakes it instead.
            await new Promise(resolve => setTimeout(resolve, 700)); await harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(f.store.listLiveRebindings()[0]?.cleanup, undefined, "A busy session keeps the old tab");
            harness.bridgeRuntime.lifecycle.setActiveToolExecutions(0);
            harness.routeRuntime.onSessionSettled({ cwd: "/elsewhere" });
            await new Promise(resolve => setTimeout(resolve, 100)); await harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(f.store.listLiveRebindings()[0]?.cleanup, undefined, "A stale context wakes nothing, even when idle");
            harness.routeRuntime.onSessionSettled(ctx);
          }
          for (let i = 0; i < 200 && f.store.listLiveRebindings()[0]?.phase !== "finished"; i++) await new Promise(resolve => setTimeout(resolve, 10));
          await harness.routeRuntime.waitForRestoreSettlement();
          const row = f.store.listLiveRebindings()[0]!;
          assert.equal(row.phase, "finished");
          if (fault === "schedule-clear" || fault === "schedule-settled") {
            assert.equal(row.cleanup, "confirmed"); assert.deepEqual(deletions, [{ chat_id: 7, message_thread_id: 10 }]);
          } else {
            assert.equal(row.cleanup, "not-issued", "A bounded window ends honestly instead of blocking the binding forever");
            assert.deepEqual(deletions, [], "Elapsed time never authorizes deletion");
          }
          assert.deepEqual(local.getTarget(), f.request.target); assert.deepEqual(ledger.read().leases, []); f.assertOtherProfile();
          await new Promise(resolve => setTimeout(resolve, 150));
          assert.equal(deletions.length, fault === "schedule-busy" ? 0 : 1, "No attempt follows a terminal outcome");
          return;
        }
        const beforeWorkspace = f.threads.listWorkspaceBindings(), beforeJournal = readFileSync(path, "utf8"), beforeEffects = [...harness.events];
        if (fault === "local-model") idle = false;
        if (fault === "tools") harness.bridgeRuntime.lifecycle.setActiveToolExecutions(2);
        if (fault === "messages") messages = true;
        if (fault === "control") control = true;
        if (fault === "dispatch") harness.bridgeRuntime.lifecycle.setDispatchPending(true);
        if (fault === "compaction") harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
        if (fault === "old-active") harness.activeTurnRuntime.set(old);
        if (fault === "old-queue") harness.telegramQueueStore.setQueuedItems([old]);
        if (fault === "new-queue") harness.telegramQueueStore.setQueuedItems([{ ...old, target: f.request.target }]);
        if (fault === "unknown-queue") harness.telegramQueueStore.setQueuedItems([{ ...old, target: undefined }]);
        if (fault === "publication") reservation = publication.reserve();
        if (fault === "logical-delivery") { sending = Delivery.sendTelegramView({ text: "pending old reply" }, { scope: { kind: "target", target: f.request.binding.target } }); await started.promise; assert.equal(api.hasPendingTarget(f.request.binding.target), false); }
        if (fault === "api-chat") endApi = api.begin("editMessageText", { chat_id: 7, message_id: 90 });
        if (fault === "api-other-thread") endApi = api.begin("sendMessage", { chat_id: 7, message_thread_id: 42 });
        if (fault === "context-before") current = false;
        if (fault === "profile-before") foreignProfile = true;
        if (fault === "wrong-old-target") intent.request.binding.target.threadId = 99;
        if (fault === "follower") intent.recipient.kind = "follower";
        if (fault === "source-stopped") { await worker.stop(); original!.text = "disposed carrier changed"; }
        if (fault === "chooser-expired") Date.now = () => originalNow() + 61 * 60_000;
        if (commandCase && fault !== "command-render") { commandRender.resolve(); await commandApiEntered.promise;
          if (fault === "command-unknown") { commandApi.resolve(); await commandDone.promise; await new Promise(resolve => setImmediate(resolve)); assert.equal(publication.hasUnconfirmed(), true); }
        }
        const queued = harness.telegramQueueStore.getQueuedItems(), queueSnapshot = structuredClone(queued), active = structuredClone(harness.activeTurnRuntime.get());
        if (fault === "missing-veto") (f.threads as Partial<Threads.TelegramTopicTargetStore>).isWorkspaceLiveRebindCleanupTargetProtected = undefined;
        if (fault === "veto-unknown") f.threads.isWorkspaceLiveRebindCleanupTargetProtected = () => undefined!;
        stage = fault.startsWith("admission-") ? "before" : "after";
        const task = mode === "work" ? harness.routeRuntime.observeLiveRebindLeaderWork(intent, ctx) : mode === "cleanup"
          ? harness.routeRuntime.prepareLiveRebindLeaderCleanup(intent, ctx) : harness.routeRuntime.issueLiveRebindLeaderCleanup(intent, ctx);
        const early = ["missing-collector", "context-before", "profile-before", "wrong-old-target", "follower", "malformed", "target-mutated", "getter-loss", "missing-veto"].includes(fault);
        if (!early) {
          await entered.promise;
          if (fault === "admission-work") { idle = false; harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1); }
          if (fault === "admission-context" || fault === "after-context") current = false;
          if (fault === "after-generation") generation++;
          if (fault === "after-session") sessionId = "replacement";
          if (fault === "after-epoch") epoch = "replacement";
          if (fault === "after-operator") operator = 8;
          if (fault === "after-profile") foreignProfile = true;
          if (fault === "after-local") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
          if (fault === "after-canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "after-port") ports.observeLeaderWork = () => ({ sessionBusy: false, targetWork: false, deliveryPending: false, unknown: false });
          if (fault === "caller-mutated") intent.request.binding.target.threadId = 99;
          if (fault === "after-work") harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
          if (fault === "after-delivery") reservation = publication.reserve();
          if (fault === "after-claim" || fault === "admission-claim") assert.ok(f.threads.claimWorkspaceIdentity("/repo", "contender", "old", { existingBindingOnly: true, sessionId: "session" }));
          if (fault === "after-veto-port") f.threads.isWorkspaceLiveRebindCleanupTargetProtected = () => false;
          if (fault === "after-provision") { f.threads.upsertPendingProvision({ id: "unknown-provision", owner: "leader", instanceId: "other", slot: "B", startedAtMs: 1 }); await f.threads.persist(); }
        }
        resume.resolve();
        const observation = await task;
        const rejected = early || ["admission-context", "after-context", "after-generation", "after-session", "after-epoch", "after-operator", "after-profile", "after-local", "after-canonical", "after-port"].includes(fault) ||
          (mode === "cleanup" && ["command-render", "command-api", "command-unknown", "local-model", "tools", "messages", "control", "dispatch", "compaction", "admission-work", "old-active", "old-queue", "publication", "logical-delivery", "api-chat", "unknown-queue", "unstarted", "after-work", "after-delivery", "after-claim", "admission-claim", "after-veto-port", "veto-unknown"].includes(fault));
        // Issuance finishes inside admission, so a change after admission cannot revoke the issued deletion or its record.
        const issueNotReady = ["command-render", "command-api", "command-unknown", "local-model", "tools", "messages", "control", "dispatch", "compaction",
          "admission-work", "old-active", "old-queue", "publication", "logical-delivery", "api-chat", "unknown-queue", "unstarted", "admission-claim", "veto-unknown"].includes(fault);
        if (mode === "issue") assert.equal(observation?.status, early || fault === "admission-context" ? undefined : issueNotReady ? "not-ready" : "finished");
        else assert.equal(!!observation, !rejected);
        if (observation?.status === "prepared") {
          assert.deepEqual(observation, { status: "prepared", operationId: intent.request.operationId, target: f.request.binding.target, recipientTarget: f.request.target, leaderEpoch: "epoch" });
          assert.equal("actions" in observation, false, "Preparation cannot enter the generic destructive apply path");
          assert.equal(samples, 2, "Fresh initial admission and post-await refusal collection are both required");
        }
        if (observation?.status === "observed") {
          assert.equal(observation.status, "observed"); assert.equal(observation.operationId, intent.request.operationId);
          assert.deepEqual(observation.oldTarget, f.request.binding.target); assert.deepEqual(observation.sourceUpdateIds, [100]);
          assert.deepEqual(observation.recipient, { instanceId: "old", sessionId: "session", generation: "1", bindingKey: key });
          assert.deepEqual(observation.work, { sessionBusy: ["local-model", "tools", "messages", "control", "dispatch", "compaction", "admission-work"].includes(fault),
            targetWork: ["old-active", "old-queue"].includes(fault), deliveryPending: ["command-render", "command-api", "publication", "logical-delivery", "api-chat"].includes(fault), unknown: ["command-unknown", "unknown-queue", "unstarted"].includes(fault) });
        }
        assert.equal(harness.telegramQueueStore.getQueuedItems(), queued); assert.deepEqual(queued, queueSnapshot); assert.deepEqual(harness.activeTurnRuntime.get(), active);
        assert.equal(readFileSync(path, "utf8"), beforeJournal); assert.deepEqual(f.threads.listWorkspaceBindings(), beforeWorkspace);
        assert.deepEqual(harness.events.filter(value => !value.startsWith("event:routing:")), beforeEffects.filter(value => !value.startsWith("event:routing:")),
          "Read refusals may record diagnostics, never dispatch or publish UI/cleanup effects");
        assert.equal(ledger.read().leases.length, 0);
        assert.equal(readAdmissions, ["missing-collector", "context-before", "profile-before", "follower", "missing-veto"].includes(fault) ? 0 : 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
        if (mode === "issue") {
          // A private-chat missing-topic answer is unreachable, not a confirmed removal.
          const cleanup = fault === "delete-absent" || fault === "delete-lost" ? "unknown" : fault === "delete-rejected" ? "failed" : "confirmed";
          if (observation?.status === "finished") {
            assert.deepEqual(observation, { status: "finished", operationId: intent.request.operationId, cleanup, recorded: true });
            assert.deepEqual(deletions, [{ chat_id: 7, message_thread_id: 10 }], "Exactly one deletion of the operation's old target");
            assert.equal(f.store.listLiveRebindings()[0]?.phase, "finished"); assert.equal(f.store.listLiveRebindings()[0]?.cleanup, cleanup);
            if (fault !== "after-local") assert.deepEqual(local.getTarget(), f.request.target, "Cleanup never rolls back the new binding");
            stage = "none";
            assert.equal(await harness.routeRuntime.issueLiveRebindLeaderCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined,
              "A finished or unknown issuance is never repeated");
            assert.equal(deletions.length, 1);
          } else {
            assert.deepEqual(deletions, [], "Refused issuance sends no deletion");
            if (fault !== "after-canonical") assert.equal(f.store.listLiveRebindings()[0]?.cleanup, undefined, "Refusal leaves no issue marker");
          }
        }
        if (fault === "clear" && mode !== "issue") {
          if (observation?.status === "prepared") observation.target.threadId = 99;
          if (observation?.status === "observed") { observation.oldTarget.threadId = 99; observation.sourceUpdateIds.push(999); observation.work.sessionBusy = true; }
          harness.activeTurnRuntime.set(old);
          if (mode === "cleanup") {
            assert.equal(await harness.routeRuntime.prepareLiveRebindLeaderCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined, "Earlier preparation and mutated output cannot clear newly arrived work");
          } else {
            const refreshed = await harness.routeRuntime.observeLiveRebindLeaderWork(f.store.listLiveRebindings()[0]!, ctx);
            assert.equal(refreshed!.work.targetWork, true); assert.deepEqual(refreshed!.oldTarget, f.request.binding.target); assert.deepEqual(refreshed!.sourceUpdateIds, [100]);
            assert.equal(samples, 2, "A clear result is never cached as later idle authority");
          }
        }
        if (["missing-collector", "context-before", "profile-before", "wrong-old-target", "follower", "admission-context"].includes(fault)) assert.equal(samples, 0);
        if (commandCase) {
          stage = "none"; commandRender.resolve(); commandApi.resolve(); await commandDone.promise; await new Promise(resolve => setImmediate(resolve));
          assert.equal(commandBodies.length, 1); assert.equal(commandBodies[0]!.message_thread_id, 10); assert.equal(publication.hasPending(), false);
          assert.equal(publication.hasUnconfirmed(), fault === "command-unknown");
          const renewed = mode === "issue" ? await harness.routeRuntime.issueLiveRebindLeaderCleanup(f.store.listLiveRebindings()[0]!, ctx)
            : await harness.routeRuntime.prepareLiveRebindLeaderCleanup(f.store.listLiveRebindings()[0]!, ctx);
          assert.equal(mode === "issue" ? renewed?.status === "finished" : !!renewed, fault !== "command-unknown", "Only actual settled current work can prepare; unknown is not idle");
          if (mode === "issue") assert.equal(deletions.length, fault === "command-unknown" ? 0 : 1);
          assert.equal(readFileSync(path, "utf8"), beforeJournal); assert.deepEqual(f.threads.listWorkspaceBindings(), beforeWorkspace); f.assertOtherProfile();
          assert.deepEqual(f.threads.listPendingCleanups(), []);
        }
      } finally { commandRender.resolve(); commandApi.resolve(); resume.resolve(); finish.resolve(); endApi?.(); if (reservation) await reservation.publish(async () => {}); await sending; Date.now = originalNow;
        globalThis.fetch = originalFetch; await worker.stop(); activity.onSessionShutdown(); await delivery.onSessionShutdown(); }
    }, "leader", true);
  });
}
}

for (const commandName of ["compact", "new"] as const) {
for (const scenario of ["pre-dispatch", "pre-dispatch-protected", "current", "all-source", "source-before", "native-before", "recipient-before", "apply-lost", "recipient-held", "canonical-held", "local-held", "worker-held", "response", "invalid-id", "failed", "missing-send", "missing-capture", "capture-refused", "follower", "inactive", "lost-before", "lost-after", "wrong-ack"] as const) {
  test(`Admitted live ${commandName} separates handled confirmation, source ACK and independent delivery (${scenario})`, async () => {
    const prelaunch = scenario.startsWith("pre-dispatch"), protectedWork = scenario === "pre-dispatch-protected";
    const clearBeforeDispatch = prelaunch && !protectedWork, fault = prelaunch ? "current" : scenario;
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), `${commandName}-originals.json`), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: `admitted-${commandName}` }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:${commandName}` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, applications = 0, removals = 0, executions = 0, admissions = 0, selecting = false;
      let effectGuard: (() => void) | undefined;
      const responseGate = Promise.withResolvers<void>(), originals = new Map<number, TestMessage>(), choosers: string[] = [];
      const requests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (input, init) => {
        const method = String(input).split("/").at(-1);
        if (method !== "sendMessage") return new Response(JSON.stringify({ ok: true, result: true }));
        requests.push(JSON.parse(String(init?.body))); await responseGate.promise;
        if (fault === "response") current = false;
        return new Response(JSON.stringify(fault === "failed" ? { ok: false, error_code: 400, description: "Dialog refused" }
          : { ok: true, result: { message_id: fault === "invalid-id" ? 0 : 980 } }), { status: fault === "failed" ? 400 : 200 });
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }], sendMessage: direct.sendMessage, editMessage: direct.editMessageText,
        sendRichMessage: direct.sendRichMessage, recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        configStore: { get: () => ({}), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [local.getTarget()!], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) {
          applications++;
          if (fault === "apply-lost") return;
          local.set(identity);
          if (fault === "recipient-before") current = false;
          if (fault === "source-before") originals.get(100)!.text = `/${commandName} changed`;
          if (fault === "native-before") {
            const { exists: _exists, serializedBytes: _bytes, ...snapshot } = journal.read();
            withTelegramFileTransaction(`${options.path}.transaction`, () => {
              (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = `/${commandName} changed`;
              writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
            });
          }
        }, sendTextReply: rendered.sendTextReply,
        async sendInteractiveMessage(...args) {
          if (!selecting) { choosers.push(JSON.stringify(args[3])); return 500; }
          assert.equal(args[4]?.assertAuthority, undefined);
          effectGuard = args[4]?.assertLocalAuthority; return rendered.sendInteractiveMessage(...args);
        }, async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (method === "editForumTopic") return true as never;
          if (prelaunch && method === "deleteForumTopic") {
            assert.equal(requests.length, 0, "Cleanup precedes the native confirmation producer");
            assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
            return true as never;
          }
          assert.fail(`Unexpected API ${method}`);
        },
      });
      if (prelaunch) {
        harness.routingDeps.canUsePreDispatchRebind = () => true;
        harness.routingDeps.liveRebindCleanupSchedule = { delaysMs: [10], intervalMs: 60_000, windowMs: 600_000 };
        harness.routingDeps.workspaceRestoreRecipient!.observeLeaderWork = () => ({ sessionBusy: protectedWork, targetWork: protectedWork, deliveryPending: false, unknown: false });
      }
      harness.routingDeps.requestNewSession = () => assert.fail("Selected confirmation cannot arm replacement");
      harness.routingDeps.sendUserMessage = () => assert.fail("Selected confirmation cannot enter the Pi gateway");
      harness.routingDeps.captureThreadNameRecipientAuthority = fault === "missing-capture" ? undefined : target => fault === "capture-refused" ? undefined :
        Threads.createTelegramWorkspaceThreadRenameRecipient({ store: f.threads, instanceId: "old", target, assertAuthority() {
          if (!current) throw new Error("Recipient lost");
        }, getAuthority: () => ({ context: ctx, sessionId: "session", sessionGeneration: 1, cwd: "/repo", botToken: "123:fixture",
          operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true, followerRegistered: false,
          localTarget: local.getTarget(), localSlot: "A" }) }).assertAuthority;
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true); harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      harness.bridgeRuntime.lifecycle.setCompactionInProgress(true); harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      harness.bridgeRuntime.abort.setHandler(() => assert.fail("Confirmation cannot abort active work"));
      if (clearBeforeDispatch) {
        harness.telegramQueueStore.setQueuedItems([]); harness.activeTurnRuntime.clear();
        harness.bridgeRuntime.lifecycle.setDispatchPending(false); harness.bridgeRuntime.lifecycle.setCompactionInProgress(false);
        harness.bridgeRuntime.lifecycle.setActiveToolExecutions(0);
      }
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: injectCompletedRemovalFault(journal, fault, () => { removals++; }), getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx && current,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:${commandName}`, sessionGeneration: 1 }),
        async defaultHandle(update, value, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string, messageId = 500) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `${commandName}-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: messageId, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100,
          ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: `/${commandName} ignored` } }]);
        worker.signal(); await worker.waitForDrain();
        const id = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        selecting = true;
        if (fault === "missing-send") harness.routingDeps.sendInteractiveMessage = undefined;
        await click(`reroutenew:${id}:10`); await flush();
        const prepared = !["missing-send", "missing-capture", "follower", "inactive"].includes(fault);
        const reported = prepared && !["source-before", "native-before", "recipient-before", "apply-lost", "capture-refused"].includes(fault);
        const issued = reported;
        const removed = reported && fault !== "lost-before", ack = removed && !["lost-after", "wrong-ack"].includes(fault);
        assert.equal(applications, prepared ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(requests.length, issued ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(removals, reported ? 1 : 0, "Handled confirmation, not held delivery, starts source disposal");
        assert.equal(ledger.read().leases.length, 0, "Held confirmation never retains chooser admission");
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !removed);
        if (prelaunch) {
          const value = f.store.listLiveRebindings()[0]!;
          assert.equal(value.inputRelease, "accepted");
          assert.equal(value.cleanup, protectedWork ? commandName === "new" ? "not-issued" : undefined : "confirmed");
          assert.equal(value.phase, protectedWork && commandName === "compact" ? "released" : "finished");
          if (protectedWork && commandName === "new") {
            assert.equal(value.oldTargetProtected, true);
            assert.deepEqual(f.threads.listProtectedLiveRebindTargets(), [f.request.binding.target], "A new-session confirmation cannot erase earlier old-target protection");
            assert.equal(f.threads.upsertWorkspaceBinding({ ...f.request.binding, target: f.request.binding.target }), undefined);
          }
        }
        if (issued) {
          assert.equal(typeof effectGuard, "function"); assert.doesNotThrow(effectGuard!);
          if (fault === "recipient-held") current = false;
          if (fault === "canonical-held") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "local-held") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
          if (fault === "worker-held") await worker.stop();
          if (["recipient-held", "canonical-held", "local-held"].includes(fault)) assert.throws(effectGuard!);
          else assert.doesNotThrow(effectGuard!, "Source-worker lifetime is not recipient delivery lifetime");
        }
        if (current && fault !== "worker-held") {
          await click(`reroutenew:${id}:10`); await flush();
          assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")),
            ack && !["canonical-held", "local-held"].includes(fault), JSON.stringify(harness.events));
          if (ack && !["canonical-held", "local-held"].includes(fault))
            assert.ok(harness.events.some(value => value.includes(prelaunch && !(protectedWork && commandName === "compact")
              ? protectedWork ? "old-Thread removal was not issued" : "old-Thread removal confirmed"
              : commandName === "compact" ? "confirmation delivery and actual compaction" : "confirmation delivery and actual session replacement")));
        }
        if (issued && !["recipient-held", "canonical-held", "local-held"].includes(fault)) {
          originals.get(100)!.text = "changed after handled confirmation";
          if (fault === "current") Object.defineProperty(originals.get(100)!, "text", {
            configurable: true, get() { assert.fail("Detached confirmation cannot read disposed source text"); },
          });
          assert.doesNotThrow(effectGuard!, "Detached delivery does not borrow ended source syntax");
        }
        responseGate.resolve(); await flush();
        const delivered = issued && !["recipient-held", "canonical-held", "local-held", "response", "invalid-id", "failed"].includes(fault);
        assert.deepEqual(ownership, delivered ? [980] : fault === "invalid-id" ? [0] : [],
          "Source ACK never asserts a valid publication message ID");
        assert.equal(requests.length, issued ? 1 : 0); assert.equal(removals, reported ? 1 : 0);
        assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !row.reply_parameters && !("assertAuthority" in row)));
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), clearBeforeDispatch ? [] : [old]);
        assert.deepEqual(harness.activeTurnRuntime.get(), clearBeforeDispatch ? undefined : old);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), !clearBeforeDispatch); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), !clearBeforeDispatch);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), clearBeforeDispatch ? 0 : 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        responseGate.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}

}

for (const operation of ["rename", "reset"] as const) {
for (const fault of ["current", "source", "journal-source", "owner-source", "owner-native-source", "owner-canonical", "owner-worker", "owner-recipient", "failed", "throw", "lost-before", "lost-after", "wrong-ack", "reply-recipient", "reply-response", "all-source", "missing-port", "bare", "follower"] as const) {
  test(`Admitted live explicit name ${operation} retains source across owner result, not detached reply (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "name-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-name" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:name` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let current = true, applications = 0, mutations = 0, removals = 0, executions = 0, admissions = 0;
      let guard: (() => void) | undefined;
      const owner = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
      const originals = new Map<number, TestMessage>(), choosers: string[] = [], requests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(String(init?.body))); await reply.promise;
        if (fault === "reply-response") current = false;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 980 + requests.length } }));
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }, { text: "name-tail" }],
        sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const mutate = async (target: Queue.TelegramQueueTarget, options?: { assertAuthority?: () => void }) => {
        mutations++; guard = options?.assertAuthority;
        assert.deepEqual(target, { chatId: 7, threadId: 42, replyToMessageId: fault === "all-source" ? 0 : 100 });
        await operations.run({ operationId: `name-owner-${operation}`, operationKind: "workspace.name", scopes: [{ kind: "profile" }] }, async () => {
          guard?.(); await owner.promise; guard?.();
          if (fault === "throw") throw new Error("Owner result lost");
        });
        return { ok: fault !== "failed", threadName: operation === "reset" ? "A" : "Azure", message: "Owner refused" };
      };
      const harness = createRouteHarness({ instanceId: "old", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        configStore: { get: () => ({}), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => {} },
        getAdmissionJournalBinding: () => key, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => "epoch",
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => true,
        getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
          getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) {
          applications++; local.set(identity);
          if (fault === "source") originals.get(100)!.text = "/name changed";
        }, renameCurrentThread: fault === "missing-port" ? undefined : (target, name, options) => {
          assert.equal(name, "Azure"); return mutate(target, options);
        }, resetCurrentThreadName: fault === "missing-port" ? undefined : mutate,
        sendTextReply: rendered.sendTextReply,
        async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (method === "editForumTopic") return true as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      const queued = { ...old, target: { chatId: 7, threadId: 11 }, queueOrder: 91 };
      harness.telegramQueueStore.setQueuedItems([queued]); harness.activeTurnRuntime.set(old);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      harness.bridgeRuntime.abort.setHandler(() => assert.fail("Name cannot abort active work"));
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: injectCompletedRemovalFault(journal, fault, () => { removals++; }), getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx && current,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:name`, sessionGeneration: 1 }),
        async defaultHandle(update, value, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `name-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: fault === "bare" ? "/name" : `/name ${operation === "reset" ? "A" : "Azure"}` } }]);
        worker.signal(); await worker.waitForDrain();
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        if (fault === "journal-source") {
          const { exists: _exists, serializedBytes: _serializedBytes, ...snapshot } = journal.read();
          withTelegramFileTransaction(`${options.path}.transaction`, () => {
            (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = "/name changed";
            writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
          });
        }
        await click(`reroutenew:${rerouteId}:10`); await flush();
        const prepared = !["journal-source", "missing-port", "bare", "follower"].includes(fault), issued = prepared && fault !== "source";
        assert.equal(applications, prepared ? 1 : 0); assert.equal(mutations, issued ? 1 : 0);
        assert.equal(removals, 0, "Held owner result cannot complete source"); assert.equal(requests.length, 0);
        if (issued) {
          assert.equal(typeof guard, "function");
          assert.doesNotThrow(guard!, `Exact source must outlive ended chooser invocation while owner result is held: ${JSON.stringify(harness.events)}`);
          if (fault === "owner-source") originals.get(100)!.text = "/name changed";
          if (fault === "owner-native-source") {
            const { exists: _exists, serializedBytes: _serializedBytes, ...snapshot } = journal.read();
            withTelegramFileTransaction(`${options.path}.transaction`, () => {
              (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = "/name changed";
              writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
            });
          }
          if (fault === "owner-canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "owner-worker") await worker.stop();
          if (fault === "owner-recipient") current = false;
        }
        owner.resolve(); await flush();
        const reported = issued && !["owner-source", "owner-native-source", "owner-canonical", "owner-worker", "owner-recipient", "throw"].includes(fault);
        const ack = reported && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
        assert.equal(removals, reported ? 1 : 0); assert.equal(requests.length, reported ? 1 : 0);
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !reported || fault === "lost-before");
        assert.equal(ledger.read().leases.length, 0, "Result delivery must not retain chooser or owner admission");
        if (current && fault !== "owner-worker") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")));
        if (fault === "reply-recipient") current = false;
        if (reported) originals.get(100)!.text = "source changed after completion";
        reply.resolve(); await flush();
        const delivered = reported && !["reply-recipient", "reply-response"].includes(fault);
        assert.equal(requests.length, delivered ? 2 : reported ? 1 : 0); assert.equal(ownership.length, delivered ? 2 : 0);
        assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !("assertAuthority" in row)));
        if (fault === "all-source") assert.ok(requests.every(row => !row.reply_parameters));
        assert.equal(mutations, issued ? 1 : 0); assert.equal(removals, reported ? 1 : 0); assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [queued]); assert.deepEqual(harness.activeTurnRuntime.get(), old);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        owner.resolve(); reply.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}
}

for (const command of ["start", "help"] as const) {
for (const fault of ["normal", "busy", "all-source", "source", "journal-source", "operator-before", "session-before", "apply-after", "lost-before", "lost-after", "wrong-ack",
  "session", "context", "operator", "epoch", "journal", "store", "canonical", "local", "unreadable", "menu-response", "sync-response",
  "menu-failed", "sync-failed", "follower", "inactive"] as const) {
  test(`Admitted live ${command} chooser separates authenticated completion, source ACK and independent menu/sync (${fault})`, async () => {
    await withLiveChooserProfileFixture(async f => {
      const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "start-originals.json"), profileName: "default",
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-start" }) };
      const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:start` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const local = Threads.createTelegramLeaderThreadStateRuntime(); local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
      let sessionId = "session", current = true, userId = 7, epoch = "epoch", currentKey = key, storeCurrent = true, unreadable = false;
      let applications = 0, removals = 0, executions = 0, admissions = 0, stored = 0, dropApply = true;
      const preparation = Promise.withResolvers<void>(), menuReply = Promise.withResolvers<void>(), syncReply = Promise.withResolvers<void>();
      const choosers: string[] = [], menuRequests: Record<string, unknown>[] = [], syncRequests: Record<string, unknown>[] = [], ownership: number[] = [];
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
      globalThis.fetch = async (input, init) => {
        const sync = String(input).endsWith("/setMyCommands");
        assert.ok(sync || String(input).endsWith("/sendMessage"), "No forum bootstrap in actual routing");
        const requests = sync ? syncRequests : menuRequests;
        requests.push(JSON.parse(String(init?.body)));
        await (sync ? syncReply.promise : menuReply.promise);
        if (fault === (sync ? "sync-response" : "menu-response")) current = false;
        if (fault === (sync ? "sync-failed" : "menu-failed"))
          return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Fixture rejected" }), { status: 400 });
        return new Response(JSON.stringify({ ok: true, result: sync ? true : { message_id: 980 + requests.length } }));
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const api = createTelegramBusAwareApiRuntime({ directRuntime: direct, ownsDirect: () => true,
        callFollowerApi: async () => assert.fail("No guarded follower IPC") });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }, { text: "start-tail" }],
        sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const model: TestModel = { provider: "test", id: "model" };
      const state: Menu.TelegramModelMenuState<TestModel> = { chatId: 7, threadId: 42, messageId: 0,
        mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [{ model }] };
      const menus = Menu.createTelegramMenuActionRuntime({
        async getModelMenuState(chat, value, thread) {
          assert.deepEqual([chat, value, thread], [7, ctx, 42]); await preparation.promise; return state;
        },
        storeModelMenuState(value) { assert.equal(value, state); stored++; },
        sendInteractiveMessage: rendered.sendInteractiveMessage, editInteractiveMessage: rendered.editInteractiveMessage,
        getActiveModel: () => model, getThinkingLevel: () => "medium" as const, buildStatusHtml: () => "start-main",
        isIdle: () => fault !== "busy", canOfferInFlightModelSwitch: () => false, sendTextReply: rendered.sendTextReply,
      });
      const originals = new Map<number, TestMessage>();
      const harness = createRouteHarness({ instanceId: "old", menuActions: menus, setMyCommands: api.setMyCommands,
        liveRebindCommandCompletionTimeoutMs: 100,
        threadStore: { ...f.threads, withWorkspaceRestoreSnapshot(...args) {
          if (unreadable) throw new Error("Current Workspace unavailable"); return f.threads.withWorkspaceRestoreSnapshot(...args);
        } }, getWorkspaceRestoreStore: () => storeCurrent ? f.store : undefined,
        configStore: { get: () => ({}), getAllowedUserId: () => userId,
          persistAllowedUserId: async () => assert.fail("Selected start never acquires cold pairing"), persist: async () => {} },
        getAdmissionJournalBinding: () => currentKey, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => epoch,
        isContextActive: value => value === ctx && current, runWorkspaceOperation: operations.run,
        hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
        getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
          getSessionId: () => sessionId, getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
        }, setCurrentLeaderIdentity(identity) {
          assert.ok(ledger.read().leases.length > 0); applications++; local.set(identity);
          if (fault === "source") originals.get(100)!.text = command === "start" ? "/help" : "/start";
          if (fault === "operator-before") userId = 8;
          if (fault === "session-before") sessionId = "replacement";
          if (fault === "apply-after" && dropApply) { dropApply = false; throw new Error("Application reply lost"); }
        }, isIdle: () => fault !== "busy",
        async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method) {
          if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
          assert.fail(`Unexpected API ${method}`);
        },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      const queued = { ...old, target: { chatId: 7, threadId: 11 }, queueOrder: 91 };
      harness.telegramQueueStore.setQueuedItems([queued]); harness.activeTurnRuntime.set(old);
      harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      harness.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
      harness.bridgeRuntime.abort.setHandler(() => assert.fail("Start never aborts active work"));
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: injectCompletedRemovalFault(journal, fault, () => { removals++; }), getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:start`, sessionGeneration: 1 }),
        async defaultHandle(update, value, execution) {
          if (update.message) { originals.set(update.update_id, update.message); executions++; }
          await harness.routeRuntime.handleUpdate(update, value, execution);
        }, onQueueReceiptCommitted() { admissions++; },
      });
      let callbackId = 200;
      const click = async (data: string) => {
        journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `start-${callbackId}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
      };
      const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
      try {
        worker.start(ctx); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: `/${command} retained args` } }]);
        worker.signal(); await worker.waitForDrain();
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        if (fault === "journal-source") {
          const { exists: _exists, serializedBytes: _serializedBytes, ...snapshot } = journal.read();
          withTelegramFileTransaction(`${options.path}.transaction`, () => {
            (snapshot.entries.find(row => row.updateId === 100)!.update.message as TestMessage).text = command === "start" ? "/help" : "/start";
            writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
          });
        }
        await click(`reroutenew:${rerouteId}:10`); await flush();
        if (fault === "apply-after") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
        const issued = !["source", "journal-source", "operator-before", "session-before", "follower", "inactive"].includes(fault);
        const ack = issued && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
        assert.equal(applications, ["journal-source", "follower", "inactive"].includes(fault) ? 0 : 1);
        assert.equal(executions, 1); assert.equal(admissions, 0); assert.equal(removals, issued ? 1 : 0);
        assert.equal(ledger.read().leases.length, 0, "Held menu and sync cannot postpone source disposal or retain chooser admission");
        assert.equal(menuRequests.length, 0); assert.equal(syncRequests.length, issued ? 1 : 0);
        assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
        assert.equal(journal.read().entries.some(row => row.updateId === 100), !issued || fault === "lost-before");
        assert.equal(journal.read().sourceCompletions, undefined, "No legacy Restore ACKs");
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack,
          `The original Restore click must observe the source ACK without requiring another tap: ${JSON.stringify(harness.events)}`);
        await click(`reroutenew:${rerouteId}:10`); await flush();
        assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
        assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")));
        if (fault === "session") sessionId = "replacement";
        if (fault === "context") current = false;
        if (fault === "operator") userId = 8;
        if (fault === "epoch") epoch = "replacement";
        if (fault === "journal") currentKey = f.otherJournalKey!;
        if (fault === "store") storeCurrent = false;
        if (fault === "unreadable") unreadable = true;
        if (fault === "canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
        if (fault === "local") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
        originals.get(100)!.chat.id = 99; originals.get(100)!.message_thread_id = 99; originals.get(100)!.from!.id = 99;
        const delivers = issued && ["normal", "busy", "all-source", "apply-after", "lost-before", "lost-after", "wrong-ack",
          "menu-response", "sync-response", "menu-failed", "sync-failed"].includes(fault);
        // A failed sync is independent of menu delivery; shared recipient loss revokes both.
        if (fault === "sync-failed" || fault === "sync-response") { syncReply.resolve(); await flush(); }
        preparation.resolve(); await flush();
        const menuIssued = delivers && fault !== "sync-response";
        assert.equal(menuRequests.length, menuIssued ? 1 : 0, JSON.stringify(harness.events)); assert.equal(stored, 0);
        menuReply.resolve(); await flush(); syncReply.resolve(); await flush();
        const delivered = menuIssued && !["menu-response", "menu-failed"].includes(fault);
        assert.equal(menuRequests.length, delivered ? 2 : menuIssued ? 1 : 0);
        assert.equal(stored, delivered ? 1 : 0); assert.equal(ownership.length, delivered ? 2 : 0);
        assert.ok(menuRequests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !("assertAuthority" in row)));
        if (fault === "all-source") assert.ok(menuRequests.every(row => !row.reply_parameters));
        assert.deepEqual(syncRequests, issued ? [{ commands: Commands.TELEGRAM_BOT_COMMANDS }] : []);
        if (fault === "menu-failed") assert.ok(harness.events.some(value => value.includes("Fixture rejected")));
        if (fault === "sync-failed") assert.ok(harness.events.some(value => value.includes("Fixture rejected")));
        assert.equal(removals, issued ? 1 : 0); assert.equal(executions, 1); assert.equal(admissions, 0);
        assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), [queued]); assert.deepEqual(harness.activeTurnRuntime.get(), old);
        assert.deepEqual([queued.target, old.target], [{ chatId: 7, threadId: 11 }, f.request.binding.target]);
        assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        assert.equal(harness.bridgeRuntime.lifecycle.getActiveToolExecutions(), 1);
        assert.deepEqual(f.threads.listPendingCleanups(), []); f.assertOtherProfile();
      } finally {
        preparation.resolve(); menuReply.resolve(); syncReply.resolve(); await flush(); await worker.stop(); globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    }, fault === "follower" ? "follower" : "leader", true);
  });
}
}

for (const command of ["status", "model", "thinking", "queue", "settings"] as const) {
  for (const fault of command === "status"
    ? ["normal", "busy", "all-source", "session", "context", "operator", "epoch", "journal", "store", "canonical", "local", "unreadable", "response", "lost-before", "lost-after", "wrong-ack", "apply-after", "source", "follower", "inactive"]
    : ["normal", "session", "response"]) {
    test(`Admitted live menu chooser ${command} separates source disposal from detached recipient delivery (${fault})`, async () => {
      await withLiveChooserProfileFixture(async f => {
        const ctx = { cwd: "/repo" }, options = { path: join(dirname(f.path), "menu-originals.json"), profileName: "default",
          botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-menu" }) };
        const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
        const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
          owner: { processId: process.pid, processBirthId: `${process.pid}:menu` }, getProcessLiveness: () => "alive" });
        const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
        const local = Threads.createTelegramLeaderThreadStateRuntime();
        local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
        let sessionId = "session", contextCurrent = true, userId = 7, epoch = "epoch", currentKey = key, storeCurrent = true;
        let unreadable = false, applications = 0, removals = 0, executions = 0, stored = 0, admissions = 0, dropApply = true;
        const preparation = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>();
        const choosers: string[] = [], requests: Record<string, unknown>[] = [], ownership: number[] = [];
        const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
        delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
        resetTransportReplyDedup();
        globalThis.fetch = async (_input, init) => {
          requests.push(JSON.parse(String(init?.body)));
          await delivery.promise;
          if (fault === "response") contextCurrent = false;
          return new Response(JSON.stringify({ ok: true, result: { message_id: 700 + requests.length } }));
        };
        const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
        const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
          renderTelegramMessage: () => [{ text: "menu-first" }, { text: "menu-tail" }],
          sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
          recordOwnership: ({ messageId }) => { ownership.push(messageId); },
        });
        const model: TestModel = { provider: "test", id: "model" };
        const state: Menu.TelegramModelMenuState<TestModel> = { chatId: 7, threadId: 42, messageId: 0,
          mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [{ model }] };
        const common = {
          async getModelMenuState(chatId: number, current: TestContext, threadId?: number) {
            assert.deepEqual([chatId, current, threadId], [7, ctx, 42]);
            await preparation.promise;
            return state;
          },
          storeModelMenuState(value: typeof state) {
            assert.equal(value, state); stored++;
            assert.equal(Object.values(value).some(value => typeof value === "function"), false);
          },
          sendInteractiveMessage: rendered.sendInteractiveMessage, editInteractiveMessage: rendered.editInteractiveMessage,
        };
        const menus = Menu.createTelegramMenuActionRuntime({ ...common, getActiveModel: () => model,
          getThinkingLevel: () => "medium" as const, buildStatusHtml: () => "status", isIdle: () => true,
          canOfferInFlightModelSwitch: () => false, sendTextReply: rendered.sendTextReply });
        const noMutation = async () => assert.fail("Menu issuance must not mutate config or queue");
        const queue = createTelegramQueueMenuRuntime({ ...common,
          telegramQueueStore: { getQueuedItems: () => [], setQueuedItems: noMutation, hasQueuedItems: () => false },
          queueMutationRuntime: { append: noMutation, reorder: noMutation, clear: () => assert.fail("No clear"),
            removeByMessageIds: () => assert.fail("No removal"), applyReactionByMessageId: () => assert.fail("No reaction mutation") }, getStoredModelMenuState: () => undefined,
          answerCallbackQuery: noMutation, updateStatusMessage: noMutation, updateStatus: noMutation,
        });
        const settings = createTelegramSettingsMenuRuntime({ ...common, reloadConfig: async () => {},
          getStoredModelMenuState: () => undefined, answerCallbackQuery: noMutation,
          areDraftPreviewsEnabled: () => false, getAssistantRenderingMode: () => "rich" as const,
          getActivityVerbosity: () => "quiet" as const, getTimeInjectionMode: () => "hidden" as const,
          getVoiceReplyMode: () => "manual" as const, isVoiceReplyModeConfigured: () => false,
          isAutomaticThreadCleanupEnabled: () => false, setDraftPreviewsEnabled: noMutation,
          setAssistantRenderingMode: noMutation, setActivityVerbosity: noMutation, setVoiceReplyMode: noMutation,
          setTimeInjectionMode: noMutation, setAutomaticThreadCleanupEnabled: noMutation,
        });
        const harness = createRouteHarness({ instanceId: "old", menuActions: menus, openQueueMenu: queue.openQueueMenu,
          openSettingsMenu: settings.openSettingsMenu, threadStore: { ...f.threads, withWorkspaceRestoreSnapshot(...args) {
            if (unreadable) throw new Error("Current Workspace unavailable");
            return f.threads.withWorkspaceRestoreSnapshot(...args);
          } }, getWorkspaceRestoreStore: () => storeCurrent ? f.store : undefined,
          configStore: { get: () => ({}), getAllowedUserId: () => userId, persistAllowedUserId: async () => true, persist: async () => {} },
          getAdmissionJournalBinding: () => currentKey, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => epoch,
          isContextActive: value => value === ctx && contextCurrent, runWorkspaceOperation: operations.run,
          hasWorkspaceRestoreAuthority: () => false, hasWorkspaceLiveRebindAuthority: () => fault !== "inactive",
          getLiveThreadTargets: () => [f.request.binding.target], workspaceRestoreRecipient: {
            getSessionId: () => sessionId, getCwd: () => "/repo", getLeaderIdentity: local.getIdentity,
            followerRegistry: Bus.createTelegramBusFollowerRegistry(),
          },
          setCurrentLeaderIdentity(identity) {
            assert.ok(ledger.read().leases.length > 0); applications++; local.set(identity);
            if (fault === "source") withTelegramFileTransaction(`${options.path}.transaction`, () => {
              const snapshot = JSON.parse(readFileSync(options.path, "utf8")); snapshot.entries.find((row: { updateId: number }) => row.updateId === 100).update.message.text = "/model";
              writeFileSync(options.path, JSON.stringify(snapshot), { mode: 0o600 });
            });
            if (fault === "apply-after" && dropApply) { dropApply = false; throw new Error("Application reply lost"); }
          },
          async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
          async callApi(method) {
            if (fault === "all-source" && method === "createForumTopic") return { message_thread_id: 42 } as never;
            assert.fail(`Unexpected API ${method}`);
          },
        });
        const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
          queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
          content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
        if (fault === "busy") {
          harness.telegramQueueStore.setQueuedItems([old]); harness.activeTurnRuntime.set(old);
          harness.bridgeRuntime.lifecycle.setDispatchPending(true); harness.bridgeRuntime.lifecycle.setCompactionInProgress(true);
          harness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
        }
        const originals = new Map<number, TestMessage>();
        const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
          journal: { ...journal, removeCompletedExact(...args) {
            if (args[0].includes(100)) {
              removals++;
              if (fault === "lost-before") throw new Error("Removal unavailable");
              const result = journal.removeCompletedExact(...args);
              if (fault === "lost-after") throw new Error("Removal ACK lost");
              return fault === "wrong-ack" ? { ...result, removedUpdateIds: [] } : result;
            }
            return journal.removeCompletedExact(...args);
          } }, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: value => value === ctx,
          getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:menu`, sessionGeneration: 1 }),
          async defaultHandle(update, current, execution) {
            if (update.message) { originals.set(update.update_id, update.message); executions++; }
            await harness.routeRuntime.handleUpdate(update, current, execution);
          }, onQueueReceiptCommitted() { admissions++; },
        });
        let callbackId = 200;
        const click = async (data: string) => {
          journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `menu-${callbackId}`, from: { id: 7, is_bot: false }, data,
            message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
          worker.signal(); await worker.waitForDrain();
        };
        const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
        try {
          worker.start(ctx); await worker.waitForDrain();
          journal.appendBatch([{ update_id: 100, message: { message_id: 100, ...(fault === "all-source" ? {} : { message_thread_id: 42 }),
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: `/${command}` } }]);
          worker.signal(); await worker.waitForDrain();
          const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
          await click(`reroutenew:${rerouteId}:10`); await flush();
          if (fault === "apply-after") { await click(`reroutenew:${rerouteId}:10`); await flush(); }
          const issued = !["source", "follower", "inactive"].includes(fault);
          const ack = issued && !["lost-before", "lost-after", "wrong-ack"].includes(fault);
          assert.equal(executions, 1); assert.equal(admissions, 0); assert.equal(removals, issued ? 1 : 0);
          assert.equal(applications, ["follower", "inactive"].includes(fault) ? 0 : 1);
          assert.equal(ledger.read().leases.length, 0, "Held menu preparation outlives the chooser invocation admission");
          assert.equal(requests.length, 0);
          assert.equal(!!Updates.inspectTelegramDeferredSourceCompletion(originals.get(100)), ack);
          assert.equal(journal.read().entries.some(row => row.updateId === 100), !issued || fault === "lost-before");
          assert.equal(journal.read().sourceCompletions, undefined);
          if (issued) {
            await click(`reroutenew:${rerouteId}:10`); await flush();
            assert.equal(harness.events.some(value => value.includes("Command source disposal confirmed")), ack);
            assert.ok(!harness.events.some(value => value.includes("Input queued in the rebound")), "Menu disposal never claims queue admission");
          }
          if (fault === "session") sessionId = "replacement";
          if (fault === "context") contextCurrent = false;
          if (fault === "operator") userId = 8;
          if (fault === "epoch") epoch = "replacement";
          if (fault === "journal") currentKey = f.otherJournalKey!;
          if (fault === "store") storeCurrent = false;
          if (fault === "unreadable") unreadable = true;
          if (fault === "canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
          if (fault === "local") local.set({ target: f.request.binding.target, slot: "A", threadName: "Atlas" });
          // Completed source mutation cannot redirect or revoke independently captured recipient delivery.
          originals.get(100)!.message_thread_id = 99; originals.get(100)!.chat.id = 99;
          preparation.resolve(); await flush();
          const delivers = issued && ["normal", "busy", "all-source", "apply-after", "lost-before", "lost-after", "wrong-ack", "response"].includes(fault);
          assert.equal(requests.length, delivers ? 1 : 0, JSON.stringify(harness.events));
          assert.equal(stored, 0, "Held delivery cannot publish callback state");
          delivery.resolve(); await flush();
          const confirmedDelivery = delivers && fault !== "response";
          assert.equal(requests.length, confirmedDelivery ? 2 : delivers ? 1 : 0);
          assert.equal(stored, confirmedDelivery ? 1 : 0); assert.equal(ownership.length, confirmedDelivery ? 2 : 0);
          assert.ok(requests.every(row => row.chat_id === 7 && row.message_thread_id === 42 && !("assertAuthority" in row)));
          if (fault === "all-source") assert.ok(requests.every(row => !row.reply_parameters), "An All source cannot borrow an anchor in the created Thread");
          assert.equal(removals, issued ? 1 : 0); assert.equal(executions, 1); assert.equal(admissions, 0);
          assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), fault === "busy" ? [old] : []);
          if (fault === "busy") {
            assert.deepEqual(harness.activeTurnRuntime.get(), old);
            assert.equal(harness.bridgeRuntime.lifecycle.hasDispatchPending(), true);
            assert.equal(harness.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
            assert.equal(harness.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true);
          }
          assert.deepEqual(f.threads.listPendingCleanups(), []);
          f.assertOtherProfile();
        } finally {
          preparation.resolve(); delivery.resolve(); await flush(); await worker.stop();
          globalThis.fetch = originalFetch;
          if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
          else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
        }
      }, fault === "follower" ? "follower" : "leader", true);
    });
  }
}

for (const fault of ["normal", "busy", "save-lost", "apply-lost", "release-lost", "donor-before", "donor-after", "donor-ack",
  "missing-key", "profile-alias", "missing-cap", "legacy-restore-only", "registration", "journal-replaced", "payload-projection", "wrong-ack", "canonical-after-apply",
  "isolation-binding", "isolation-binding-late", "isolation-claim", "isolation-neighbor", "profile-neighbor", "profile-registration",
  "group", "group-busy", "group-release-lost", "group-donor-before", "group-donor-after",
  "cleanup-clear", "cleanup-old-work", "cleanup-tools", "cleanup-publication", "cleanup-unknown", "cleanup-after-work", "cleanup-after-claim",
  "cleanup-registration", "cleanup-profile", "cleanup-journal", "cleanup-canonical", "cleanup-session", "cleanup-context", "cleanup-epoch",
  "cleanup-capability", "cleanup-port", "cleanup-wrong-ack", "cleanup-lost-ack", "cleanup-missing-carrier", "cleanup-source-stopped",
  "cleanup-chooser-expired", "cleanup-target-mutated", "cleanup-before-claim", "cleanup-after-second-work", "cleanup-after-second-claim",
  "cleanup-unknown-flag", "cleanup-missing-peer", "cleanup-missing-journal", "cleanup-profile-alias", "cleanup-command-render", "cleanup-command-api", "cleanup-command-unknown",
  "cleanup-issue-clear", "cleanup-issue-busy", "cleanup-issue-lost", "prelaunch-peer-clear", "prelaunch-peer-busy", "prelaunch-peer-lost", "prelaunch-peer-release-lost", "prelaunch-peer-observe-lost", "prelaunch-peer-teardown-running", "prelaunch-peer-registration", "prelaunch-peer-group", "prelaunch-peer-legacy", "guard-model", "guard-pending", "guard-compaction", "guard-dispatch",
  "display-current", "display-response-lost", "display-context", "display-generation", "display-mode", "display-binding", "display-persist-lost", "display-publication", "all-peer-text", "all-peer-voice", "all-peer-album", "all-peer-donor-before", "all-peer-donor-after", "all-peer-donor-ack", "all-peer-group-donor-ack", "all-peer-donor-context"] as const) {
  test(`Admitted live chooser composes authenticated follower journal save/apply/release and exact donor disposal (${fault})`,
    fault === "prelaunch-peer-teardown-running" ? { timeout: 5000 } : {}, async t => {
    await withLiveChooserProfileFixture(async f => {
      const allPeer = fault.startsWith("all-peer-");
      const teardownProbe = fault === "prelaunch-peer-teardown-running";
      const cleanupArmed = Promise.withResolvers<void>(), cleanupEntered = Promise.withResolvers<void>(), cleanupRelease = Promise.withResolvers<void>();
      void cleanupEntered.promise.catch(() => undefined);
      let activeCleanup = 0, teardownProbeArmed = false, semanticFailed = false, semanticFailure: unknown;
      const displayCase = fault.startsWith("display-");
      const recipientCwd = displayCase ? homedir() : "/repo";
      const ctx = { cwd: "/leader" }, recipientCtx = { cwd: recipientCwd }, root = dirname(f.path);
      if (displayCase) {
        f.threads.upsertWorkspaceBinding({ ...f.request.binding, ...Threads.createTelegramWorkspaceBindingIdentity(recipientCwd, 0, "session")!,
          manualThreadName: undefined, displayTitle: "Old tab" });
        await f.threads.persist();
        f.request.binding = f.threads.getWorkspaceBindingByTarget(f.request.binding.target, "session")!;
      }
      let displayMode: "directory-title" | "names" = "directory-title", publicationLost = false;
      const projectedTitle = () => ThreadDisplay.resolveTelegramInitialWorkspaceDisplayName({
        bindings: f.threads.listWorkspaceBindings(), binding: f.request.binding, mode: displayMode });
      const requestedTitle = projectedTitle();
      const titleStore = { ...f.threads, async persist(isCurrent?: () => boolean) {
        if (fault === "display-publication" && f.threads.getWorkspaceBindingByTarget(f.request.target, "session")?.displayTitle === requestedTitle) callerCurrent = false;
        await f.threads.persist(isCurrent);
        if (fault === "display-persist-lost" && !publicationLost && f.threads.getWorkspaceBindingByTarget(f.request.target, "session")?.displayTitle === requestedTitle) {
          publicationLost = true; throw new Error("Acknowledged title publication reply lost");
        }
      } };
      const cleanupCase = fault.startsWith("cleanup-"), commandCase = fault.startsWith("cleanup-command-"), prelaunch = fault.startsWith("prelaunch-peer-") || allPeer;
      const publication = Activity.createTelegramActivityPublicationRuntime(), commandEntered = Promise.withResolvers<void>(), commandRender = Promise.withResolvers<void>(),
        commandApiEntered = Promise.withResolvers<void>(), commandApi = Promise.withResolvers<void>(), commandDone = Promise.withResolvers<void>();
      const commandBodies: Record<string, unknown>[] = [];
      const grouped = fault.startsWith("group") || fault === "prelaunch-peer-group" || fault === "all-peer-album" || fault === "all-peer-group-donor-ack", selectedIds = grouped ? [100, 101] : [100];
      const busy = fault === "busy" || fault === "group-busy";
      // Guard cases compose the recipient's real queue dispatcher with each ordinary dispatch guard held.
      const guard = fault.startsWith("guard-") ? fault.slice("guard-".length) : undefined;
      let guardHeld = !!guard, guardSettlement: ReturnType<typeof Updates.createTelegramQueueAdmissionSettlementMuxRuntime<TestContext>> | undefined;
      const donorBefore = fault === "donor-before" || fault === "group-donor-before" || fault === "all-peer-donor-before";
      const donorAfter = fault === "donor-after" || fault === "group-donor-after" || fault === "all-peer-donor-after";
      const protocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "admitted-follower", capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE,
        Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE,
        ...(fault === "legacy-restore-only" ? ["workspace-restore-v1"] : []),
        ...(prelaunch ? [Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND, Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION] : []),
        ...(displayCase ? [Bus.TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE, Bus.TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT] : [])] });
      const liveUnavailable = fault === "missing-cap" || fault === "legacy-restore-only";
      const remoteProtocol = liveUnavailable ? Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "admitted-follower",
        capabilities: fault === "legacy-restore-only" ? ["workspace-restore-v1"] : [] }) :
        fault === "prelaunch-peer-legacy" ? Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "reader-only", capabilities: protocol.capabilities.filter(cap => cap !== Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION) }) : protocol;
      const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "admitted-live-follower" });
      const sourceOptions = { path: join(root, "chooser-source.json"), profileName: "default", botIdentity };
      const source = Journal.createTelegramUpdateJournalStore(sourceOptions), sourceKey = Journal.createTelegramUpdateJournalBindingKey(sourceOptions);
      const profileKey = f.request.owner.profileKey;
      const journalBindings = Journal.createTelegramUpdateJournalBindingRuntime({
        base: { getBotToken: () => "admitted-live-follower", getBotId: () => undefined, getProfileName: () => "default" },
        getLeaderJournalPath: () => sourceOptions.path, getActiveFollowerBindingKey: () => profileKey,
        getActiveFollowerSessionId: () => "session", isFollowerRegistered: () => true,
        getFollowerJournalPath: (key, profile, session) => Paths.resolveTelegramSessionJournalPath(session!, key, root, profile),
      });
      const recipientBinding = journalBindings.resolveFollower()!, recipientJournal = recipientBinding.journal, recipientKey = recipientBinding.recoveryKey;
      const recipientPath = Paths.resolveTelegramSessionJournalPath("session", profileKey, root, "default");
      assert.notEqual(recipientKey, profileKey, "Session journal identity is never the stable forwarding/profile key");
      const registry = Bus.createTelegramBusFollowerRegistry(), registration = createTelegramBusFollowerRegistrationState();
      const socketPath = Bus.getTelegramBusFollowerSocketPath("old", root);
      registration.setRegistered(true, f.request.binding.target, { slot: "A", threadName: "Atlas", generation: "registration", leaderProtocol: protocol, sessionId: "session" });
      registry.register({ instanceId: "old", profileKey, cwd: recipientCwd, sessionId: "session", sessionGeneration: 1,
        ...(displayCase ? { threadName: "Atlas" } : {}),
        pid: process.pid, processBirthId: `${process.pid}:follower`, slot: "A", registrationGeneration: "registration",
        target: { ...f.request.binding.target, slot: "A", threadName: "Atlas" } as Bus.TelegramBusFollowerView["target"],
        protocol: remoteProtocol, busSocketPath: socketPath, connectedAtMs: 1 });
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "profile-a:bot-a",
        owner: { processId: process.pid, processBirthId: `${process.pid}:follower-chooser` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const runWorkspaceOperation: typeof operations.run = teardownProbe ? async (metadata, operation) => {
        if (metadata.operationKind !== "workspace.live-rebind-cleanup") return operations.run(metadata, operation);
        activeCleanup++;
        try {
          // Do not monopolize the real profile gate while the original repeated chooser callbacks still drain.
          await cleanupArmed.promise;
          return await operations.run(metadata, async () => {
            cleanupEntered.resolve();
            const leases = ledger.read().leases;
            assert.equal(leases.length, 1); assert.equal(leases[0]!.operationKind, metadata.operationKind);
            assert.deepEqual(leases[0]!.scope, { kind: "profile" }, "The original scheduled cleanup owns real profile admission");
            await cleanupRelease.promise;
            return operation();
          });
        } finally { activeCleanup--; }
      } : operations.run;
      const oldMenuState: Menu.TelegramModelMenuState = { chatId: 7, threadId: 10, messageId: 0, mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [] };
      const commandRendered = createTelegramRenderedMessageDeliveryRuntime({ async sendMessage(body) {
        const end = apiActivity.begin("sendMessage", body); commandBodies.push(body as unknown as Record<string, unknown>); commandApiEntered.resolve();
        try { await commandApi.promise; if (fault === "cleanup-command-unknown") throw new Error("Issued peer old-target command is unconfirmed"); return { message_id: 750 }; } finally { end(); }
      }, async sendRichMessage() { assert.fail("No rich fallback"); }, async editMessage() { assert.fail("No edit"); } });
      const oldMenus = Menu.createTelegramMenuActionRuntime({ async getModelMenuState() { commandEntered.resolve(); await commandRender.promise; return oldMenuState; },
        storeModelMenuState() { commandDone.resolve(); }, buildStatusHtml: () => "<b>Peer old command</b>", getActiveModel: () => undefined, getThinkingLevel: () => "medium",
        isIdle: () => true, canOfferInFlightModelSwitch: () => false, sendTextReply: commandRendered.sendTextReply,
        sendInteractiveMessage: commandRendered.sendInteractiveMessage, editInteractiveMessage: commandRendered.editInteractiveMessage });
      const recipientRoute = createRouteHarness({ instanceId: "old", getAdmissionJournalBinding: () => recipientKey, beginCommandEffectWork: commandCase ? publication.beginWork : undefined,
        ...(allPeer ? { downloadFile: async (_id, fileName) => {
          const path = join(root, fileName);
          await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XcAAAAASUVORK5CYII=", "base64"));
          return path;
        }, processInbound: async (files, rawText) => {
          assert.equal(new Set(files.map(file => file.path)).size, files.length, "Coalesced media retains unique file identities");
          return { rawText, promptFiles: [], handledFiles: [], handlerOutputs: fault === "all-peer-voice" ? ["Transcribed test voice"] : [] };
        } } : {}),
        async sendStatusMessage(...args) { if (commandCase) await oldMenus.sendStatusMessage(...args); },
        recordRuntimeEvent(_category, _error, detail) { if (commandCase && detail?.phase === "menu-render") commandDone.resolve(); },
        ...(guard ? { isIdle: () => !(guard === "model" && guardHeld), hasPendingMessages: () => guard === "pending" && guardHeld,
          queueAdmission: { getSettlement: () => recipientWorker && (guardSettlement ??= Updates.createTelegramQueueAdmissionSettlementMuxRuntime(
            [Updates.createTelegramQueueAdmissionSettlementRuntime(recipientWorker)])), hasPendingQueueMutationForItem: () => false } } : {}) });
      let mediaError: string | undefined;
      if (allPeer) {
        const queue = recipientRoute.routingDeps.mediaGroupRuntime.queueMessage;
        recipientRoute.routingDeps.mediaGroupRuntime.queueMessage = args => queue({ ...args, async dispatchMessages(...values) {
          try { await args.dispatchMessages(...values); } catch (error) { mediaError = String(error); throw error; }
        } });
      }
      if (guard === "compaction") recipientRoute.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      if (guard === "dispatch") recipientRoute.bridgeRuntime.lifecycle.setDispatchPending(true);
      let recipientWorker!: Updates.TelegramUpdateWorkerRuntime<TestContext>;
      let appends = 0, setters = 0, donorRemovals = 0, dropped = false, callbackId = 200, requestId = 0, recipientExecutions = 0;
      const admission = Updates.createTelegramUpdateAdmissionLifecycleRuntime<TestContext>({
        resolveBinding: () => ({ ...recipientBinding, journal: { ...recipientJournal,
          appendBatch(batch) { appends++; return recipientJournal.appendBatch(batch); } } }),
        createWorker(journal) { return recipientWorker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
          journal, getJournalBindingKey: () => recipientKey, hasAuthority: () => true, isContextCurrent: value => value === recipientCtx,
          getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:follower`, sessionGeneration: 1 }),
          async defaultHandle(update, context, execution) { if (update.update_id !== 50) recipientExecutions++; await recipientRoute.routeRuntime.handleUpdate(update, context, execution); },
        }); },
      });
      const localOwner = createTelegramBusFollowerLiveRebindTarget({ instanceId: "old", getContextAuthority: () => ({
        executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, profileBindingKey: "profile-a:bot-a",
        cwd: recipientCwd, sessionId: "session", generation: 1, leaderProtocol: protocol }),
        readLiveRebindIntent: () => f.store.listLiveRebindings()[0], topicTargetStore: f.threads, getWorkspaceAdmission: () => ledger,
        registrationState: { ...registration, setRegistered(...args) { setters++; registration.setRegistered(...args);
          if (fault === "apply-lost" && !dropped) { dropped = true; throw new Error("Local apply reply lost"); } } },
      });
      let callerCurrent = true, callerEpoch = "epoch", recipientBusy = false, observing = false, observations = 0;
      if (teardownProbe) t.signal.addEventListener("abort", () => {
        callerCurrent = false; cleanupArmed.resolve(); cleanupRelease.resolve(); cleanupEntered.reject(t.signal.reason);
      }, { once: true });
      const activity = Activity.createTelegramActivityBridgeRuntime({ generation: "peer-work" });
      const apiActivity = createTelegramApiTargetActivityRuntime();
      const delivery = Delivery.createTelegramDeliveryLifecycleHooks(() => Delivery.createTelegramDeliveryRuntime({ generation: "peer-work",
        getActiveTurnTarget: () => f.request.binding.target, getInstanceTarget: () => f.request.target, getAggregateTarget: () => f.request.target,
        isExplicitTargetAuthorized: () => true, renderView: view => [{ text: view.text, parseMode: "markdown" }], async sendChunk() { return 1; }, async editChunk() {},
        async deleteMessage() { assert.fail("Preparation cannot delete"); }, async sendChatAction() {} }));
      const getter = Bindings.createTelegramLiveTargetWorkObserver({ queue: recipientRoute.telegramQueueStore, activeTurn: recipientRoute.activeTurnRuntime,
        lifecycle: recipientRoute.bridgeRuntime.lifecycle, isIdle: () => !recipientBusy, hasPendingMessages: () => false, hasPendingControl: () => false,
        publication, activity, delivery, api: apiActivity });
      let peer = createTelegramBusFollowerLiveRebindRuntime({ getAdmission: () => admission, applyTarget: localOwner, observeWork(target, context) {
        assert.equal(observing, true); assert.equal(context, recipientCtx); assert.deepEqual(target, f.request.binding.target);
        assert.ok(ledger.read().leases.length || observations > 0, "Initial parent admission spans collection; peer post-release resampling retains no lease");
        if (fault === "cleanup-target-mutated") target.threadId = 99;
        return fault === "cleanup-unknown-flag" ? { ...getter(target, context), unknown: undefined! } : getter(target, context);
      } });
      const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId: "old", getAuthSecret: () => "secret",
        getRegistrationGeneration: () => "registration", getRecipientBindingKey: () => profileKey,
        getLiveRebindJournalBindingKey: () => recipientKey, getSessionId: () => "session", getContext: () => recipientCtx,
        getLeaderProtocol: () => protocol, getLocalProtocol: () => remoteProtocol,
        isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true, isLiveRebindSettleEnabled: () => true,
        handleLiveRebindSave(envelope, context, current) {
          const saved = peer.save(envelope, context, current);
          if (fault === "save-lost" && !dropped) { dropped = true; throw new Error("Save ACK lost"); }
          return saved;
        }, handleLiveRebindApply: peer.apply,
        async handleLiveRebindSettle(envelope, context, current) {
          const settled = await peer.settle(envelope, context, current);
          if (envelope.mode === "observe-held") {
            observations++;
            assert.equal(recipientExecutions, 0, "Observation sees applied target with the selected input still held");
            if (fault === "prelaunch-peer-registration") registry.register({ ...registry.get("old")!, registrationGeneration: "replacement" });
            if (fault === "prelaunch-peer-observe-lost" || teardownProbe) throw new Error("Held work ACK lost");
          }
          if (envelope.mode === "observe") {
            observations++;
            if (observations === 1 && fault === "cleanup-after-work" || observations === 2 && fault === "cleanup-after-second-work") recipientRoute.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
            if (observations === 1 && fault === "cleanup-after-claim" || observations === 2 && fault === "cleanup-after-second-claim")
              assert.ok(f.threads.claimWorkspaceIdentity("/repo", "contender", "old", { existingBindingOnly: true, sessionId: "session" }));
            if (fault === "cleanup-registration") registry.register({ ...registry.get("old")!, registrationGeneration: "new-registration" });
            if (fault === "cleanup-profile") registry.register({ ...registry.get("old")!, profileKey: "manual:other-profile" });
            if (fault === "cleanup-session") registry.register({ ...registry.get("old")!, sessionId: "new-session" });
            if (fault === "cleanup-capability") registry.register({ ...registry.get("old")!, protocol: Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "no-live", capabilities: [] }) });
            if (fault === "cleanup-canonical") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
            if (fault === "cleanup-context") callerCurrent = false;
            if (fault === "cleanup-epoch") callerEpoch = "new-epoch";
            if (fault === "cleanup-lost-ack") throw new Error("Work observation ACK lost");
          }
          if ((fault === "release-lost" || fault === "group-release-lost" || fault === "prelaunch-peer-release-lost") && !dropped && envelope.mode === "release") { dropped = true; await recipientWorker.waitForDrain(); throw new Error("Release ACK lost"); }
          return settled;
        }, durableAdmission: { async admit() { assert.fail("Live input cannot borrow ordinary Forward admission"); } },
      });
      const controller = Bus.createTelegramBusLiveRebindController({ getFollower: registry.get, localProtocolIdentity: protocol,
        getAuthSecret: () => "secret", createRequestId: () => `chooser-peer-${++requestId}`, timeoutMs: 1000 });
      const choosers: string[] = [], effects: string[] = [], originals = new Map<number, TestMessage>();
      let activeKey = recipientKey, assertIsolation = () => {};
      const isolationStore: Threads.TelegramWorkspaceRestore = { ...f.store, async commitLiveRebind(...args) {
        if (fault === "isolation-binding-late") assertIsolation = await retainLiveChooserIsolation(f.threads, f.path, "isolation-binding");
        return f.store.commitLiveRebind(...args);
      } };
      const harness = createRouteHarness({ instanceId: "leader", threadStore: titleStore, getWorkspaceRestoreStore: () => isolationStore,
        ...(displayCase ? { getDisplayTitle: target => f.threads.getWorkspaceBindingByTarget(target, "session")?.displayTitle ?? projectedTitle() } : {}),
        getAdmissionJournalBinding: () => sourceKey, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => callerEpoch,
        isContextActive: value => value === ctx && callerCurrent, runWorkspaceOperation,
        hasWorkspaceRestoreAuthority: () => fault === "legacy-restore-only", hasWorkspaceLiveRebindAuthority: () => true,
        getLiveThreadTargets: () => [f.request.binding.target],
        workspaceRestoreRecipient: { getSessionId: () => "leader-session", getCwd: () => "/leader", getLeaderIdentity: () => undefined,
          followerRegistry: registry,
          liveFollower: {
            getJournalBindingKey(follower) {
              if (fault === "missing-key" || observing && fault === "cleanup-missing-journal") return undefined;
              if (fault === "profile-alias" || observing && fault === "cleanup-profile-alias") return profileKey;
              const resolved = journalBindings.createRecipientResolver(follower.profileKey!, follower.sessionId)()?.recoveryKey;
              return activeKey === recipientKey ? resolved : activeKey;
            }, async run(action) {
              assert.ok(ledger.read().leases.length || observing, "Chooser/initial preparation hold admission; post-release observation grants no lease");
              if ("updates" in action) {
                assert.deepEqual(action.updates.map(update => update.update_id), selectedIds, "One authenticated save carries the complete original group");
                assert.deepEqual(action.updates, source.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.update),
                  "Peer save uses exact journal originals, not mutable projections");
              }
              const observed = await controller(action);
              if (observing && fault === "cleanup-journal") activeKey = "replaced-session-journal";
              if (observing && fault === "cleanup-port") harness.routingDeps.workspaceRestoreRecipient!.liveFollower = { getJournalBindingKey: () => recipientKey, run: controller };
              if (observing && fault === "cleanup-wrong-ack" && observed) return { ...observed, recipient: { ...observed.recipient, bindingKey: "foreign" } };
              if (fault === "registration" && observed?.status === "saved") registry.register({ ...registry.get("old")!, sessionGeneration: 2 });
              if (fault === "profile-registration" && observed?.status === "saved") registry.register({ ...registry.get("old")!, profileKey: "manual:other-profile" });
              if (fault === "journal-replaced" && observed?.status === "saved") activeKey = "replacement-journal";
              if (fault === "canonical-after-apply" && observed?.status === "applied") f.store.advanceLiveRebind(f.store.listLiveRebindings()[0]!, "not-issued", f.auth);
              return fault === "wrong-ack" && observed ? { ...observed, recipient: { ...observed.recipient, bindingKey: "foreign" } } : observed;
            },
          } },
        async sendInteractiveMessage(_chat, _text, _mode, markup) { choosers.push(JSON.stringify(markup)); return 500; },
        async callApi(method, _body, options) {
          effects.push(method);
          if (allPeer && method === "createForumTopic") return { message_thread_id: 42 } as never;
          if (allPeer && method === "forwardMessage") return { message_id: 600 } as never;
          if (allPeer && method === "forwardMessages") return selectedIds.map((_, i) => ({ message_id: 600 + i })) as never;
          if (displayCase && method === "editForumTopic") {
            assert.equal(_body.name, requestedTitle); assert.equal(options?.maxAttempts, 1);
            assert.equal(f.threads.getWorkspaceBindingByTarget(f.request.target, "session")?.displayTitle, undefined,
              "New target must not inherit an old target's acknowledged title");
            options?.assertAuthority?.();
            if (fault === "display-response-lost") throw new Error("Issued rename outcome unknown");
            if (fault === "display-context") callerCurrent = false;
            if (fault === "display-generation") registry.register({ ...registry.get("old")!, registrationGeneration: "replacement" });
            if (fault === "display-mode") displayMode = "names";
            if (fault === "display-binding") {
              const expected = f.threads.getWorkspaceBindingByTarget(f.request.target, "session")!;
              assert.equal(f.threads.setWorkspaceDisplayTitle(expected, "Newer title"), true); await f.threads.persist();
            }
          }
          if (method === "deleteForumTopic") {
            assert.equal(options?.maxAttempts, 1, "Live cleanup deletion is never retried by transport");
            assert.equal(f.store.listLiveRebindings()[0]?.cleanup, "issued", "The durable issue marker precedes the request");
            if (prelaunch) {
              assert.equal(recipientExecutions, 0, "Deletion precedes the recipient's original handler");
              assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
            }
            if (fault === "cleanup-issue-lost" || fault === "prelaunch-peer-lost") throw new Error("Issued deleteForumTopic response lost");
          }
          return true as never;
        },
      });
      const old: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: f.request.binding.target, replyToMessageId: 90,
        queueOrder: 90, queueLane: "priority", laneOrder: 90, sourceMessageIds: [90], queuedAttachments: [],
        content: [{ type: "text", text: "unrelated" }], historyText: "unrelated", statusSummary: "unrelated" };
      if (busy) {
        recipientRoute.telegramQueueStore.setQueuedItems([old]); recipientRoute.activeTurnRuntime.set(old);
        recipientRoute.bridgeRuntime.lifecycle.setDispatchPending(true); recipientRoute.bridgeRuntime.lifecycle.setCompactionInProgress(true);
      }
      const sourceWorker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...source, removeCompletedExact(...args) {
          donorRemovals++;
          if (donorBefore) throw new Error("Donor CAS reply lost before effect");
          const result = source.removeCompletedExact(...args);
          if (donorAfter) throw new Error("Donor CAS reply lost after effect");
          if (fault === "all-peer-donor-context") callerCurrent = false;
          return fault === "donor-ack" || fault === "all-peer-donor-ack" ? { ...result, removedUpdateIds: [] } :
            fault === "all-peer-group-donor-ack" ? { ...result, removedUpdateIds: result.removedUpdateIds.slice(0, 1) } : result;
        } }, getJournalBindingKey: () => sourceKey, hasAuthority: () => true, isContextCurrent: value => value === ctx,
        getQueueOwnerIdentity: () => ({ instanceId: "leader", processId: process.pid, processBirthId: `${process.pid}:chooser`, sessionGeneration: 1 }),
        async defaultHandle(update, context, execution) {
          if (update.message) originals.set(update.update_id!, update.message);
          await harness.routeRuntime.handleUpdate(update, context, execution);
        },
      });
      const click = async (id: string) => {
        source.appendBatch([{ update_id: callbackId++, callback_query: { id: `chooser-${callbackId}`, from: { id: 7, is_bot: false },
          data: `reroutenew:${id}:10`, message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" } } } }]);
        sourceWorker.signal(); await sourceWorker.waitForDrain(); await recipientWorker.waitForDrain();
      };
      let reservation: ReturnType<typeof publication.reserve> | undefined;
      const originalNow = Date.now;
      try {
        if (cleanupCase || prelaunch) { activity.onSessionStart?.(); if (fault !== "cleanup-unknown") await delivery.onSessionStart(); }
        await admission.onSessionStart(recipientCtx); await recipientWorker.waitForDrain(); await receiver.start();
        if (commandCase) {
          recipientJournal.appendBatch([{ update_id: 50, message: { message_id: 50, message_thread_id: 10, text: "/status", chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } } }]);
          recipientWorker.signal(); await recipientWorker.waitForDrain(); await commandEntered.promise;
          assert.equal(recipientJournal.read().entries.some(entry => entry.updateId === 50), false);
          if (fault !== "cleanup-command-render") { commandRender.resolve(); await commandApiEntered.promise; }
        }
        sourceWorker.start(ctx); await sourceWorker.waitForDrain();
        const selected = selectedIds.map(update_id => ({ update_id, message: { message_id: update_id,
          ...(allPeer ? { date: Math.floor(Date.now() / 1000) } : { message_thread_id: 42 }),
          chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false },
          ...(grouped ? { caption: `selected peer input ${update_id}`, media_group_id: "live-peer-group",
            ...(allPeer ? { photo: [{ file_id: `photo-${update_id}`, file_unique_id: `unique-${update_id}`, width: 1, height: 1 }] } : {}) }
            : fault === "all-peer-voice" ? { voice: { file_id: "voice", file_unique_id: "voice", duration: 2 } } : { text: "selected peer input" }) } }));
        source.appendBatch(selected);
        sourceWorker.signal(); await sourceWorker.waitForDrain();
        if (grouped) {
          await new Promise<void>(resolve => setTimeout(resolve, 1250));
          assert.equal(choosers.length, 1, "One admitted chooser owns both donor originals");
          if (!allPeer) {
            source.appendBatch([{ update_id: 150, message: { message_id: 150, message_thread_id: 42,
              chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "unselected peer sibling" } }]);
            sourceWorker.signal(); await sourceWorker.waitForDrain();
            assert.equal(choosers.length, 2, "The donor's unrelated input keeps its own chooser");
          }
        }
        const unrelated = source.read().entries.find(entry => entry.updateId === 150);
        if (fault !== "isolation-binding-late") assertIsolation = await retainLiveChooserIsolation(f.threads, f.path, fault);
        const beforeIsolation = source.read().entries.filter(entry => selectedIds.includes(entry.updateId));
        if (fault === "payload-projection") originals.get(100)!.text = "mutable routing projection";
        if (prelaunch) {
          harness.routingDeps.canUsePreDispatchRebind = () => Bus.hasTelegramBusCapability(remoteProtocol, Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION);
          harness.routingDeps.liveRebindCleanupSchedule = { delaysMs: [10], intervalMs: 60_000, windowMs: 600_000 };
          observing = true;
          recipientBusy = fault === "prelaunch-peer-busy";
        }
        const rerouteId = choosers[0]!.match(/reroutemenu:([a-z0-9]+)/)![1];
        await click(rerouteId);
        if (grouped) {
          await new Promise<void>(resolve => setTimeout(resolve, 1250));
          await recipientWorker.waitForDrain();
        }
        await click(rerouteId); await click(rerouteId);
        if (allPeer) {
          if (grouped) { await new Promise<void>(resolve => setTimeout(resolve, 1250)); await recipientWorker.waitForDrain(); }
          assert.equal(harness.events.filter(event => event === "delete-message:7:500").length, fault.includes("donor-") ? 0 : 1,
            "Exact donor removal ACK retires the selected routing menu, including its real All routing clock: " + JSON.stringify({ events: harness.events,
              donorRemovals, appends, setters, recipientExecutions, phases: f.store.listLiveRebindings().map(row => row.phase) }));
          assert.equal(donorRemovals, 1); assert.equal(appends, 1); assert.equal(recipientExecutions, selectedIds.length);
          const turn = recipientRoute.telegramQueueStore.getQueuedItems().find(item => item.kind === "prompt");
          assert.ok(turn, JSON.stringify({ events: recipientRoute.events, state: recipientWorker.getState(), mediaError }));
          assert.deepEqual(turn.target, { chatId: 7, threadId: 42 }, "Native queue and final reply belong to the rebound tab, not All");
          assert.equal(turn.replyToMessageId === undefined || turn.replyToMessageId === 0, true, "No All/old-tab reply anchor can redirect delivery");
          assert.equal(effects.filter(method => method === "deleteForumTopic").length, 1, "Only the old bound tab is deleted");
          assert.deepEqual(f.threads.getWorkspaceBindingByTarget(f.request.target, "session")?.target, f.request.target);
          assert.equal(source.read().entries.some(entry => selectedIds.includes(entry.updateId)), donorBefore);
          assert.deepEqual(recipientJournal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.update), selected,
            "Retargeting the execution projection never rewrites journal originals or their receipt hash");
          f.assertOtherProfile(); return;
        }
        if (displayCase) {
          const title = fault === "display-binding" ? "Newer title" :
            ["display-current", "display-persist-lost"].includes(fault) ? requestedTitle : undefined;
          const canonical = readTelegramRuntimeState(f.path).profiles.default!.workspace as { workspaceBindings: Threads.TelegramWorkspaceThreadBinding[] };
          const binding = canonical.workspaceBindings.find(value => value.bindingKey === f.request.binding.bindingKey)!;
          assert.equal(binding.displayTitle, title, "Only a current positive rename ACK can publish display metadata");
          assert.equal(binding.threadName, f.request.binding.threadName);
          assert.equal(effects.filter(method => method === "editForumTopic").length, 1, "Unknown rename or metadata reply cannot repeat the API edit");
          assert.equal(setters, 1); assert.equal(appends, 1);
          assert.equal(recipientExecutions, ["display-context", "display-generation", "display-publication"].includes(fault) ? 0 : 1);
          const heartbeatSocket = Bus.getTelegramBusFollowerSocketPath("title-leader", root);
          const heartbeat = BusLeader.createTelegramBusLeaderRuntimeAssembly({
            runtime: { socketPath: heartbeatSocket, followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret",
              startPolling() {}, stopPolling() {}, isFollowerProcessAlive: () => true },
            instanceId: "leader", getTelegramProfile: () => "default", getAllowedUserId: () => undefined,
            getCurrentLeaderEpoch: () => "epoch", getThreadDisplayMode: () => displayMode, topicTargetStore: f.threads,
            async callApi() { assert.fail("Heartbeat projection cannot issue another rename"); },
            callMultipart: async () => true, downloadFile: async () => undefined,
            getSyncState: () => ({}), setSyncState() {}, setLeaderTarget() {}, recordRuntimeEvent() {},
          });
          try {
            await heartbeat.startPolling(ctx);
            const response = await Bus.sendTelegramBusLocalEnvelope({ socketPath: heartbeatSocket, envelope: {
              kind: "follower.heartbeat", requestId: "title-heartbeat", auth: "secret", instanceId: "old",
              registrationGeneration: registry.get("old")!.registrationGeneration!, sentAtMs: 1000,
            } });
            assert.ok(response?.kind === "bus.ack" && response.ok);
            const displayed = (response.result as { displayTitle: string }).displayTitle;
            assert.equal(displayed, fault === "display-publication" ? requestedTitle : title ?? f.request.binding.threadName,
              "A known API ACK may remain warm after publication is fenced; it grants no source execution or durable write");
            if (fault !== "display-generation") assert.equal(registration.setDisplayTitle(displayed, "registration"), true);
            const status = Threads.createTelegramCurrentThreadAssembly({ instanceId: "old", listRecords: () => [],
              getActiveTurnTarget: () => undefined, getFollowerTarget: registration.getTarget, isFollowerRegistered: registration.isRegistered,
              getFollowerSlot: registration.getSlot, getFollowerThreadName: registration.getThreadName,
              getFollowerDisplayTitle: registration.getDisplayTitle, getLeaderIdentity: () => undefined, getLeaderTarget: () => undefined,
              status: { getThreadMode: () => "enabled", isBusPollingStarted: () => false, listFollowers: () => [], listReservations: () => [],
                listSyncObservations: () => [], getLeaderSocketPath: () => heartbeatSocket, getFollowerSocketPath: () => socketPath, getTransportKind: () => "socket" } });
            if (fault !== "display-generation") assert.equal(status.status.getInstanceThreadName(), displayed);
            assert.equal(registration.getThreadName(), f.request.binding.threadName);
            assert.equal(registry.get("old")?.threadName, f.request.binding.threadName);
          } finally { await heartbeat.stopPolling(); }
          f.assertOtherProfile(); return;
        }
        if (prelaunch) {
          const value = f.store.listLiveRebindings()[0]!;
          const blocked = fault === "prelaunch-peer-registration";
          const deferred = recipientBusy || fault === "prelaunch-peer-observe-lost" || teardownProbe || fault === "prelaunch-peer-legacy";
          assert.equal(value.inputRelease, fault === "prelaunch-peer-legacy" ? undefined : blocked ? "held" : "accepted", JSON.stringify(harness.events));
          assert.equal(recipientExecutions, blocked ? 0 : selectedIds.length);
          assert.equal(setters, 1); assert.equal(appends, 1);
          assert.equal(donorRemovals, blocked ? 0 : 1);
          assert.equal(effects.filter(method => method === "deleteForumTopic").length, blocked || deferred ? 0 : 1);
          assert.equal(value.cleanup, blocked || deferred ? undefined : fault === "prelaunch-peer-lost" ? "unknown" : "confirmed");
          assert.deepEqual(f.threads.listProtectedLiveRebindTargets(), fault === "prelaunch-peer-lost" ? [f.request.binding.target] : []);
          assert.deepEqual(source.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.updateId), blocked ? selectedIds : []);
          assert.equal(recipientRoute.telegramQueueStore.getQueuedItems().length, blocked ? 0 : 1);
          if (teardownProbe) {
            // Let the original pacing timer enter admission, with a clear recipient, before ending its session.
            recipientRoute.bridgeRuntime.lifecycle.setDispatchPending(false); teardownProbeArmed = true;
          } else assert.deepEqual(ledger.read().leases, []);
          f.assertOtherProfile(); return;
        }
        const released = cleanupCase || !!guard || ["normal", "busy", "save-lost", "apply-lost", "release-lost", "payload-projection", "donor-before", "donor-after", "donor-ack",
          "group", "group-busy", "group-release-lost", "group-donor-before", "group-donor-after", "isolation-neighbor", "profile-neighbor"].includes(fault);
        assert.equal(setters, released || fault === "canonical-after-apply" ? 1 : 0, JSON.stringify(harness.events));
        assert.equal(recipientExecutions, released ? selectedIds.length : 0, JSON.stringify(harness.events));
        assert.equal(donorRemovals, released ? 1 : 0, "No donor CAS before exact peer release, no uncertain CAS replay");
        assert.equal(appends, liveUnavailable || ["missing-key", "profile-alias", "isolation-binding"].includes(fault) ? 0 : 1);
        if (fault === "legacy-restore-only") {
          assert.deepEqual(f.store.listLiveRebindings(), [], "A current live-rebind leader does not start a transfer for the old peer");
          assert.deepEqual(source.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation,
            "Refusal preserves the exact donor source without selecting or rewriting it");
          assert.deepEqual(registration.getTarget(), f.request.binding.target);
          assert.equal(effects.some(method => method === "editForumTopic" || method === "deleteForumTopic" || method === "forwardMessage"), false);
        }
        assert.equal(originals.size, selectedIds.length + (grouped ? 1 : 0), "Original route handler never replays");
        if (grouped) {
          assert.deepEqual(source.read().entries.find(entry => entry.updateId === 150), unrelated,
            "Whole-group donor disposal preserves unrelated source authority");
          assert.equal(recipientJournal.read().entries.some(entry => entry.updateId === 150), false,
            "An unrelated source is never copied into the recipient");
        }
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0, "Leader never queues follower input");
        assert.equal(recipientRoute.telegramQueueStore.getQueuedItems().length, (busy ? 1 : 0) + (released ? 1 : 0));
        if (released) {
          assert.deepEqual(registration.getTarget(), f.request.target); assert.deepEqual(registry.get("old")?.target, f.request.target);
          assert.equal(f.store.listLiveRebindings()[0]?.phase, "released");
          const turn = recipientRoute.telegramQueueStore.getQueuedItems().at(-1) as Queue.PendingTelegramTurn;
          assert.deepEqual(turn.target, f.request.target); assert.equal(turn.admissionReceipts?.[0]?.journalBindingKey, recipientKey);
          assert.ok(recipientJournal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).every(entry => entry.state === "queued"));
          assert.deepEqual(turn.admissionReceipts?.[0]?.sourceUpdateIds, selectedIds);
          assert.deepEqual(recipientJournal.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.update), selected,
            "Recipient grouped receipt retains every exact donor original");
        } else if (fault === "canonical-after-apply") {
          assert.equal(f.store.listLiveRebindings()[0]?.phase, "finished");
          assert.equal(registry.get("old")?.target?.threadId, 10, "A terminalized grant cannot publish registry target or release input");
          assert.equal(recipientJournal.read().entries.find(entry => entry.updateId === 100)?.state, "pending");
        } else assert.equal(f.store.listLiveRebindings().length, 0, "No canonical relocation from unknown/stale save authority");
        assert.deepEqual(source.read().entries.filter(entry => selectedIds.includes(entry.updateId)).map(entry => entry.updateId),
          !released || donorBefore ? selectedIds : [], "Donor CAS disposes the whole group or retains it whole without replay");
        if (liveUnavailable || ["missing-key", "profile-alias"].includes(fault))
          assert.ok(harness.events.some(event => event.includes("recipient authority is unavailable. The message stays pending")), "Unavailable recipient refuses before selecting input");
        assert.equal(harness.events.some(event => event.startsWith("answer:Input queued")),
          released && !fault.startsWith("donor-") && !donorBefore && !donorAfter, "Unknown donor disposition is not reported as confirmed routing");
        if (guard) {
          const sends = () => recipientRoute.events.filter(event => event === "queue-model-send").length;
          recipientRoute.queueBinding!.dispatchNext(recipientCtx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(sends(), 0, "A held recipient dispatch guard keeps the rebound input queued");
          assert.equal(recipientJournal.read().entries.find(entry => entry.updateId === 100)?.state, "queued");
          guardHeld = false;
          if (guard === "compaction") recipientRoute.bridgeRuntime.lifecycle.setCompactionInProgress(false);
          if (guard === "dispatch") recipientRoute.bridgeRuntime.lifecycle.setDispatchPending(false);
          recipientRoute.queueBinding!.dispatchNext(recipientCtx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(sends(), 1, "Released recipient guards dispatch the rebound input once, ordinarily");
          recipientRoute.queueBinding!.dispatchNext(recipientCtx); await new Promise(resolve => setImmediate(resolve));
          assert.equal(sends(), 1, "Handed-off recipient input is not dispatched again");
          assert.equal(recipientJournal.read().entries.some(entry => entry.updateId === 100), false, "Ordinary hand-off settles the exact recipient receipt");
          assert.deepEqual(registration.getTarget(), f.request.target); assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
        }
        if (busy) {
          assert.equal(recipientRoute.telegramQueueStore.getQueuedItems()[0], old); assert.deepEqual(recipientRoute.activeTurnRuntime.get(), old);
          assert.equal(recipientRoute.bridgeRuntime.lifecycle.hasDispatchPending(), true); assert.equal(recipientRoute.bridgeRuntime.lifecycle.isCompactionInProgress(), true);
        }
        assertIsolation(); f.assertOtherProfile();
        if (fault === "profile-registration") {
          assert.deepEqual(source.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation);
          assert.deepEqual(registration.getTarget(), f.request.binding.target);
          assert.equal(registry.get("old")?.target?.threadId, 10);
          assert.equal(registry.get("old")?.profileKey, "manual:other-profile", "Refusal preserves the competing registration");
          assert.ok(recipientJournal.read().entries.every(entry => entry.state === "pending"));
          assert.equal(recipientWorker.getState().preparedInputCount, 1, "Saved copy remains held without borrowing another profile");
        }
        if (fault.startsWith("isolation-") && fault !== "isolation-neighbor") {
          assert.deepEqual(registration.getTarget(), f.request.binding.target);
          assert.equal(registry.get("old")?.target?.threadId, 10);
          assert.deepEqual(f.threads.getWorkspaceBinding("/repo", undefined, "session"), f.request.binding);
          assert.deepEqual(source.read().entries.filter(entry => selectedIds.includes(entry.updateId)), beforeIsolation,
            "Competing authority retains the complete exact donor input");
          assert.ok(recipientJournal.read().entries.every(entry => entry.state === "pending"));
          assert.equal(recipientJournal.read().entries.length, appends);
          assert.equal(recipientWorker.getState().preparedInputCount ?? 0, appends, "Saved recipient copies remain held, never dispatched to resolve conflict");
        }
        assert.deepEqual(f.threads.listPendingCleanups(), []);
        assert.ok(!effects.includes("deleteForumTopic"), "This leaf grants no cleanup");
        if (cleanupCase) {
          observing = true;
          // Supplied dispatcher has settled its request; selected queued work retains its independent new target/receipt.
          recipientRoute.bridgeRuntime.lifecycle.setDispatchPending(false);
          if (fault === "cleanup-old-work") recipientRoute.activeTurnRuntime.set(old);
          if (fault === "cleanup-tools") recipientRoute.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
          if (fault === "cleanup-publication") reservation = publication.reserve();
          if (fault === "cleanup-command-unknown") { commandApi.resolve(); await commandDone.promise; await new Promise(resolve => setImmediate(resolve)); assert.equal(publication.hasUnconfirmed(), true); }
          if (fault === "cleanup-before-claim") assert.ok(f.threads.claimWorkspaceIdentity("/repo", "contender", "old", { existingBindingOnly: true, sessionId: "session" }));
          if (fault === "cleanup-missing-carrier") peer = createTelegramBusFollowerLiveRebindRuntime({ getAdmission: () => admission, applyTarget: localOwner, observeWork: getter });
          if (fault === "cleanup-missing-peer") harness.routingDeps.workspaceRestoreRecipient!.liveFollower = undefined;
          if (fault === "cleanup-source-stopped") { await sourceWorker.stop(); originals.get(100)!.text = "Disposed source changed"; }
          if (fault === "cleanup-chooser-expired") Date.now = () => originalNow() + 61 * 60_000;
          const bytes = readFileSync(f.path, "utf8"), sourceBytes = readFileSync(sourceOptions.path, "utf8"), recipientBytes = readFileSync(recipientPath, "utf8");
          const bindings = structuredClone(f.threads.listWorkspaceBindings()), queued = recipientRoute.telegramQueueStore.getQueuedItems(), queueSnapshot = structuredClone(queued);
          const active = structuredClone(recipientRoute.activeTurnRuntime.get()), effectsBefore = [...effects];
          if (fault.startsWith("cleanup-issue-")) {
            if (fault === "cleanup-issue-busy") recipientRoute.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
            const intent = f.store.listLiveRebindings()[0]!;
            const issued = await harness.routeRuntime.issueLiveRebindFollowerCleanup(structuredClone(intent), ctx);
            if (fault === "cleanup-issue-busy") {
              assert.deepEqual(issued, { status: "not-ready" }, "Busy recipient work refuses issuance inside admission");
              assert.deepEqual(effects, effectsBefore); assert.equal(f.store.listLiveRebindings()[0]?.cleanup, undefined);
            } else {
              const cleanup = fault === "cleanup-issue-lost" ? "unknown" : "confirmed";
              assert.deepEqual(issued, { status: "finished", operationId: intent.request.operationId, cleanup, recorded: true });
              assert.deepEqual(effects.slice(effectsBefore.length), ["deleteForumTopic"], "Exactly one deletion after a fresh peer observation");
              assert.equal(f.store.listLiveRebindings()[0]?.phase, "finished"); assert.equal(f.store.listLiveRebindings()[0]?.cleanup, cleanup);
              assert.equal(await harness.routeRuntime.issueLiveRebindFollowerCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined,
                "A finished or unknown issuance is never repeated");
              assert.equal(effects.filter(method => method === "deleteForumTopic").length, 1);
            }
            assert.deepEqual(registration.getTarget(), f.request.target, "Cleanup never rolls back the follower's new target");
            assert.equal(readFileSync(sourceOptions.path, "utf8"), sourceBytes); assert.equal(readFileSync(recipientPath, "utf8"), recipientBytes);
            assert.deepEqual(f.threads.listWorkspaceBindings(), bindings); assert.equal(recipientRoute.telegramQueueStore.getQueuedItems(), queued);
            assert.deepEqual(queued, queueSnapshot); assert.deepEqual(ledger.read().leases, []); f.assertOtherProfile();
            assert.equal(appends, 1); assert.equal(setters, 1); assert.equal(donorRemovals, 1); assert.equal(recipientExecutions, 1);
          } else {
          const prepared = await harness.routeRuntime.prepareLiveRebindFollowerCleanup(structuredClone(f.store.listLiveRebindings()[0]!), ctx);
          const positive = ["cleanup-clear", "cleanup-source-stopped", "cleanup-chooser-expired", "cleanup-after-second-work"].includes(fault);
          assert.equal(!!prepared, positive, JSON.stringify({ observations, events: harness.events }));
          if (prepared) {
            assert.deepEqual(prepared, { status: "prepared", operationId: f.store.listLiveRebindings()[0]!.request.operationId,
              target: f.request.binding.target, recipientTarget: f.request.target, leaderEpoch: "epoch" });
            assert.equal("actions" in prepared, false, "Even a final momentary clear sample cannot enter destructive apply");
            assert.equal(observations, 2, "Peer-owned fresh collection follows both initial admission and its awaited release");
            prepared.target.threadId = 99;
            recipientRoute.bridgeRuntime.lifecycle.setActiveToolExecutions(1);
            assert.equal(await harness.routeRuntime.prepareLiveRebindFollowerCleanup(f.store.listLiveRebindings()[0]!, ctx), undefined,
              "An earlier preparation is not reused when the current peer is busy");
          }
          assert.equal(appends, 1); assert.equal(setters, 1); assert.equal(donorRemovals, 1); assert.equal(recipientExecutions, 1,
            "Observations never replay save/apply/release/input or donor disposal");
          assert.equal(readFileSync(sourceOptions.path, "utf8"), sourceBytes); assert.equal(readFileSync(recipientPath, "utf8"), recipientBytes);
          if (fault !== "cleanup-canonical") assert.equal(readFileSync(f.path, "utf8"), bytes);
          assert.deepEqual(f.threads.listWorkspaceBindings(), bindings); assert.equal(recipientRoute.telegramQueueStore.getQueuedItems(), queued);
          assert.deepEqual(queued, queueSnapshot); assert.deepEqual(recipientRoute.activeTurnRuntime.get(), active); assert.deepEqual(effects, effectsBefore);
          assert.deepEqual(f.threads.listPendingCleanups(), []); assert.deepEqual(ledger.read().leases, []); f.assertOtherProfile();
          if (commandCase) {
            commandRender.resolve(); commandApi.resolve(); await commandDone.promise; await new Promise(resolve => setImmediate(resolve));
            assert.equal(commandBodies.length, 1); assert.equal(commandBodies[0]!.message_thread_id, 10);
            assert.equal(publication.hasPending(), false); assert.equal(publication.hasUnconfirmed(), fault === "cleanup-command-unknown");
            const renewed = await harness.routeRuntime.prepareLiveRebindFollowerCleanup(f.store.listLiveRebindings()[0]!, ctx);
            assert.equal(!!renewed, fault !== "cleanup-command-unknown");
            assert.equal(readFileSync(sourceOptions.path, "utf8"), sourceBytes); assert.equal(readFileSync(recipientPath, "utf8"), recipientBytes);
            assert.equal(readFileSync(f.path, "utf8"), bytes); assert.deepEqual(f.threads.listPendingCleanups(), []); assert.deepEqual(ledger.read().leases, []);
            assert.equal(appends, 1); assert.equal(setters, 1); assert.equal(donorRemovals, 1); assert.equal(recipientExecutions, 1); f.assertOtherProfile();
          }
          }
        }
      } catch (error) { semanticFailed = true; semanticFailure = error; throw error; }
      finally {
        const cleanupErrors: unknown[] = [];
        const clean = async (operation: () => unknown) => { try { await operation(); } catch (error) { cleanupErrors.push(error); } };
        cleanupArmed.resolve();
        if (teardownProbeArmed) await clean(() => cleanupEntered.promise);
        // Worker/socket shutdown alone does not fence or drain the original routing cleanup timer.
        callerCurrent = false;
        commandRender.resolve(); commandApi.resolve(); Date.now = originalNow;
        const settlement = harness.routeRuntime.waitForRestoreSettlement();
        let settled = false; void settlement.then(() => { settled = true; }, () => {});
        if (teardownProbeArmed) await clean(async () => {
          await new Promise<void>(resolve => setImmediate(resolve));
          assert.equal(settled, false, "A held native cleanup remains unsettled after session invalidation");
          assert.equal(activeCleanup, 1); assert.equal(ledger.read().leases.length, 1);
        });
        cleanupRelease.resolve();
        await clean(async () => {
          await settlement;
          assert.equal(activeCleanup, 0, "Native cleanup admission must settle before fixture teardown");
        });
        const heldReservation = reservation;
        if (heldReservation) await clean(() => heldReservation.publish(async () => {}));
        await clean(() => activity.onSessionShutdown()); await clean(() => delivery.onSessionShutdown());
        await clean(() => sourceWorker.stop()); await clean(() => receiver.stop()); await clean(() => admission.onSessionShutdown());
        if (cleanupErrors.length) await clean(() => settlement);
        if (teardownProbeArmed) await clean(() => {
          assert.deepEqual(ledger.read().leases, []);
          assert.equal(effects.filter(method => method === "deleteForumTopic").length, 0, "Late cleanup cannot delete after its captured session ends");
          assert.deepEqual(registration.getTarget(), f.request.target);
        });
        if (cleanupErrors.length) throw semanticFailed
          ? new AggregateError([semanticFailure, ...cleanupErrors], "Routing assertion and fixture teardown failed")
          : cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, "Routing fixture teardown failed");
      }
    }, "follower", fault.startsWith("cleanup-") || fault.startsWith("profile-") || fault.startsWith("display-") || fault.startsWith("all-peer-"));
  });
}

import * as Runtime from "../lib/runtime.ts";
import * as TextGroups from "../lib/text-groups.ts";
import * as Threads from "../lib/threads.ts";
import * as ThreadReconciler from "../lib/thread-reconciler.ts";
import * as TelegramApi from "../lib/telegram-api.ts";
import * as Updates from "../lib/updates.ts";
import { createDefaultTelegramBridgeApiRuntime, createTelegramApiTargetActivityRuntime } from "../lib/telegram-api.ts";
import { TELEGRAM_GUEST_TURN_NOTE } from "../lib/turns.ts";
import {
  createTelegramWorkspaceAdmissionLedger,
  TelegramWorkspaceAdmissionError,
} from "../lib/workspace-admission.ts";
import { createTelegramWorkspaceOperationRuntime } from "../lib/workspace-retirement.ts";

import { createRouteHarness, type RouteHarnessOptions, type TestContext, type TestModel,
  type TestMessage, type TestCallbackQuery, type TestUpdate, type TestUser } from "./fixtures/routing.ts";

for (const mode of ["waiting", "positive", "foreign-user", "foreign-chat", "dispatched", "started", "receipt-failure"] as const) {
  test(`Standalone continue reaction keeps exact queue and durable source ownership (${mode})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "telegram-continue-reaction-"));
    let now = Date.now(), refuseSettlement = mode === "receipt-failure", discarded = 0;
    const options = { path: join(dir, "inbox.json"), botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:continue" }), getNowMs: () => now };
    const journal = Journal.createTelegramUpdateJournalStore(options), key = Journal.createTelegramUpdateJournalBindingKey(options);
    const ctx = { cwd: "/repo" };
    let worker: Updates.TelegramUpdateWorkerRuntime<TestContext>;
    const harness = createRouteHarness({ getAdmissionJournalBinding: () => key, isContextActive: () => true,
      onItemsDiscarded(items, current) {
        if (refuseSettlement) throw new Error("fixture continue settlement refused");
        assert.equal(worker.completeQueueReceipts({ receipts: items.flatMap(item => item.admissionReceipts ?? []), ctx: current, reason: "discard" }), true);
        discarded++;
      } });
    worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
      journal, getJournalBindingKey: () => key, hasAuthority: () => true, getNowMs: () => now,
      getQueueOwnerIdentity: () => ({ instanceId: "leader-a", processId: process.pid, processBirthId: "fixture-continue", sessionGeneration: 1 }),
      scheduleRetry() { return 0; }, cancelRetry() {},
      defaultHandle: (update, current, execution) => harness.routeRuntime.handleUpdate(update, current, execution),
    });
    const feed = async (update: TestUpdate & Journal.TelegramJournaledUpdate) => { journal.appendBatch([update]); worker.signal(); await worker.waitForDrain(); };
    const reaction = (id: number): TestUpdate & Journal.TelegramJournaledUpdate => ({ update_id: id, message_reaction: { message_id: 12,
      chat: { id: mode === "foreign-chat" ? 200 : 100, type: "private" }, user: { id: mode === "foreign-user" ? 8 : 7, is_bot: false },
      old_reaction: [], new_reaction: [{ type: "emoji", emoji: mode === "positive" ? "👍" : "👎" }] } });
    try {
      worker.start(ctx); await worker.waitForDrain();
      await feed({ update_id: 1, message: { message_id: 11, chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "unrelated prompt" } });
      await feed({ update_id: 2, message: { message_id: 12, chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "/continue" } });
      const [continuation, ordinary] = harness.telegramQueueStore.getQueuedItems();
      assert.equal(continuation?.kind, "prompt"); assert.equal(continuation?.queueLane, "control");
      assert.equal(journal.read().entries.find(entry => entry.updateId === 2)?.state, "queued", "The continuation owns an actual durable receipt");
      if (mode === "dispatched") harness.bridgeRuntime.lifecycle.setDispatchPending(true);
      else if (mode === "started") {
        assert.equal(worker.completeQueueReceipts({ receipts: continuation!.admissionReceipts!, ctx, reason: "prompt-handoff" }), true);
        harness.activeTurnRuntime.set(continuation as Queue.PendingTelegramTurn);
        harness.telegramQueueStore.setQueuedItems([ordinary!]);
      } else harness.activeTurnRuntime.set({ ...(ordinary as Queue.PendingTelegramTurn), sourceMessageIds: [99], admissionReceipts: [] });
      await feed(reaction(3));
      if (mode === "receipt-failure") {
        assert.equal(harness.telegramQueueStore.getQueuedItems()[0], continuation, "Failed settlement keeps the exact continuation waiting");
        assert.equal(journal.read().entries.find(entry => entry.updateId === 2)?.state, "queued");
        refuseSettlement = false; now += 2000; worker.signal(); await worker.waitForDrain();
      }
      const cancelled = mode === "waiting" || mode === "receipt-failure";
      assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), cancelled || mode === "started" ? [ordinary] : [continuation, ordinary]);
      assert.equal(discarded, cancelled ? 1 : 0);
      if (cancelled) {
        assert.equal(journal.read().entries.some(entry => entry.updateId === 2), false);
        await feed(reaction(4)); assert.equal(discarded, 1, "Repeated dislike cannot settle the continuation twice");
      }
      assert.equal(harness.activeTurnRuntime.has(), mode !== "dispatched", "Dislike does not abort any started work");
      assert.equal(continuation?.queueLane, "control", "Reactions never demote the continuation to the normal lane");
    } finally { await worker.stop(); await rm(dir, { recursive: true, force: true }); }
  });
}

async function openRerouteSubmenu(routeRuntime: ReturnType<typeof createRouteHarness>["routeRuntime"], events: string[], rerouteId = "1"): Promise<string> {
  await routeRuntime.handleUpdate({ callback_query: { id: `open-${rerouteId}`, from: { id: 7, is_bot: false },
    message: { message_id: 99, chat: { id: 100, type: "private" } }, data: `reroutemenu:${rerouteId}` } }, { cwd: "/repo" });
  return events.filter(event => event.startsWith("markup:")).at(-1) ?? "";
}

function rerouteFollowerOwnership(instanceId: string) {
  return { instanceId, ownerGeneration: "registered", recipientBindingKey: `manual:${instanceId}`,
    protocolIdentity: Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
      capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }) };
}

function retryableForeignUpdateSettlement() {
  return {
    status: "retryable" as const,
    failureClass: "acknowledgement-rejected" as const,
    message: "retry",
  };
}

test("Inbound bus projection owns target authority and local labels", () => {
  const follower = {
    instanceId: "follower-a",
    profileKey: "manual:follower-a",
    connectedAtMs: 1,
    lastHeartbeatMs: 2,
    registrationGeneration: "registration-a",
    protocol: {
      protocolVersion: 1 as const,
      runtimeBuild: "0.28.0",
      capabilities: ["durable-follower-admission-v1"],
    },
    target: { chatId: 7, threadId: 11 },
  };
  const runtime = Routing.createTelegramInboundBusProjectionRuntime({
    instanceId: "leader",
    listFollowers: () => [follower],
    listThreadRecords: () => [],
    getLeaderTarget: () => ({ chatId: 7, threadId: 10 }),
    isFollowerRegistered: () => true,
    getFollowerTarget: () => ({ chatId: 7, threadId: 11 }),
    getCurrentIdentity: (target) => ({
      target,
      slot: "C",
      threadName: "Cedar",
    }),
  });

  assert.deepEqual(
    runtime.getTargetOwnership({ chatId: 7, threadId: 11 }),
    {
      instanceId: "follower-a",
      ownerGeneration: "registration-a",
      recipientBindingKey: "manual:follower-a",
      protocolIdentity: follower.protocol,
    },
  );
  assert.deepEqual(runtime.getLiveThreadTargets(), [
    { chatId: 7, threadId: 10 },
    { chatId: 7, threadId: 11 },
  ]);
  assert.equal(
    runtime.getLocalThreadLabelForTarget({ chatId: 7, threadId: 11 }),
    "Cedar",
  );
  assert.equal(
    runtime.getLocalThreadLabelForTarget({ chatId: 7, threadId: 99 }),
    undefined,
  );
});

test("Routing runtime forwards authorized text messages into prompt queueing", async () => {
  const events: string[] = [];
  const model: TestModel = { provider: "test", id: "model" };
  const bridgeRuntime = Runtime.createTelegramBridgeRuntime();
  const activeTurnRuntime = Queue.createTelegramActiveTurnStore();
  const telegramQueueStore = Queue.createTelegramQueueStore<TestContext>();
  const queueMutationRuntime = Queue.createTelegramQueueMutationController({
    ...telegramQueueStore,
    updateStatus: () => events.push("status"),
  });
  const currentModelRuntime = Model.createCurrentModelRuntime<
    TestContext,
    TestModel
  >({
    getContextModel: () => model,
    updateStatus: () => events.push("status"),
  });
  const modelSwitchController =
    Model.createTelegramModelSwitchControllerRuntime<
      TestContext,
      Model.ScopedTelegramModel<TestModel>
    >({
      isIdle: () => true,
      getActiveTurn: activeTurnRuntime.get,
      getAbortHandler: bridgeRuntime.abort.getHandler,
      hasAbortHandler: bridgeRuntime.abort.hasHandler,
      getActiveToolExecutions: bridgeRuntime.lifecycle.getActiveToolExecutions,
      allocateItemOrder: bridgeRuntime.queue.allocateItemOrder,
      allocateControlOrder: bridgeRuntime.queue.allocateControlOrder,
      appendQueuedItem: queueMutationRuntime.append,
      updateStatus: () => events.push("status"),
    });
  const menuActions: Menu.TelegramMenuActionRuntime<TestContext, TestModel> = {
    updateModelMenuMessage: async () => undefined,
    updateThinkingMenuMessage: async () => undefined,
    updateStatusMessage: async () => undefined,
    sendStatusMessage: async () => {
      events.push("status-menu");
    },
    openModelMenu: async () => {
      events.push("model-menu");
    },
    openThinkingMenu: async () => {
      events.push("thinking-menu");
    },
  };
  const routeRuntime = Routing.createTelegramInboundRouteRuntime<
    TestUpdate,
    TestMessage,
    TestCallbackQuery,
    TestContext,
    TestModel
  >({
    configStore: {
      get: () => ({}),
      getAllowedUserId: () => 7,
      persistAllowedUserId: async () => true,
      persist: async () => undefined,
    },
    bridgeRuntime,
    activeTurnRuntime,
    mediaGroupRuntime: Media.createTelegramMediaGroupController<
      TestMessage,
      TestContext
    >(),
    textGroupRuntime: TextGroups.createTelegramTextGroupController<
      TestMessage,
      TestContext
    >({ forwardCommentWaitMs: false }),
    telegramQueueStore,
    queueMutationRuntime,
    modelMenuRuntime: Menu.createTelegramModelMenuRuntime<TestModel>(),
    currentModelRuntime,
    modelSwitchController,
    menuActions,
    openQueueMenu: async () => undefined,
    queueMenuCallbackHandler: async () => false,
    inboundHandlerRuntime: {
      process: async (files, rawText) => ({
        rawText,
        promptFiles: files,
        handlerOutputs: [],
        handledFiles: [],
      }),
    },
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      events.push("deferred-dispatch");
      dispatch({ cwd: "/deferred" });
    },
    answerCallbackQuery: async (callbackQueryId) => {
      events.push(`answer:${callbackQueryId}`);
    },
    answerGuestQuery: async () => {},
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      events.push(`reply:${text}`);
      return undefined;
    },
    setMyCommands: async () => undefined,
    getCommands: () => [],
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getThinkingLevel: () => "high",
    setThinkingLevel: () => undefined,
    setModel: async () => true,
    sendUserMessage: (message, options) => {
      events.push(`user:${message}:${options?.deliverAs ?? "default"}`);
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    compact: () => undefined,
    recordRuntimeEvent: (category, error) => {
      events.push(
        `event:${category}:${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });
  await routeRuntime.handleUpdate(
    {
      message: {
        message_id: 11,
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        text: "hello from telegram",
      },
    },
    { cwd: "/repo" },
  );
  const [queued] = telegramQueueStore.getQueuedItems();
  assert.equal(queued?.kind, "prompt");
  assert.equal(queued?.statusSummary, "hello from telegram");
  assert.equal(
    queued?.content[0]?.type === "text" ? queued.content[0].text : "",
    "[telegram] hello from telegram",
  );
  assert.deepEqual(events, [
    "status",
    "dispatch",
    "deferred-dispatch",
    "dispatch",
  ]);
  bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
  await routeRuntime.handleUpdate(
    {
      message: {
        message_id: 12,
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        text: "/continue",
      },
    },
    { cwd: "/repo" },
  );
  const queuedAfterContinue = telegramQueueStore.getQueuedItems();
  const [continueTurn, originalTurn] = queuedAfterContinue;
  assert.equal(queuedAfterContinue.length, 2);
  assert.equal(continueTurn?.kind, "prompt");
  assert.equal(continueTurn?.queueLane, "control");
  assert.equal(continueTurn?.statusSummary, "continue");
  assert.equal(
    continueTurn?.content[0]?.type === "text"
      ? continueTurn.content[0].text
      : "",
    "[telegram] continue",
  );
  assert.equal(continueTurn?.historyText, "continue");
  assert.equal(originalTurn?.kind, "prompt");
  assert.equal(originalTurn?.statusSummary, "hello from telegram");
  assert.equal(
    originalTurn?.kind === "prompt" && originalTurn.content[0]?.type === "text"
      ? originalTurn.content[0].text
      : "",
    "[telegram] hello from telegram",
  );
  assert.equal(
    bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(),
    false,
  );
  const disposeFailingCommand = Commands.registerTelegramCommand({
    name: "fail",
    handler: () => {
      throw new Error("boom");
    },
  });
  await routeRuntime.handleUpdate(
    {
      message: {
        message_id: 13,
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        text: "/fail now",
      },
    },
    { cwd: "/repo" },
  );
  disposeFailingCommand();
  assert.equal(events.includes("event:telegram-command:boom"), true);
  assert.equal(events.includes("reply:Command failed."), true);
  assert.equal(telegramQueueStore.getQueuedItems().length, 2);
  await routeRuntime.handleUpdate(
    {
      callback_query: {
        id: "cb-custom",
        from: { id: 7, is_bot: false },
        data: "vividfish:approve:123",
        message: {
          message_id: 13,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
        },
      },
    },
    { cwd: "/repo" },
  );
  const ownedCallbackData = [
    "tgbtn:expired",
    "menu:model",
    "model:pick:0",
    "thinking:set:high",
    "status:model",
    "queue:list",
    "allmenu:start:7",
    "reroute:missing:7",
    "reroutecancel:missing",
    "reroutecancel:malformed:extra",
  ];
  for (const [index, data] of ownedCallbackData.entries()) {
    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: `cb-owned-${index}`,
          from: { id: 7, is_bot: false },
          data,
          message: {
            message_id: 14 + index,
            chat: { id: 100, type: "private" },
            from: { id: 7, is_bot: false },
          },
        },
      },
      { cwd: "/repo" },
    );
  }
  const callbackTurn = telegramQueueStore
    .getQueuedItems()
    .find((item) => item.statusSummary === "vividfish:approve:123");
  assert.equal(callbackTurn?.kind, "prompt");
  assert.equal(callbackTurn?.queueLane, "priority");
  assert.deepEqual(
    callbackTurn?.kind === "prompt" ? callbackTurn.content : undefined,
    [{ type: "text", text: "[callback] vividfish:approve:123" }],
  );
  assert.equal(events.includes("answer:cb-custom"), true);
  for (const data of ownedCallbackData) {
    assert.equal(
      events.some((event) => event.startsWith(`user:[callback] ${data}:`)),
      false,
    );
  }
});

test("Routing executes bound generated-button actions before queue admission", async () => {
  const invoked: string[] = [];
  const { buttonActionStore, events, routeRuntime, telegramQueueStore } =
    createRouteHarness({
      invokeBoundButtonAction: async (action) => {
        invoked.push(action.prompt);
        return action.prompt.includes("::") ? "new" : false;
      },
    });
  const callbackData = buttonActionStore.register({
    text: "Next",
    prompt: "music::next",
  });
  await routeRuntime.handleUpdate(
    {
      callback_query: {
        id: "cb-bound",
        from: { id: 7, is_bot: false },
        data: callbackData,
        message: {
          message_id: 42,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
        },
      },
    },
    { cwd: "/repo" },
  );
  assert.deepEqual(invoked, ["music::next"]);
  assert.equal(telegramQueueStore.getQueuedItems().length, 0);
  assert.equal(events.includes("answer:Done"), true);
  assert.equal(events.includes("dispatch"), false);
});

test("Private Thread first contact cannot reach fallback dispatch without pairing publication", async () => {
  for (const failure of ["throw", "deny"] as const) {
    let publications = 0;
    const { routeRuntime, telegramQueueStore, events } = createRouteHarness({
      configStore: {
        get: () => ({}), getAllowedUserId: () => undefined,
        persist: async () => undefined,
        async persistAllowedUserId() {
          publications++;
          if (failure === "throw") throw new Error("pairing publication failed");
          return false;
        },
      },
    });
    const handle = () => routeRuntime.handleUpdate({ message: {
      message_id: 13, message_thread_id: 42,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "unpaired prompt",
    } }, { cwd: "/repo" });
    if (failure === "throw") await assert.rejects(handle(), /pairing publication failed/);
    else await handle();
    assert.equal(publications, 1);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(events.some((event) => event === "dispatch" || event.startsWith("user:")), false);
  }
});

test("Routing answers bare and unknown slash text with the command catalogue instead of queueing it", async () => {
  const { routeRuntime, telegramQueueStore, events } = createRouteHarness({
    getCommands: () => [{ name: "hostcmd", source: "extension" }],
  });
  let id = 20;
  for (const text of ["/", "/nope arg", "/hostcmd go", "/etc/hosts please"])
    await routeRuntime.handleUpdate({ message: { message_id: id++, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text } }, { cwd: "/repo" });
  const replies = events.filter((event) => event.startsWith("reply:"));
  assert.equal(replies.length, 2);
  assert.match(replies[0]!, /^reply:<b>📚 Commands:<\/b>/u);
  assert.match(replies[0]!, /\/status — /u);
  for (const reply of replies) assert.match(reply, /🚪 \/quit — Quit this Pi instance/u);
  assert.match(replies[1]!, /^reply:<b>❓ Unknown command \/nope\.<\/b>/u);
  assert.deepEqual(
    telegramQueueStore.getQueuedItems().map((item) => "content" in item ? (item.content[0] as { text?: string } | undefined)?.text : undefined),
    ["[telegram] /hostcmd go", "[telegram] /etc/hosts please"],
    "Only Pi-known and non-command slash text reach the prompt queue",
  );
});

test("Routing admission returns exact outcomes and places priority callbacks first", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness();
  const handle = Updates.createTelegramUpdateAdmissionHandle<
    TestUpdate & { update_id: number },
    TestContext
  >({
    registry: {
      version: 1,
      add: () => () => {},
      dispatch: async () => "pass",
    },
    defaultHandle: routeRuntime.handleUpdate,
  });
  const signal = new AbortController().signal;
  const messageOutcome = await handle(
    {
      update_id: 71,
      message: {
        message_id: 11,
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        text: "journaled prompt",
      },
    },
    { cwd: "/repo" },
    signal,
  );
  const callbackOutcome = await handle(
    {
      update_id: 72,
      callback_query: {
        id: "callback-72",
        from: { id: 7, is_bot: false },
        data: "companion:approve",
        message: {
          message_id: 12,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
        },
      },
    },
    { cwd: "/repo" },
    signal,
  );

  assert.equal(messageOutcome.kind, "queued");
  assert.deepEqual(
    messageOutcome.kind === "queued"
      ? messageOutcome.sourceUpdateIds
      : undefined,
    [71],
  );
  assert.equal(callbackOutcome.kind, "queued");
  assert.deepEqual(
    callbackOutcome.kind === "queued"
      ? callbackOutcome.sourceUpdateIds
      : undefined,
    [72],
  );
  assert.deepEqual(
    telegramQueueStore
      .getQueuedItems()
      .flatMap((item) => item.admissionReceipts ?? [])
      .map((receipt) => receipt.sourceUpdateIds),
    [[72], [71]],
  );
});

test("Routing admission rejects stale queue commit after asynchronous file download", async () => {
  const controller = new AbortController();
  let inboundHandlerCalls = 0;
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    downloadFile: async (_fileId, fileName) => {
      controller.abort();
      return `/tmp/${fileName}`;
    },
    processInbound: async (files, rawText) => {
      inboundHandlerCalls += 1;
      return {
        rawText,
        promptFiles: files,
        handlerOutputs: [],
        handledFiles: [],
      };
    },
  });
  const handle = Updates.createTelegramUpdateAdmissionHandle<
    TestUpdate & { update_id: number },
    TestContext
  >({
    registry: {
      version: 1,
      add: () => () => {},
      dispatch: async () => "pass",
    },
    defaultHandle: routeRuntime.handleUpdate,
  });

  await assert.rejects(
    handle(
      {
        update_id: 73,
        message: {
          message_id: 13,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          document: { file_id: "doc-73", file_name: "stale.txt" },
        },
      },
      { cwd: "/repo" },
      controller.signal,
    ),
    /Abort/u,
  );
  assert.equal(inboundHandlerCalls, 0);
  assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
});

test("Routing admission rejects stale queue commit after asynchronous inbound handler", async () => {
  const controller = new AbortController();
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    processInbound: async (files, rawText) => {
      controller.abort();
      return {
        rawText,
        promptFiles: files,
        handlerOutputs: [],
        handledFiles: [],
      };
    },
  });
  const handle = Updates.createTelegramUpdateAdmissionHandle<
    TestUpdate & { update_id: number },
    TestContext
  >({
    registry: {
      version: 1,
      add: () => () => {},
      dispatch: async () => "pass",
    },
    defaultHandle: routeRuntime.handleUpdate,
  });

  await assert.rejects(
    handle(
      {
        update_id: 74,
        message: {
          message_id: 14,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          text: "stale handler",
        },
      },
      { cwd: "/repo" },
      controller.signal,
    ),
    /Abort/u,
  );
  assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
});

test("Routing admission defers media groups then reports one exact late receipt", async () => {
  const timers: Array<{
    callback: () => void;
    cleared: boolean;
  }> = [];
  const mediaGroupRuntime = Media.createTelegramMediaGroupController<
    TestMessage,
    TestContext
  >({
    setTimer: (callback) => {
      const timer = { callback, cleared: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  });
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    mediaGroupRuntime,
  });
  const lateOutcomes: Array<{
    outcome: Updates.TelegramUpdateAdmissionOutcome;
    updateId: number;
  }> = [];
  const lateErrors: unknown[] = [];
  const handle = Updates.createTelegramUpdateAdmissionHandle<
    TestUpdate & { update_id: number },
    TestContext
  >({
    registry: {
      version: 1,
      add: () => () => {},
      dispatch: async () => "pass",
    },
    defaultHandle: routeRuntime.handleUpdate,
    onLateOutcome: (outcome, details) => {
      lateOutcomes.push({ outcome, updateId: details.updateId });
    },
    onLateOutcomeError: (error) => lateErrors.push(error),
  });
  const signal = new AbortController().signal;
  const first = await handle(
    {
      update_id: 81,
      message: {
        message_id: 21,
        media_group_id: "album-a",
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        caption: "first",
      },
    },
    { cwd: "/repo" },
    signal,
  );
  const second = await handle(
    {
      update_id: 82,
      message: {
        message_id: 22,
        media_group_id: "album-a",
        chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false },
        caption: "second",
      },
    },
    { cwd: "/repo" },
    signal,
  );
  assert.deepEqual(first, { kind: "deferred" });
  assert.deepEqual(second, { kind: "deferred" });

  timers.findLast((timer) => !timer.cleared)?.callback();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(telegramQueueStore.getQueuedItems().length, 1);
  assert.deepEqual(
    telegramQueueStore.getQueuedItems()[0]?.admissionReceipts?.map(
      (receipt) => receipt.sourceUpdateIds,
    ),
    [[81, 82]],
  );
  assert.deepEqual(
    lateOutcomes.map(({ outcome, updateId }) => ({
      updateId,
      kind: outcome.kind,
      sourceUpdateIds:
        outcome.kind === "queued" ? outcome.sourceUpdateIds : undefined,
    })),
    [
      { updateId: 81, kind: "queued", sourceUpdateIds: [81, 82] },
      { updateId: 82, kind: "queued", sourceUpdateIds: [81, 82] },
    ],
  );
  assert.deepEqual(lateErrors, []);
});

async function withTopicStore<T>(
  run: (
    store: Threads.TelegramTopicTargetStore,
    path: string,
  ) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-routing-"));
  try {
    const path = join(dir, "telegram-targets.json");
    const store = Threads.createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    return await run(store, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function unboundTopicUpdate(text = "hello"): TestUpdate {
  return {
    message: {
      message_id: 11,
      message_thread_id: 42,
      chat: { id: 100, type: "private" },
      from: { id: 7, is_bot: false },
      text,
    },
  };
}

test("Routing runtime silently completes journal replay from a confirmed deleted thread", async () => {
  await withTopicStore(async (threadStore, path) => {
    threadStore.upsert({
      profileKey: "old",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "old-leader",
    });
    threadStore.markStaleByTarget(
      { chatId: 100, threadId: 42 },
      "deleted",
    );
    await threadStore.persist();
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      threads?: unknown[];
    };
    snapshot.threads = [];
    await writeFile(path, `${JSON.stringify(snapshot)}\n`, "utf8");
    await threadStore.load();
    const apiCalls: unknown[] = [];
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("replayed"), {
      cwd: "/repo",
    });

    assert.deepEqual(apiCalls, []);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
  });
});

test("Routing runtime binds the first unbound thread to the leader without visible rename when leader has no active thread", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    const nowMs = Date.now();
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "old-leader" },
      target: { chatId: 100, threadId: 9 },
      status: "starting",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      slot: "A",
      threadName: "Axial",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("test"), {
      cwd: "/repo",
    });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(record?.status, "active");
    assert.equal(record?.instanceId, "leader-a");
    assert.equal(record?.slot, "A");
    assert.equal(record?.threadName, "Axial");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
    assert.deepEqual(apiCalls, []);
    assert.equal(telegramQueueStore.getQueuedItems().length, 1);
  });
});

test("Routing runtime fails closed when retained Workspaces occupy every global slot", async () => {
  await withTopicStore(async (threadStore) => {
    for (const [index, slot] of Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
      const identity = Threads.createTelegramWorkspaceBindingIdentity(`/retained/${index}`);
      assert.ok(identity);
      threadStore.upsertWorkspaceBinding({
        ...identity,
        target: { chatId: 100, threadId: 100 + index },
        slot,
        updatedAtMs: index + 1,
      });
    }
    await threadStore.persist();
    const apiCalls: unknown[] = [];
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("blocked"), {
      cwd: "/repo",
    });

    assert.deepEqual(threadStore.list(), []);
    assert.equal(threadStore.listWorkspaceBindings().length, 26);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.deepEqual(apiCalls, []);
    assert.equal(events.includes(
      "reply:No Telegram instance slot is available. Automatic reclamation is disabled for safety.",
    ), true);
  });
});

test("Routing runtime invalidates a proven-stale slotless leader at full capacity", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 2,
      instanceId: "leader-a",
    });
    for (const [index, slot] of Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
      const identity = Threads.createTelegramWorkspaceBindingIdentity(`/retained/${index}`);
      assert.ok(identity);
      threadStore.upsertWorkspaceBinding({
        ...identity,
        target: { chatId: 100, threadId: 100 + index },
        slot,
        updatedAtMs: index + 1,
      });
    }
    await threadStore.persist();
    const apiCalls: string[] = [];
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method) => {
        apiCalls.push(method);
        throw new Error(
          "Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found",
        );
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("blocked"), { cwd: "/repo" });

    assert.equal(threadStore.getByProfileKey("cwd:/repo"), undefined);
    assert.equal(threadStore.listSyncObservations().some((observation) =>
      observation.target.chatId === 100 && observation.target.threadId === 7 &&
      observation.syncStatus === "deleted",
    ), true);
    assert.deepEqual(apiCalls, ["sendChatAction"]);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(events.includes(
      "reply:No Telegram instance slot is available. Automatic reclamation is disabled for safety.",
    ), true);
  });
});

test("Routing runtime assigns internal baked name without visibly renaming unnamed leader startup topic", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "old-leader" },
      target: { chatId: 100, threadId: 9 },
      status: "starting",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "A",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("test"), {
      cwd: "/repo",
    });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(record?.status, "active");
    assert.equal(record?.slot, "A");
    assert.equal(record?.threadName, "Anchor");
    assert.deepEqual(apiCalls, []);
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Anchor] test",
    );
  });
});

test("Routing runtime restores stale leader thread identity internally without visible rename", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "old-leader" },
      target: { chatId: 100, threadId: 9 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "old-leader",
      slot: "A",
      threadName: "Axial",
    });
    threadStore.markStaleByTarget(
      { chatId: 100, threadId: 9 },
      "deleted",
      "manual close",
    );
    await threadStore.persist();
    const { routeRuntime } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("test"), {
      cwd: "/repo",
    });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(record?.slot, "A");
    assert.equal(record?.threadName, "Axial");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
    assert.deepEqual(apiCalls, []);
  });
});

test("Routing runtime assigns internal baked name when restoring unnamed stale prior leader", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "old-leader" },
      target: { chatId: 100, threadId: 9 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "old-leader",
      slot: "A",
    });
    threadStore.markStaleByTarget(
      { chatId: 100, threadId: 9 },
      "deleted",
      "manual close",
    );
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("test"), {
      cwd: "/repo",
    });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(record?.slot, "A");
    assert.equal(record?.threadName, "Anchor");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
    assert.deepEqual(apiCalls, []);
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Anchor] test",
    );
  });
});

for (const role of ["local", "follower"] as const)
for (const [kind, text] of [["forward", "a forwarded prompt"], ["forward", "/status"], ["text", "ordinary prompt"]] as const)
test(`Native private ${kind} stays in its addressed Thread after interception (${role}): ${text}`, async () => {
  await withTopicStore(async threadStore => {
    const target = { chatId: 100, threadId: 42 };
    threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", instanceId: "leader-a", slot: "A",
      threadName: "Axial", createdAtMs: 1, updatedAtMs: 1 });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({ threadStore,
      callApi: async () => assert.fail("An addressed prompt needs no routing tab") });
    const recipient = role === "local" ? routeRuntime : createRouteHarness({
      threadStore, getTargetOwnership: address => {
        assert.deepEqual(address, target); return rerouteFollowerOwnership("follower-b");
      },
      foreignOwnedUpdateForwarder: { async forwardMessage({ message, ctx }) {
        assert.equal((message as TestMessage).message_thread_id, target.threadId);
        await routeRuntime.handleUpdate({ message: message as TestMessage }, ctx);
        return acceptedForeignUpdateSettlement();
      } },
    }).routeRuntime;
    const source = { ...unboundTopicUpdate(text), update_id: 501 };
    if (kind === "forward") source.message!.forward_origin = { type: "user", sender_user: { id: 88, username: "alice" } };
    const handle = Updates.createTelegramUpdateAdmissionHandle<typeof source, TestContext>({
      registry: { version: 1, add: () => () => {}, async dispatch(value) {
        const observed = (value as typeof source).message!;
        if (text !== "/status") delete observed.message_thread_id;
        return "pass";
      } }, defaultHandle: recipient.handleUpdate,
    });
    await handle(source, { cwd: "/repo" }, new AbortController().signal);
    const [turn] = telegramQueueStore.getQueuedItems();
    assert.equal(turn?.kind, "prompt");
    assert.deepEqual(turn.target, target);
    assert.deepEqual(turn.sourceMessageIds, [source.message!.message_id]);
    assert.equal(turn.content[0]?.type === "text" && turn.content[0].text,
      kind === "forward" ? `[telegram|thread:Axial]\n\n[forward|from:alice] ${text}` : `[telegram|thread:Axial] ${text}`);
  });
});

test("Routing runtime serves an active leader topic locally", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
      threadName: "Axial",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("second"), {
      cwd: "/repo",
    });

    assert.deepEqual(apiCalls, []);
    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(typeof record?.rerouteConfirmedAtMs, "number");
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Axial] second",
    );
  });
});

for (const fault of ["current", "response", "canonical", "local", "context", "unreadable", "capture-loss", "capture-port", "ended-dialog", "post-observation-context", "post-observation-local"] as const) {
  test(`Routing name-dialog delivery carries independent authenticated recipient authority (${fault})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      const binding = { ...Threads.createTelegramWorkspaceBindingIdentity("/repo", 0, "dialog-session")!,
        target, slot: "A", threadName: "Anchor", updatedAtMs: 1 };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor",
        owner: { kind: "leader", instanceId: "leader-a", cwd: "/repo" } });
      threadStore.upsertWorkspaceBinding(binding); await threadStore.persist();
      let context: unknown = ctx, sends = 0, captures = 0;
      let loseOnOperatorRead = false;
      const ownership: number[] = [], capturedGuards: Array<(() => void) | undefined> = [];
      const entered = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
      const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
      globalThis.fetch = async () => {
        sends++; entered.resolve(); await response.promise;
        if (fault === "response") context = { ...ctx };
        return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }));
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:dialog", recordRuntimeEvent() {} });
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: text => [{ text: String(text) }, { text: "dialog-tail" }],
        sendMessage: direct.sendMessage, editMessage: direct.editMessageText, sendRichMessage: direct.sendRichMessage,
        recordOwnership: ({ messageId }) => { ownership.push(messageId); },
      });
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        sendInteractiveMessage: async (...args) => {
          capturedGuards.push((args[4] as { assertAuthority?: () => void } | undefined)?.assertAuthority);
          return rendered.sendInteractiveMessage(...args);
        },
        configStore: { get: () => ({}), getAllowedUserId() {
          if (loseOnOperatorRead) {
            loseOnOperatorRead = false;
            if (fault === "post-observation-context") context = { ...ctx };
            else threadStore.upsertWorkspaceBinding({ ...binding, inactiveSinceMs: 2 });
          }
          return 100;
        }, persistAllowedUserId: async () => true, persist: async () => {} },
      });
      const capture = () => {
        captures++;
        const recipient = Threads.createTelegramWorkspaceThreadRenameRecipient({ store: threadStore,
          instanceId: "leader-a", target, assertAuthority() {}, getAuthority: () => ({ context,
            sessionId: "dialog-session", sessionGeneration: 1, cwd: "/repo", botToken: "123:dialog",
            operatorUserId: 100, leaderEpoch: 1, ownsDirectDelivery: true, followerRegistered: false,
            localTarget: target, localSlot: "A" }) });
        if (fault === "capture-loss") context = { ...ctx };
        return recipient.assertAuthority;
      };
      Object.assign(routingDeps, { captureThreadNameRecipientAuthority: capture });
      const message = unboundTopicUpdate("/name"); message.message!.from!.id = 100;
      const opening = routeRuntime.handleUpdate(message, ctx);
      try {
        if (fault === "capture-loss") {
          response.resolve(); await opening;
          assert.equal(sends, 0, "Capture-time loss cannot issue dialog delivery"); return;
        }
        await entered.promise;
        if (fault === "context") context = { ...ctx };
        if (fault === "local") threadStore.upsertWorkspaceBinding({ ...binding, inactiveSinceMs: 2 });
        if (fault === "canonical") {
          const file = JSON.parse(await readFile(path, "utf8")); file.workspaceBindings[0].inactiveSinceMs = 2;
          await writeFile(path, JSON.stringify(file));
        }
        if (fault === "unreadable") await writeFile(path, "broken");
        if (fault === "capture-port") Object.assign(routingDeps, { captureThreadNameRecipientAuthority: () => undefined });
        response.resolve();
        const settled = await Promise.allSettled([opening]);
        assert.equal(captures, 1);
        assert.equal(typeof capturedGuards[0], "function", "Routing must forward independent authority into rendered/direct delivery");
        const current = fault === "current" || fault === "ended-dialog" || fault.startsWith("post-observation-");
        assert.equal(settled[0].status, current ? "fulfilled" : "rejected");
        assert.equal(sends, current ? 2 : 1, "Loss after first response cannot send the second chunk");
        assert.deepEqual(ownership, current ? [99, 99] : [], "Lost recipients publish no ownership");
        if (fault.startsWith("post-observation-")) {
          loseOnOperatorRead = true;
          assert.throws(capturedGuards[0]!, /recipient authority/, "Routing observations cannot return a stale recipient grant");
        }
        if (fault === "ended-dialog") {
          await routeRuntime.handleUpdate({ callback_query: { id: "end-dialog", from: { id: 100, is_bot: false },
            data: "thread-name:cancel", message: { message_id: 99, message_thread_id: 42,
              chat: { id: 100, type: "private" } } } }, ctx);
          assert.doesNotThrow(capturedGuards[0]!, "Independent guard must not borrow an ended dialog handle");
          context = { ...ctx }; assert.throws(capturedGuards[0]!, /recipient authority/);
        }
      } finally {
        response.resolve(); await opening.catch(() => {}); globalThis.fetch = originalFetch;
        if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
      }
    });
  });
}

for (const operation of ["rename", "reset"] as const) {
  for (const fault of ["current", "effect-loss", "effect-successor", "reply-loss", "reply-expiry", "reply-successor", "failed-loss", "validation-loss", "ownership-loss"] as const) {
    test(`Routing name-input propagates independent recipient through ${operation} (${fault})`, async () => {
      await withTopicStore(async threadStore => {
        const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
        const binding = { ...Threads.createTelegramWorkspaceBindingIdentity("/repo", 0, "dialog-session")!,
          target, slot: "A", threadName: "Anchor", updatedAtMs: 1 };
        threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
          updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor",
          owner: { kind: "leader", instanceId: "leader-a", cwd: "/repo" } });
        threadStore.upsertWorkspaceBinding(binding); await threadStore.persist();
        let context: unknown = ctx, now = Date.now(), calls = 0, sends = 0, dialogs = 0;
        const start = now, originalNow = Date.now, originalFetch = globalThis.fetch;
        const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
        delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
        Date.now = () => now;
        const effectEntered = Promise.withResolvers<void>(), effect = Promise.withResolvers<void>();
        const replyEntered = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
        let ownerGuard: (() => void) | undefined, replyGuard: (() => void) | undefined;
        const ownership: number[] = [], deliveries: Promise<unknown>[] = [];
        globalThis.fetch = async () => {
          sends++; replyEntered.resolve(); await reply.promise;
          return new Response(JSON.stringify({ ok: true, result: { message_id: 200 + sends } }));
        };
        const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:input", recordRuntimeEvent() {} });
        const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
          renderTelegramMessage: text => [{ text: String(text) }, { text: "result-tail" }],
          sendMessage: direct.sendMessage, editMessage: direct.editMessageText, sendRichMessage: direct.sendRichMessage,
          recordOwnership: ({ messageId }) => { ownership.push(messageId); if (fault === "ownership-loss") context = { ...ctx }; },
        });
        const run = async (address: Queue.TelegramQueueTarget, options?: { assertAuthority?: () => void }) => {
          assert.deepEqual(address, target); calls++; ownerGuard = options?.assertAuthority;
          effectEntered.resolve(); await effect.promise;
          ownerGuard?.();
          return { ok: fault !== "failed-loss", threadName: "Navigator" };
        };
        const { routeRuntime, routingDeps, telegramQueueStore } = createRouteHarness({ threadStore,
          sendInteractiveMessage: async () => ++dialogs === 1 ? 99 : 101,
          validateThreadName: () => fault === "validation-loss" ? "Invalid name" : undefined,
          renameCurrentThread: (address, _name, options) => run(address, options),
          resetCurrentThreadName: run,
          configStore: { get: () => ({}), getAllowedUserId: () => 100,
            persistAllowedUserId: async () => true, persist: async () => {} },
        });
        const update = (text: string) => { const value = unboundTopicUpdate(text); value.message!.from!.id = 100; return value; };
        Object.assign(routingDeps, { captureThreadNameRecipientAuthority: () =>
          Threads.createTelegramWorkspaceThreadRenameRecipient({ store: threadStore, instanceId: "leader-a", target,
            assertAuthority() {}, getAuthority: () => ({ context, sessionId: "dialog-session", sessionGeneration: 1,
              cwd: "/repo", botToken: "123:input", operatorUserId: 100, leaderEpoch: 1, ownsDirectDelivery: true,
              followerRegistered: false, localTarget: target, localSlot: "A" }) }).assertAuthority });
        routingDeps.sendTextReply = (chatId, anchor, text, options) => {
          replyGuard = options?.assertAuthority;
          const pending = rendered.sendTextReply(chatId, anchor, text, options);
          deliveries.push(pending); void pending.catch(() => {});
          return pending;
        };
        let input: Promise<unknown> | undefined;
        try {
          await routeRuntime.handleUpdate(update("/name"), ctx);
          input = routeRuntime.handleUpdate(update(operation === "reset" && fault !== "validation-loss" ? "A" : "Navigator"), ctx);
          void input.catch(() => {});
          if (fault !== "validation-loss") {
            await effectEntered.promise;
            assert.equal(typeof ownerGuard, "function", "Exact input ownership must fence the actual rename/reset port");
            if (fault === "effect-loss") context = { ...ctx };
            if (fault === "effect-successor") await routeRuntime.handleUpdate(update("/name"), ctx);
            if (fault.startsWith("effect-")) {
              assert.throws(ownerGuard!, /authority/);
              effect.resolve(); await Promise.allSettled([input]);
              assert.equal(sends, 0); assert.equal(calls, 1); return;
            }
            effect.resolve();
          }
          await replyEntered.promise;
          assert.equal(typeof replyGuard, "function", "Validation, failure and detached success must reach rendered/direct API fences");
          if (!["failed-loss", "validation-loss"].includes(fault)) await input;
          if (fault === "reply-expiry") now = start + 6 * 60_000;
          if (fault === "reply-successor") await routeRuntime.handleUpdate(update("/name"), ctx);
          if (fault === "reply-loss" || fault === "failed-loss" || fault === "validation-loss") context = { ...ctx };
          const lost = fault.endsWith("loss");
          if (lost && fault !== "ownership-loss") assert.throws(replyGuard!, /authority/);
          else assert.doesNotThrow(replyGuard!, "Recipient effect authority must outlive input finish/expiry/replacement");
          reply.resolve();
          const results = await Promise.allSettled(deliveries); await Promise.allSettled([input]);
          assert.equal(results[0].status, lost ? "rejected" : "fulfilled");
          assert.equal(sends, lost ? 1 : 2, "Lost recipients cannot issue later chunks or retry");
          assert.equal(ownership.length, fault === "ownership-loss" ? 1 : lost ? 0 : 2);
          assert.equal(telegramQueueStore.getQueuedItems().length, 0, "Handled name input cannot become a prompt");
          if (!lost) { context = { ...ctx }; assert.throws(replyGuard!, /authority/); }
        } finally {
          effect.resolve(); reply.resolve(); if (input) await Promise.allSettled([input]);
          await Promise.allSettled(deliveries); Date.now = originalNow; globalThis.fetch = originalFetch;
          if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
        }
      });
    });
  }
}

for (const action of ["reset", "cancel"] as const) {
  for (const fault of ["current", "owner-loss", "edit-loss", "answer-loss", "edit-successor", "edit-expiry", "answer-port", "query-mutation", "failed-reset", "post-recipient-port"] as const) {
    if (action === "cancel" && (fault === "owner-loss" || fault === "failed-reset")) continue;
    test(`Routing name-callback forwards independent recipient through ${action} (${fault})`, async () => {
      await withTopicStore(async threadStore => {
        const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
        const binding = { ...Threads.createTelegramWorkspaceBindingIdentity("/repo", 0, "dialog-session")!,
          target, slot: "A", threadName: "Anchor", updatedAtMs: 1 };
        threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
          updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor",
          owner: { kind: "leader", instanceId: "leader-a", cwd: "/repo" } });
        threadStore.upsertWorkspaceBinding(binding); await threadStore.persist();
        let context: unknown = ctx, now = Date.now(), dialogs = 0, resets = 0;
        let revokeOnRecipientRead: (() => void) | undefined;
        const start = now, originalNow = Date.now, originalFetch = globalThis.fetch;
        const family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
        delete process.env.PI_TELEGRAM_NETWORK_FAMILY; Date.now = () => now;
        const entered = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
        let ownerGuard: (() => void) | undefined, editGuard: (() => void) | undefined, answerGuard: (() => void) | undefined;
        const requests: Array<{ method: string; body: Record<string, unknown> }> = [], ownership: number[] = [];
        globalThis.fetch = async (input, init) => {
          const method = String(input).split("/").at(-1)!;
          requests.push({ method, body: JSON.parse(String(init?.body)) });
          const held = fault === "owner-loss" ? false : fault === "answer-loss" || fault === "failed-reset"
            ? method === "answerCallbackQuery" : method === "editMessageText";
          if (held) { entered.resolve(); await response.promise; }
          return new Response(JSON.stringify({ ok: true, result: method === "answerCallbackQuery" ? true : { message_id: 99 } }));
        };
        const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:callback", recordRuntimeEvent() {} });
        const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
          renderTelegramMessage: text => [{ text: String(text) }], sendMessage: direct.sendMessage,
          editMessage: direct.editMessageText, sendRichMessage: direct.sendRichMessage,
          recordOwnership: ({ messageId }) => { ownership.push(messageId); },
        });
        const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
          sendInteractiveMessage: async () => ++dialogs === 1 ? 99 : 101,
          configStore: { get: () => ({}), getAllowedUserId() {
            const revoke = revokeOnRecipientRead; revokeOnRecipientRead = undefined; revoke?.(); return 100;
          }, persistAllowedUserId: async () => true, persist: async () => {} },
          async resetCurrentThreadName(address, options) {
            resets++; assert.deepEqual(address, target); ownerGuard = options?.assertAuthority;
            if (fault === "owner-loss") { entered.resolve(); await response.promise; }
            ownerGuard?.(); return { ok: fault !== "failed-reset", threadName: "A" };
          },
          editInteractiveMessage(...args) { editGuard = args[5]?.assertAuthority; return rendered.editInteractiveMessage(...args); },
        });
        routingDeps.answerCallbackQuery = (...args) => { answerGuard = args[2]?.assertAuthority; return direct.answerCallbackQuery(...args); };
        Object.assign(routingDeps, { captureThreadNameRecipientAuthority: () =>
          Threads.createTelegramWorkspaceThreadRenameRecipient({ store: threadStore, instanceId: "leader-a", target,
            assertAuthority() {}, getAuthority: () => ({ context, sessionId: "dialog-session", sessionGeneration: 1,
              cwd: "/repo", botToken: "123:callback", operatorUserId: 100, leaderEpoch: 1, ownsDirectDelivery: true,
              followerRegistered: false, localTarget: target, localSlot: "A" }) }).assertAuthority });
        const update = () => { const value = unboundTopicUpdate("/name"); value.message!.from!.id = 100; return value; };
        const query = { id: "callback-exact", from: { id: 100, is_bot: false }, data: `thread-name:${action}`,
          message: { message_id: 99, message_thread_id: 42, chat: { id: 100, type: "private" as const } } };
        let pending: Promise<unknown> | undefined;
        try {
          await routeRuntime.handleUpdate(update(), ctx);
          pending = routeRuntime.handleUpdate({ callback_query: query }, ctx); void pending.catch(() => {});
          await entered.promise;
          if (fault === "owner-loss") {
            assert.equal(typeof ownerGuard, "function", "Reset must forward exact input authority into the owner");
            context = { ...ctx }; assert.throws(ownerGuard!, /authority/);
          } else {
            const heldGuard = fault === "answer-loss" || fault === "failed-reset" ? answerGuard : editGuard;
            assert.equal(typeof heldGuard, "function", "Callback effect must reach actual API with independent recipient authority");
            if (fault === "edit-successor") await routeRuntime.handleUpdate(update(), ctx);
            if (fault === "edit-expiry") now = start + 6 * 60_000;
            if (fault === "answer-port") routingDeps.answerCallbackQuery = async () => { throw new Error("Replacement called"); };
            if (fault === "post-recipient-port") {
              const edit = routingDeps.editInteractiveMessage;
              let arm = true;
              Object.defineProperty(routingDeps, "editInteractiveMessage", { configurable: true, get() {
                if (arm) { arm = false; revokeOnRecipientRead = () => {
                  routingDeps.answerCallbackQuery = async () => { throw new Error("Replacement called"); };
                }; }
                return edit;
              } });
            }
            if (fault === "query-mutation") { query.id = "changed"; query.message.message_id = 88; query.message.message_thread_id = 88; }
            if (fault === "edit-loss" || fault === "answer-loss") context = { ...ctx };
            if (fault.endsWith("loss") || fault === "answer-port" || fault === "post-recipient-port") assert.throws(heldGuard!, /authority/);
            else assert.doesNotThrow(heldGuard!, "Detached recipient authority never borrows an ended/expired/replaced input");
          }
          response.resolve(); await Promise.allSettled([pending]);
          assert.equal(resets, action === "reset" ? 1 : 0);
          const edited = requests.filter(value => value.method === "editMessageText");
          const answered = requests.filter(value => value.method === "answerCallbackQuery");
          assert.equal(edited.length, fault === "owner-loss" || fault === "failed-reset" ? 0 : 1);
          assert.equal(ownership.length, fault === "owner-loss" || fault === "failed-reset" || fault === "edit-loss" || fault === "answer-port" || fault === "post-recipient-port" ? 0 : 1);
          const suppressAnswer = ["owner-loss", "edit-loss", "answer-port", "post-recipient-port"].includes(fault) ||
            action === "reset" && ["edit-successor", "edit-expiry"].includes(fault);
          assert.equal(answered.length, suppressAnswer ? 0 : 1, "Issued/unknown effects never replay");
          if (edited.length) assert.equal(edited[0].body.message_id, 99);
          if (answered.length) assert.equal(answered[0].body.callback_query_id, "callback-exact");
          if (fault === "failed-reset") assert.ok(answered[0].body.text?.toString().includes("reset failed"));
          if (editGuard && !["edit-loss", "answer-loss", "answer-port", "post-recipient-port"].includes(fault)) assert.doesNotThrow(editGuard);
        } finally {
          response.resolve(); if (pending) await Promise.allSettled([pending]); Date.now = originalNow; globalThis.fetch = originalFetch;
          if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
        }
      });
    });
  }
}

for (const command of ["/status", "  /STATUS@sample_bot  ", "/name", "/input_probe sample", "/input_template sample", "/unknown_input sample"])
test(`Routing Input command precedence preserves the ordinary command path (${command.trim()})`, async () => {
  await withTopicStore(async (threadStore, path) => {
    const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
    threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1, updatedAtMs: 1,
      instanceId: "leader-a", slot: "A", threadName: "Anchor" });
    await threadStore.persist();
    const templatePath = join(dirname(path), "input-template.md");
    await writeFile(templatePath, "Template body: $ARGUMENTS");
    const renamed: string[] = [], extensionArgs: string[] = [], headings: string[] = [];
    const unregister = Commands.registerTelegramCommand({ name: "input_probe", async handler({ args, reply }) {
      extensionArgs.push(args); await reply("Extension command handled.");
    }, selected: { prepare() { assert.fail("Ordinary command interleaving cannot select a prepared command"); } } });
    const { routeRuntime, events, telegramQueueStore } = createRouteHarness({ threadStore,
      getCommands: () => [{ name: "input_template", source: "prompt", sourceInfo: { path: templatePath } }],
      sendInteractiveMessage: async (_chatId, text) => { headings.push(text); return 98 + headings.length; },
      renameCurrentThread: async (_target, name) => { renamed.push(name); return { ok: true, threadName: name }; },
    });
    try {
      await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
      assert.equal(headings.length, 1);
      await routeRuntime.handleUpdate(unboundTopicUpdate(command), ctx);
      assert.deepEqual(renamed, [], "A command must never be submitted to the Name consumer");
      if (command.trim().toLowerCase().startsWith("/status")) assert.equal(events.includes("status-menu"), true);
      if (command === "/input_probe sample") {
        assert.deepEqual(extensionArgs, ["sample"]); assert.ok(events.includes("reply:Extension command handled."));
      } else assert.deepEqual(extensionArgs, []);
      assert.equal(headings.length, command === "/name" ? 2 : 1, "Repeat /name opens a fresh input; other commands do not cancel it");
      const queued = telegramQueueStore.getQueuedItems();
      const queuesPrompt = command === "/input_template sample";
      assert.equal(queued.length, queuesPrompt ? 1 : 0, "An unknown command answers the catalogue instead of reaching the model");
      if (command === "/unknown_input sample")
        assert.ok(events.some((event) => event.startsWith("reply:<b>❓ Unknown command /unknown_input.</b>")));
      if (queuesPrompt) {
        assert.equal(queued[0]!.kind, "prompt");
        assert.equal(queued[0]!.historyText, "Template body: sample");
      }
      await routeRuntime.handleUpdate(unboundTopicUpdate("Navigator"), ctx);
      assert.deepEqual(renamed, ["Navigator"], "The command path does not silently terminate the active input");
      assert.equal(telegramQueueStore.getQueuedItems().length, queued.length, "The next name stays outside model admission");
    } finally { unregister(); }
  });
});

for (const name of ["/", "  AC/DC  "])
test(`Routing Input command precedence preserves non-command names (${name.trim()})`, async () => {
  await withTopicStore(async threadStore => {
    threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 }, status: "active",
      createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
    await threadStore.persist();
    const renamed: string[] = [];
    const { routeRuntime, telegramQueueStore } = createRouteHarness({ threadStore,
      renameCurrentThread: async (_target, text) => { renamed.push(text); return { ok: true, threadName: text }; },
    });
    await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), { cwd: "/repo" });
    await routeRuntime.handleUpdate(unboundTopicUpdate(name), { cwd: "/repo" });
    assert.deepEqual(renamed, [name.trim()]);
    assert.equal(telegramQueueStore.getQueuedItems().length, 0);
  });
});

test("Routing consumes the exact-target name dialog without agent dispatch", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "leader-a",
      slot: "A",
      threadName: "Anchor",
    });
    threadStore.upsertWorkspaceBinding({
      ...Threads.createTelegramWorkspaceBindingIdentity("/repo")!,
      target: { chatId: 100, threadId: 42 },
      slot: "A",
      threadName: "Anchor",
      updatedAtMs: 1,
    });
    await threadStore.persist();
    const renamed: string[] = [];
    const editedDialogs: string[] = [];
    let resets = 0;
    const { routeRuntime, events, telegramQueueStore } = createRouteHarness({
      editInteractiveMessage: async (_chatId, _messageId, text) => {
        editedDialogs.push(text);
      },
      threadStore,
      validateThreadName: (name) => name === "bad" ? "Invalid name." : undefined,
      renameCurrentThread: async (target, name) => {
        renamed.push(name);
        threadStore.renameByTarget(target, name);
        return { ok: true, threadName: name };
      },
      resetCurrentThreadName: async () => {
        resets++;
        return { ok: true, threadName: "A" };
      },
    });
    await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), { cwd: "/repo" });
    assert.equal(events.some((event) => event.includes("<b>🏷️ Send a Thread name using printable ASCII.</b>")), true);
    assert.equal(events.some((event) => event.includes('"inline_keyboard":[[{"text":"❌ Cancel","callback_data":"thread-name:cancel"}]]')), true);
    assert.equal(events.some((event) => event.includes("Enter name")), false);
    assert.equal(events.some((event) => event.includes("Reset to automatic")), false);
    await routeRuntime.handleUpdate(unboundTopicUpdate("Navigator"), { cwd: "/repo" });
    assert.deepEqual(renamed, ["Navigator"]);
    assert.equal(telegramQueueStore.getQueuedItems().length, 0);
    const beforeSecondDialog = events.length;
    await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), { cwd: "/repo" });
    const secondDialogEvents = events.slice(beforeSecondDialog);
    assert.equal(secondDialogEvents.some((event) => event.includes("<b>🏷️ Send a new Thread name using printable ASCII, or reset to automatic.</b>")), true);
    assert.equal(
      secondDialogEvents.some((event) => event.includes("Reset to automatic")),
      true,
    );
    assert.equal(
      secondDialogEvents.some((event) => event.includes(
        '"inline_keyboard":[[{"text":"↩️ Reset to automatic","callback_data":"thread-name:reset"}],[{"text":"❌ Cancel","callback_data":"thread-name:cancel"}]]',
      )),
      true,
    );
    await routeRuntime.handleUpdate(unboundTopicUpdate("A"), { cwd: "/repo" });
    assert.equal(resets, 1);
    threadStore.renameByTarget({ chatId: 100, threadId: 42 }, "Navigator");
    await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), { cwd: "/repo" });
    await routeRuntime.handleUpdate({ callback_query: {
      id: "name-reset", from: { id: 7, is_bot: false }, data: "thread-name:reset",
      message: { message_id: 99, message_thread_id: 42,
        chat: { id: 100, type: "private" } },
    } }, { cwd: "/repo" });
    assert.equal(resets, 2);
    await routeRuntime.handleUpdate({ callback_query: {
      id: "name-reset-duplicate", from: { id: 7, is_bot: false },
      data: "thread-name:reset",
      message: { message_id: 99, message_thread_id: 42,
        chat: { id: 100, type: "private" } },
    } }, { cwd: "/repo" });
    assert.equal(resets, 2);
    await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), { cwd: "/repo" });
    await routeRuntime.handleUpdate({ callback_query: {
      id: "name-cancel", from: { id: 7, is_bot: false },
      data: "thread-name:cancel",
      message: { message_id: 99, message_thread_id: 42,
        chat: { id: 100, type: "private" } },
    } }, { cwd: "/repo" });
    assert.equal(editedDialogs.includes("<b>✖ Rename cancelled.</b>"), true);
    assert.equal(
      editedDialogs.some((text) => /Returning|Starting/u.test(text)),
      false,
    );
    await routeRuntime.handleUpdate(unboundTopicUpdate("ordinary prompt"), { cwd: "/repo" });
    assert.equal(renamed.includes("ordinary prompt"), false);
  });
});

for (const fault of ["current", "generation", "context", "operator", "epoch", "journal", "expired", "invalid-id", "missing-id", "rejected", "replacement", "replacement-rejected", "pending-input", "target-mutation", "pre-send-loss", "send-port", "generation-port", "context-port", "operator-port", "store-port", "instance", "observation-error", "post-observation-generation-loss", "post-observation-port-loss"] as const) {
  test(`Routing prepares exact name-dialog delivery before awaiting its result (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      const state = { generation: 1, context: true, operator: 7, epoch: 1, journal: "dialog-journal", observationError: false };
      let revokeOnObservation: (() => void) | undefined;
      const ctx = { cwd: "/repo" }, entered = Promise.withResolvers<void>();
      const delivered = Promise.withResolvers<number | undefined>();
      const renamed: string[] = [], sentTargets: unknown[] = [];
      let sends = 0;
      const originalNow = Date.now, start = originalNow();
      let now = start;
      if (fault === "expired") Date.now = () => now;
      const store = fault === "pre-send-loss" ? { ...threadStore, listWorkspaceBindings() {
        state.generation++;
        return threadStore.listWorkspaceBindings();
      } } : threadStore;
      const { routeRuntime, routingDeps, telegramQueueStore } = createRouteHarness({ threadStore: store,
        configStore: { get: () => ({}), getAllowedUserId() {
          if (state.observationError) throw new Error("Owner observation unavailable");
          const revoke = revokeOnObservation;
          revokeOnObservation = undefined;
          revoke?.();
          return state.operator;
        },
          persistAllowedUserId: async () => true, persist: async () => {} },
        getSessionGeneration: () => state.generation, isContextActive: () => state.context,
        getCurrentLeaderEpoch: () => state.epoch, getAdmissionJournalBinding: () => state.journal,
        async sendInteractiveMessage(chatId, _text, _mode, _markup, options) {
          sends++;
          sentTargets.push({ chatId, target: { ...options?.target } });
          if (sends > 1) return 101;
          if (fault === "target-mutation" && options?.target) options.target.threadId = 99;
          entered.resolve();
          return delivered.promise;
        },
        async renameCurrentThread(_target, name) { renamed.push(name); return { ok: true, threadName: name }; },
      });
      const originalSend = routingDeps.sendInteractiveMessage;
      const opening = routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
      if (fault === "pre-send-loss") {
        delivered.resolve(99);
        await opening;
        assert.equal(sends, 0, "Loss during title/control preparation refuses send issuance");
        return;
      }
      await entered.promise;
      try {
        if (fault === "generation") state.generation++;
        if (fault === "context") state.context = false;
        if (fault === "operator") state.operator = 8;
        if (fault === "epoch") state.epoch++;
        if (fault === "journal") state.journal = "replacement-journal";
        if (fault === "send-port") routingDeps.sendInteractiveMessage = async () => { throw new Error("Replacement send was called"); };
        if (fault === "generation-port") routingDeps.getSessionGeneration = () => state.generation;
        if (fault === "context-port") routingDeps.isContextActive = () => true;
        if (fault === "operator-port") routingDeps.configStore.getAllowedUserId = () => 7;
        if (fault === "store-port") routingDeps.threadStore = { ...threadStore };
        if (fault === "instance") routingDeps.getCurrentInstanceId = () => "leader-b";
        if (fault === "observation-error") state.observationError = true;
        if (fault === "post-observation-generation-loss") revokeOnObservation = () => { state.generation++; };
        if (fault === "post-observation-port-loss") revokeOnObservation = () => {
          routingDeps.sendInteractiveMessage = async () => { throw new Error("Replacement send was called"); };
        };
        if (fault === "expired") now = start + 6 * 60_000;
        if (fault === "replacement" || fault === "replacement-rejected") {
          await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        }
        if (fault === "pending-input") {
          await routeRuntime.handleUpdate(unboundTopicUpdate("BeforeDelivery"), ctx);
          assert.deepEqual(renamed, [], "Pending delivery cannot consume name input");
        }
        if (fault === "rejected" || fault === "replacement-rejected") delivered.reject(new Error("Delivery outcome unknown"));
        else delivered.resolve(fault === "invalid-id" ? 0 : fault === "missing-id" ? undefined : 99);
        if (fault === "rejected" || fault === "replacement-rejected") await assert.rejects(opening, /Delivery outcome unknown/);
        else await opening;
        // Restore values only after publication had to observe the loss; no old handle may revive.
        state.context = true; state.operator = 7;
        state.observationError = false;
        if (fault === "post-observation-generation-loss") state.generation = 1;
        if (fault === "post-observation-port-loss") routingDeps.sendInteractiveMessage = originalSend;
        if (fault === "replacement" || fault === "replacement-rejected") {
          await routeRuntime.handleUpdate({ callback_query: { id: "obsolete-dialog", from: { id: 7, is_bot: false },
            data: "thread-name:cancel", message: { message_id: 99, message_thread_id: 42,
              chat: { id: 100, type: "private" } } } }, ctx);
          assert.equal(sends, 2, "Late old delivery never sends again or erases its successor");
        }
        await routeRuntime.handleUpdate(unboundTopicUpdate("Navigator"), ctx);
        const current = ["current", "replacement", "replacement-rejected", "pending-input", "target-mutation"].includes(fault);
        assert.deepEqual(renamed, current ? ["Navigator"] : []);
        assert.deepEqual(sentTargets[0], { chatId: 100, target });
        assert.equal(telegramQueueStore.getQueuedItems().some(item => item.kind === "prompt" && item.historyText.includes("Navigator")), !current);
      } finally { Date.now = originalNow; delivered.resolve(99); await opening.catch(() => {}); }
    });
  });
}

for (const operation of ["rename", "reset"] as const) {
  for (const fault of ["current", "failed", "replacement-success", "replacement-failure", "replacement-error", "generation", "expired", "rename-port", "reset-port", "reply-port", "target-mutation", "input-mutation"] as const) {
    test(`Routing retains exact name-input lifetime across ${operation} (${fault})`, async () => {
      await withTopicStore(async threadStore => {
        const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
        threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
          updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
        const originalNow = Date.now, start = originalNow();
        let now = start, generation = 1, calls = 0, sends = 0;
        Date.now = () => now;
        const entered = Promise.withResolvers<void>();
        const effect = Promise.withResolvers<{ ok: boolean; threadName?: string; message?: string }>();
        const effectTargets: unknown[] = [], replies: unknown[] = [];
        const run = async (address: Queue.TelegramQueueTarget) => {
          calls++;
          effectTargets.push({ ...address });
          if (fault === "target-mutation") address.threadId = 99;
          if (calls > 1) return { ok: true, threadName: "Successor" };
          entered.resolve();
          return effect.promise;
        };
        const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
          getSessionGeneration: () => generation,
          sendInteractiveMessage: async () => ++sends === 1 ? 99 : 101,
          renameCurrentThread: run, resetCurrentThreadName: run });
        routingDeps.sendTextReply = async (chatId, messageId, text, options) => {
          replies.push({ chatId, messageId, text, target: { ...options?.target } });
        };
        try {
          await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
          const update = unboundTopicUpdate(operation === "rename" ? "Navigator" : "A");
          const input = routeRuntime.handleUpdate(update, ctx);
          await entered.promise;
          if (fault === "input-mutation") { update.message!.message_id = 88; update.message!.message_thread_id = 99; }
          if (fault.startsWith("replacement")) await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
          if (fault === "generation") generation++;
          if (fault === "expired") now = start + 6 * 60_000;
          if (fault === "rename-port") routingDeps.renameCurrentThread = async () => { throw new Error("Replacement rename called"); };
          if (fault === "reset-port") routingDeps.resetCurrentThreadName = async () => { throw new Error("Replacement reset called"); };
          if (fault === "reply-port") routingDeps.sendTextReply = async () => { replies.push("replacement reply"); };
          if (fault === "replacement-error") effect.reject(new Error("Issued result unknown"));
          else effect.resolve({ ok: !["failed", "replacement-failure"].includes(fault), threadName: "Navigator", message: "Effect result" });
          if (fault === "replacement-error") await assert.rejects(input, /Issued result unknown/);
          else await input;
          const current = ["current", "failed", "target-mutation", "input-mutation"].includes(fault);
          assert.equal(replies.length, current ? 1 : 0, "Only the exact still-current consumer may deliver its result");
          assert.deepEqual(effectTargets[0], target);
          if (fault === "target-mutation") assert.deepEqual((replies[0] as { target: unknown }).target, target);
          if (fault === "input-mutation") assert.deepEqual(replies[0], {
            chatId: 100, messageId: 11, text: Commands.formatTelegramInformationHeading("✅", "Effect result"), target,
          }, "The fixed original reply anchor must survive awaited input mutation");
          if (fault.startsWith("replacement")) {
            await routeRuntime.handleUpdate({ callback_query: { id: "old-cancel", from: { id: 7, is_bot: false },
              data: "thread-name:cancel", message: { message_id: 99, message_thread_id: 42,
                chat: { id: 100, type: "private" } } } }, ctx);
            await routeRuntime.handleUpdate(unboundTopicUpdate("Successor"), ctx);
            assert.equal(calls, 2, "Old success, failure or finalizer must preserve the successor message/entry");
          }
          if (fault === "failed") {
            now = start + 6 * 60_000;
            await routeRuntime.handleUpdate(unboundTopicUpdate("AfterDeadline"), ctx);
            assert.equal(calls, 1, "Failed effects must reopen with the original deadline, not a fresh TTL");
          }
        } finally { Date.now = originalNow; effect.resolve({ ok: false }); }
      });
    });
  }
}

for (const fault of ["current", "replacement", "expiry", "reply-error"] as const) {
  test(`Routing reopens failed name input only after its exact reply lifetime (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      const originalNow = Date.now, start = originalNow();
      let now = start, calls = 0, sends = 0, replies = 0;
      Date.now = () => now;
      const entered = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>();
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        sendInteractiveMessage: async () => ++sends === 1 ? 99 : 101,
        renameCurrentThread: async () => ({ ok: ++calls > 1, threadName: "Successor" }) });
      routingDeps.sendTextReply = async () => {
        if (++replies === 1) { entered.resolve(); await delivery.promise; }
      };
      try {
        await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        const input = routeRuntime.handleUpdate(unboundTopicUpdate("Navigator"), ctx);
        await entered.promise;
        if (fault === "replacement") await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        if (fault === "expiry") now = start + 6 * 60_000;
        if (fault === "reply-error") delivery.reject(new Error("Reply failed"));
        else delivery.resolve();
        if (fault === "reply-error") await assert.rejects(input, /Reply failed/);
        else await input;
        if (fault === "replacement") await routeRuntime.handleUpdate({ callback_query: {
          id: "old-cancel", from: { id: 7, is_bot: false }, data: "thread-name:cancel",
          message: { message_id: 99, message_thread_id: 42, chat: { id: 100, type: "private" } },
        } }, ctx);
        await routeRuntime.handleUpdate(unboundTopicUpdate("Successor"), ctx);
        assert.equal(calls, fault === "expiry" ? 1 : 2);
      } finally { Date.now = originalNow; delivery.resolve(); }
    });
  });
}

for (const fault of ["invalid", "validation-generation", "validation-port", "validation-reply-port"] as const) {
  test(`Routing captures name-input ports before validation (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      let generation = 1, calls = 0, replies = 0;
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        getSessionGeneration: () => generation,
        validateThreadName() {
          if (fault === "validation-generation") generation++;
          if (fault === "validation-port") routingDeps.renameCurrentThread = async () => { calls++; return { ok: true }; };
          if (fault === "validation-reply-port") routingDeps.sendTextReply = async () => { replies++; };
          return "Invalid name";
        }, renameCurrentThread: async () => { calls++; return { ok: true }; } });
      routingDeps.sendTextReply = async () => { replies++; };
      await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
      await routeRuntime.handleUpdate(unboundTopicUpdate("bad"), ctx);
      assert.equal(calls, 0);
      assert.equal(replies, fault === "invalid" ? 1 : 0);
      if (fault === "invalid") {
        routingDeps.validateThreadName = () => undefined;
        await routeRuntime.handleUpdate(unboundTopicUpdate("Navigator"), ctx);
        assert.equal(calls, 1, "Invalid input leaves the same dialog available");
      }
    });
  });
}

for (const fault of ["current", "failed", "replacement-success", "replacement-failure", "replacement-error", "generation", "expiry", "reset-port", "edit-port", "answer-port", "target-mutation", "query-mutation"] as const) {
  test(`Routing retains exact name-reset callback lifetime (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      const originalNow = Date.now, start = originalNow();
      let now = start, generation = 1, resets = 0, sends = 0, renames = 0;
      Date.now = () => now;
      const entered = Promise.withResolvers<void>();
      const effect = Promise.withResolvers<{ ok: boolean; threadName?: string; message?: string }>();
      const edits: unknown[] = [], answers: unknown[] = [], targets: unknown[] = [];
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        getSessionGeneration: () => generation,
        sendInteractiveMessage: async () => ++sends === 1 ? 99 : 101,
        renameCurrentThread: async () => { renames++; return { ok: true }; },
        resetCurrentThreadName: async address => {
          resets++; targets.push({ ...address });
          if (fault === "target-mutation") address.threadId = 88;
          entered.resolve(); return effect.promise;
        }, editInteractiveMessage: async (chatId, messageId, text) => { edits.push({ chatId, messageId, text }); } });
      routingDeps.answerCallbackQuery = async (id, text) => { answers.push({ id, text }); };
      const query = { id: "reset-exact", from: { id: 7, is_bot: false }, data: "thread-name:reset",
        message: { message_id: 99, message_thread_id: 42, chat: { id: 100, type: "private" as const } } };
      try {
        await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        const pending = routeRuntime.handleUpdate({ callback_query: query }, ctx);
        await entered.promise;
        if (fault.startsWith("replacement")) await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        if (fault === "generation") generation++;
        if (fault === "expiry") now = start + 6 * 60_000;
        if (fault === "failed") now = start + 4 * 60_000;
        if (fault === "reset-port") routingDeps.resetCurrentThreadName = async () => { throw new Error("Replacement reset called"); };
        if (fault === "edit-port") routingDeps.editInteractiveMessage = async () => { edits.push("replacement edit"); };
        if (fault === "answer-port") routingDeps.answerCallbackQuery = async () => { answers.push("replacement answer"); };
        if (fault === "query-mutation") { query.id = "mutated"; query.message.message_id = 88; query.message.message_thread_id = 88; }
        if (fault === "replacement-error") effect.reject(new Error("Reset result unknown"));
        else effect.resolve({ ok: !["failed", "replacement-failure"].includes(fault), threadName: "A" });
        await pending;
        const current = ["current", "failed", "target-mutation", "query-mutation"].includes(fault);
        assert.equal(edits.length, current && fault !== "failed" ? 1 : 0);
        assert.equal(answers.length, current ? 1 : 0, "Stale results cannot answer through old or replacement ports");
        assert.deepEqual(targets, [target]);
        if (fault === "query-mutation") assert.deepEqual(answers, [{ id: "reset-exact", text: undefined }]);
        if (edits.length) assert.deepEqual(edits[0], { chatId: 100, messageId: 99,
          text: Commands.formatTelegramAutomaticThreadDisplayNameRestoredHeading("A") });
        if (fault.startsWith("replacement")) {
          await routeRuntime.handleUpdate({ callback_query: { ...query, id: "old-cancel", data: "thread-name:cancel" } }, ctx);
          await routeRuntime.handleUpdate(unboundTopicUpdate("Successor"), ctx);
          assert.equal(renames, 1, "Stale finalization/reopening must preserve successor message identity");
        }
        if (fault === "failed") {
          now = start + 6 * 60_000;
          await routeRuntime.handleUpdate(unboundTopicUpdate("AfterDeadline"), ctx);
          assert.equal(renames, 0, "A failed callback cannot renew the original deadline");
        }
        assert.equal(resets, 1);
      } finally { Date.now = originalNow; effect.resolve({ ok: false }); }
    });
  });
}

for (const fault of ["generation", "edit-port"] as const) {
  test(`Routing rechecks name-reset callback lifetime after result formatting (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      let generation = 1, edits = 0, answers = 0;
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        getSessionGeneration: () => generation,
        resetCurrentThreadName: async () => ({ ok: true, get message() {
          if (fault === "generation") generation++;
          else routingDeps.editInteractiveMessage = async () => { edits++; };
          return "Reset result";
        } }), editInteractiveMessage: async () => { edits++; } });
      routingDeps.answerCallbackQuery = async () => { answers++; };
      await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
      await routeRuntime.handleUpdate({ callback_query: { id: "format-reset", from: { id: 7, is_bot: false },
        data: "thread-name:reset", message: { message_id: 99, message_thread_id: 42,
          chat: { id: 100, type: "private" } } } }, ctx);
      assert.equal(edits, 0, "Result observations cannot lend stale edit authority");
      assert.equal(answers, 0);
    });
  });
}

for (const phase of ["edit", "answer", "success-answer"] as const) {
  for (const fault of ["current", "replacement", "expiry", "port", "error"] as const) {
    test(`Routing fences name-reset callback ${phase} settlement (${fault})`, async () => {
      await withTopicStore(async threadStore => {
        const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
        threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
          updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
        const originalNow = Date.now, start = originalNow();
        let now = start, sends = 0, resets = 0, renames = 0, editCalls = 0, answerCalls = 0;
        Date.now = () => now;
        const entered = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>();
        const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
          sendInteractiveMessage: async () => ++sends === 1 ? 99 : 101,
          renameCurrentThread: async () => { renames++; return { ok: true }; },
          resetCurrentThreadName: async () => { resets++; return { ok: phase !== "answer", threadName: "A" }; },
          editInteractiveMessage: async () => {
            editCalls++; if (phase === "edit" && editCalls === 1) { entered.resolve(); await delivery.promise; }
          } });
        routingDeps.answerCallbackQuery = async () => {
          answerCalls++; if (phase !== "edit" && answerCalls === 1) { entered.resolve(); await delivery.promise; }
        };
        try {
          await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
          const pending = routeRuntime.handleUpdate({ callback_query: { id: "held-reset", from: { id: 7, is_bot: false },
            data: "thread-name:reset", message: { message_id: 99, message_thread_id: 42,
              chat: { id: 100, type: "private" } } } }, ctx);
          const settled = pending.then(() => undefined, error => error as Error);
          await entered.promise;
          if (fault === "replacement") await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
          if (fault === "expiry") now = start + 6 * 60_000;
          if (fault === "port") routingDeps.answerCallbackQuery = async () => { answerCalls += 100; };
          if (fault === "error") delivery.reject(new Error("Callback delivery failed"));
          else delivery.resolve();
          const error = await settled;
          assert.equal(!!error, phase === "answer" && fault === "error");
          assert.equal(answerCalls, phase === "success-answer" && fault === "error" ? 2 :
            phase !== "edit" || fault === "current" || fault === "error" ? 1 : 0);
          if (fault === "replacement") await routeRuntime.handleUpdate({ callback_query: { id: "old-cancel",
            from: { id: 7, is_bot: false }, data: "thread-name:cancel", message: { message_id: 99,
              message_thread_id: 42, chat: { id: 100, type: "private" } } } }, ctx);
          await routeRuntime.handleUpdate(unboundTopicUpdate("Successor"), ctx);
          assert.equal(renames, fault === "replacement" || fault === "error" || (phase === "answer" && fault === "current") ? 1 : 0);
          assert.equal(resets, 1, "No automatic reset replay during settlement");
        } finally { Date.now = originalNow; delivery.resolve(); }
      });
    });
  }
}

for (const fault of ["current", "replacement", "error", "answer-port", "query-mutation", "answer-error", "held-answer-replacement"] as const) {
  test(`Routing terminalizes exact name-cancel before detached delivery (${fault})`, async () => {
    await withTopicStore(async threadStore => {
      const target = { chatId: 100, threadId: 42 }, ctx = { cwd: "/repo" };
      threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1,
        updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Anchor" });
      let sends = 0, renames = 0;
      const entered = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>();
      const answers: unknown[] = [];
      const { routeRuntime, routingDeps } = createRouteHarness({ threadStore,
        sendInteractiveMessage: async () => ++sends === 1 ? 99 : 101,
        renameCurrentThread: async () => { renames++; return { ok: true }; },
        resetCurrentThreadName: async () => { throw new Error("Cancel must not reset"); },
        editInteractiveMessage: async () => {
          if (fault !== "held-answer-replacement") { entered.resolve(); await delivery.promise; }
        } });
      routingDeps.answerCallbackQuery = async (id, text) => {
        answers.push({ id, text });
        if (fault === "answer-error") throw new Error("Cancel answer failed");
        if (fault === "held-answer-replacement") { entered.resolve(); await delivery.promise; }
      };
      const query = { id: "cancel-exact", from: { id: 7, is_bot: false }, data: "thread-name:cancel",
        message: { message_id: 99, message_thread_id: 42, chat: { id: 100, type: "private" as const } } };
      try {
        await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        const pending = routeRuntime.handleUpdate({ callback_query: query }, ctx);
        const settled = pending.then(() => undefined, error => error as Error);
        await entered.promise;
        if (fault === "replacement" || fault === "held-answer-replacement") await routeRuntime.handleUpdate(unboundTopicUpdate("/name"), ctx);
        if (fault === "answer-port") routingDeps.answerCallbackQuery = async () => { answers.push("replacement"); };
        if (fault === "query-mutation") query.id = "mutated";
        if (fault === "error") delivery.reject(new Error("Cancel delivery failed"));
        else delivery.resolve();
        assert.equal(!!await settled, fault === "error" || fault === "answer-error");
        assert.deepEqual(answers, fault === "error" || fault === "answer-port" ? [] : [{ id: "cancel-exact", text: undefined }]);
        await routeRuntime.handleUpdate(unboundTopicUpdate("Successor"), ctx);
        assert.equal(renames, fault === "replacement" || fault === "held-answer-replacement" ? 1 : 0,
          "Cancel delivery cannot reopen input or erase successors");
      } finally { delivery.resolve(); }
    });
  });
}

test("Routing runtime falls back to baked name for non-identity topic thread names", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "O",
      threadName: "Follower",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("fallback"), {
      cwd: "/repo",
    });

    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Orbit] fallback",
    );
  });
});

test("Routing runtime preserves active follower topics when the follower is not connected", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    const replyModes: Array<"HTML" | undefined> = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    threadStore.upsert({
      profileKey: "manual:follower-b",
      owner: { kind: "manual-follower", instanceId: "follower-b" },
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1100,
      updatedAtMs: 1100,
      instanceId: "follower-b",
      slot: "B",
      threadName: "Beacon",
    });
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
      observeTextReply: (_text, options) => {
        replyModes.push(options?.parseMode);
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("for follower"), {
      cwd: "/repo",
    });

    assert.equal(
      threadStore.getByProfileKey("manual:follower-b")?.status,
      "active",
    );
    assert.deepEqual(apiCalls, []);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(
      events.includes(
        "reply:Instance Beacon is not currently registered with the Telegram bus. This thread is preserved; retry shortly. If it does not recover, run <code>/telegram-connect</code> in that Pi instance.",
      ),
      true,
    );
    assert.deepEqual(replyModes, ["HTML"]);
  });
});

test("Routing runtime does not claim an unknown unbound thread while another thread is live", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "D",
      threadName: "Dune",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      getLiveThreadTargets: () => [{ chatId: 100, threadId: 7 }],
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("stray follower text"), {
      cwd: "/repo",
    });

    assert.deepEqual(
      threadStore.getByProfileKey("cwd:/repo")?.target,
      { chatId: 100, threadId: 7 },
    );
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(events.some((event) => event.startsWith("interactive:")), true);
  });
});

test("Routing runtime prefers local thread label over stale shared store binding", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "D",
      threadName: "Dune",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      instanceId: "follower-b",
      getLocalThreadLabelForTarget: (target) =>
        target.chatId === 100 && target.threadId === 42 ? "Juno" : undefined,
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("for follower"), {
      cwd: "/repo",
    });

    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Juno] for follower",
    );
  });
});

for (const bound of [false, true]) for (const media of [false, true]) {
  test(`All routing without temporary-tab authority retains its durable source (bound=${bound}, media=${media})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      threadStore.setBotState({ threadMode: "enabled", updatedAtMs: Date.now() });
      if (bound) threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 }, status: "active",
        createdAtMs: 1000, updatedAtMs: 1000, instanceId: "leader-a", slot: "A" });
      await threadStore.persist();
      const { events, routeRuntime, telegramQueueStore } = createRouteHarness({ threadStore });
      const update = { update_id: 123, message: { message_id: 12, chat: { id: 100, type: "private" as const }, from: { id: 7, is_bot: false },
        ...(media ? { voice: { file_id: "voice", duration: 1 } } : { text: "/status" }) } };
      const journal = Journal.createTelegramUpdateJournalStore({ path: `${path}.inbox`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:All-input-only" }) });
      journal.appendBatch([update]);
      let failed!: () => void;
      const failure = new Promise<void>(resolve => { failed = resolve; });
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<typeof update, TestContext>({ journal, hasAuthority: () => true,
        defaultHandle: (input, ctx) => routeRuntime.handleUpdate(input, ctx), recordRuntimeEvent(_kind, _error, details) { if (details?.disposition === "retry-wait") failed(); } });
      try {
        worker.start({ cwd: "/repo" }); await failure;
        const [entry] = journal.read().entries;
        assert.equal(entry?.state, "retry-wait"); assert.deepEqual(entry?.update, update);
        assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
        assert.equal(events.some(event => event.startsWith("reply:") || event.startsWith("interactive:") || event === "status-menu"), false);
      } finally { await worker.stop(); }
    });
  });
}

test("Unroutable All input reports a local hold instead of failing silently", async () => {
  await fixture(async (f) => {
    f.threads.setBotState({ threadMode: "enabled", updatedAtMs: 1000 });
    await f.threads.persist();
    const journalOptions = {
      path: `${f.path}.held-inbox`,
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({
        botToken: "123:held-input",
      }),
    };
    const journal = Journal.createTelegramUpdateJournalStore(journalOptions);
    const bindingKey = Journal.createTelegramUpdateJournalBindingKey(journalOptions);
    const calls: string[] = [];
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore: f.threads,
      instanceId: "leader",
      getWorkspaceRestoreStore: () => f.store,
      getAdmissionJournalBinding: () => bindingKey,
      getSessionGeneration: () => 1,
      getCurrentLeaderEpoch: () => "epoch",
      isContextActive: () => true,
      async runWorkspaceOperation(_input, operation) {
        return operation();
      },
      async callApi(method: string) {
        calls.push(method);
        // A commit-unknown creation is never retried, so the input must stay visible instead of silent.
        if (method === "createForumTopic")
          throw new Error(
            "Telegram API createForumTopic may have committed before transport failed.",
          );
        return {} as never;
      },
    });
    const update = {
      update_id: 4242,
      message: {
        message_id: 12,
        chat: { id: 7, type: "private" },
        from: { id: 7, is_bot: false },
        text: "forwarded background",
        forward_origin: { type: "user", sender_user: { id: 5, is_bot: false } },
      },
    };
    journal.appendBatch([update]);
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<
      typeof update,
      TestContext
    >({
      journal,
      hasAuthority: () => true,
      defaultHandle: (input, ctx) =>
        routeRuntime.handleUpdate(input as never, ctx),
    });
    try {
      worker.start({ cwd: "/repo" });
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        !events.some((event) => event.startsWith("notice:Telegram input held"))
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        calls.filter((method) => method === "createForumTopic").length,
        1,
        `An unknown creation is attempted exactly once (calls: ${JSON.stringify(calls)})`,
      );
      const held = events.find((event) => event.startsWith("notice:Telegram input held"));
      assert.ok(held, `expected a local hold notice, got ${JSON.stringify(events)}`);
      assert.match(held!, /Telegram input held/u);
      assert.match(held!, /1 message/u);
      assert.match(held!, /\(forwarded\)/u);
      assert.deepEqual(
        telegramQueueStore.getQueuedItems(),
        [],
        "Nothing may be dispatched without a routing Thread",
      );
      assert.equal(
        events.some((event) => event.startsWith("reply:")),
        false,
        "Threaded Mode never writes a fallback answer into All",
      );
    } finally {
      await worker.stop();
    }
  });
});

test("Routing runtime refuses threadless prompts in multi-instance thread mode", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
    });

    await assert.rejects(routeRuntime.handleUpdate(
      { message: { message_id: 12, chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "threadless prompt" } },
      { cwd: "/repo" }), /All is input-only/);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(events.some((event) => event.startsWith("reply:")), false);
  });
});

test("Routing runtime never degrades a stale Thread into All output", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        throw new Error(
          "Telegram API sendChatAction failed: Bad Request: message thread not found",
        );
      },
    });

    await assert.rejects(routeRuntime.handleUpdate(
      { message: { message_id: 12, chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "classic prompt" } },
      { cwd: "/repo" }), /All is input-only/);

    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 42, action: "typing" },
      },
    ]);
    assert.notEqual(threadStore.getBotState().threadMode, "disabled");
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
  });
});

test("Routing runtime assigns guest-mode prompts to the current transport leader", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
  });

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-1",
        chat: { type: "supergroup", title: "Guest Room" } as never,
        from: { id: 7, is_bot: false, username: "guest" } as TestUser & {
          username: string;
        },
        text: "guest question",
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(queued?.kind, "prompt");
  assert.equal(
    queued?.kind === "prompt" ? queued.guestQueryId : undefined,
    "guest-1",
  );
  assert.equal(queued?.kind === "prompt" ? queued.chatId : undefined, 0);
  assert.equal(
    queued?.kind === "prompt" ? queued.target : undefined,
    undefined,
  );
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    `[telegram|guest:Guest Room] guest question\n\n${TELEGRAM_GUEST_TURN_NOTE}`,
  );
});

test("Guest-mode media keeps its caption as the prompt text", async () => {
  const downloads: string[] = [];
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    async downloadFile(_fileId, fileName, source) { downloads.push(`${fileName}:${source?.scope}`); return `/tmp/${fileName}`; } });
  await routeRuntime.handleUpdate({ guest_message: { guest_query_id: "guest-photo", message_id: 5,
    chat: { type: "supergroup", title: "Guest Room" } as never,
    from: { id: 7, is_bot: false, username: "guest" } as TestUser & { username: string },
    caption: "what is this meme about?",
    photo: [{ file_id: "photo", file_unique_id: "photo", width: 1, height: 1 }] } as never }, { cwd: "/repo" });
  const queued = telegramQueueStore.getQueuedItems()[0];
  const prompt = queued?.kind === "prompt" && queued.content[0]?.type === "text" ? queued.content[0].text : "";
  assert.deepEqual(downloads, ["photo-5.jpg:guest"], "a guest source never inherits the bot-chat scope");
  assert.match(prompt, /^\[telegram\|guest:Guest Room\] what is this meme about\?/);
  const owner = { id: 7, username: "owner" }, bot = { id: 9, is_bot: true, username: "k1awbot" };
  assert.equal(Routing.resolveTelegramGuestFileScope({ chatType: "private", chat: { id: 42, username: "peer" }, from: owner, ownerUserId: 7 }), "peer");
  assert.equal(Routing.resolveTelegramGuestFileScope({ chatType: "private", chat: { id: 42 }, from: bot, ownerUserId: 7 }), "42");
  assert.equal(Routing.resolveTelegramGuestFileScope({ chatType: "supergroup", chat: { id: -1001234, title: "Room" }, from: owner, ownerUserId: 7 }), "1001234");
});

test("Routing runtime answers guest-mode queries early with the globe ACK and starts the placeholder", async () => {
  const acks: Array<{
    guestQueryId: string;
    text: string;
    options?: { parseMode?: "HTML" };
  }> = [];
  const starts: string[] = [];
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    answerGuestQueryForInlineMessage: async (guestQueryId, text, options) => {
      acks.push({ guestQueryId, text, options });
      return "inline-1";
    },
    startGuestPlaceholder: (inlineMessageId) => {
      starts.push(inlineMessageId);
    },
  });

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-1",
        chat: { type: "supergroup", title: "Guest Room" } as never,
        from: { id: 7, is_bot: false, username: "guest" } as TestUser & {
          username: string;
        },
        text: "guest question",
      },
    },
    { cwd: "/repo" },
  );

  assert.deepEqual(acks, [
    {
      guestQueryId: "guest-1",
      text: "<b>🌎 Working on it.</b>",
      options: { parseMode: "HTML" },
    },
  ]);
  assert.deepEqual(starts, ["inline-1"]);
  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(queued?.kind, "prompt");
  assert.equal(
    queued?.kind === "prompt" ? queued.guestInlineMessageId : undefined,
    "inline-1",
  );
});

test("Routing runtime keeps the guest-mode turn when the guest ACK fails", async () => {
  const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
    answerGuestQueryForInlineMessage: async () => {
      throw new Error("query is too old");
    },
  });

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-1",
        chat: { type: "supergroup", title: "Guest Room" } as never,
        from: { id: 7, is_bot: false, username: "guest" } as TestUser & {
          username: string;
        },
        text: "guest question",
      },
    },
    { cwd: "/repo" },
  );

  assert.equal(
    events.includes("event:guest:Error: query is too old"),
    true,
  );
  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(queued?.kind, "prompt");
  assert.equal(
    queued?.kind === "prompt" ? queued.guestInlineMessageId : undefined,
    undefined,
  );
});

test("Routing runtime labels private guest-mode prompts with dm metadata", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({});

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-dm-1",
        chat: { id: 99, type: "private", username: "guest" } as never,
        from: { id: 7, is_bot: false, username: "llblab" } as TestUser & {
          username: string;
        },
        text: "private guest question",
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    `[telegram|guest:guest] private guest question\n\n${TELEGRAM_GUEST_TURN_NOTE}`,
  );
});

test("Routing runtime labels owner-authored private guest turns with the remote chat peer", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({});

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-dm-owner-1",
        chat: {
          id: 99,
          type: "private",
          username: "counterparty",
          first_name: "Remote",
        } as never,
        from: { id: 7, is_bot: false, username: "llblab" } as TestUser & {
          username: string;
        },
        text: "@k1awbot attach something",
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    `[telegram|guest:counterparty] @k1awbot attach something\n\n${TELEGRAM_GUEST_TURN_NOTE}`,
  );
});

test("Guest peer resolver never labels the paired owner and uses stable fallbacks", () => {
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      from: { id: 99, username: "remote" },
      ownerUserId: 7,
    }),
    "remote",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      chat: { id: 99, username: "renamedremote" },
      from: { id: 840585, username: "profileowner" },
      ownerUserId: 840585,
    }),
    "renamedremote",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      chat: { id: 99, first_name: "Maria", last_name: "Example" },
      from: { id: 7, username: "llblab" },
      ownerUserId: 7,
    }),
    "Maria Example",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      chat: { id: 99 },
      from: { id: 7, username: "llblab" },
      ownerUserId: 7,
    }),
    "99",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      chat: { id: 99, username: "remote" },
      from: { id: 7, username: "llblab" },
      ownerUserId: 7,
    }),
    "remote",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      from: { id: 7, username: "llblab" },
      replyFrom: { id: 99, is_bot: false, username: "remote" },
      ownerUserId: 7,
    }),
    "remote",
  );
  assert.equal(
    Routing.resolveTelegramGuestPromptPeer({
      chatType: "private",
      chat: { id: 7, username: "llblab" },
      from: { id: 7, username: "llblab" },
      replyFrom: { id: 123, is_bot: true, username: "k1awbot" },
      ownerUserId: 7,
    }),
    undefined,
  );
});

test("Routing runtime separates private guest identity from replied peer metadata", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({});

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-dm-reply-1",
        chat: {
          id: 98,
          type: "private",
          username: "counterparty",
        } as never,
        from: { id: 7, is_bot: false, username: "llblab" } as TestUser & {
          username: string;
        },
        text: "@k1awbot test",
        reply_to_message: {
          message_id: 22,
          chat: { id: 7, type: "private" },
          from: {
            id: 99,
            is_bot: false,
            username: "quotedparty",
          } as TestUser & {
            username: string;
          },
          photo: [{ file_id: "photo", file_unique_id: "photo-u", width: 1, height: 1 }],
        } as TestMessage,
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    [
      "[telegram|guest:counterparty] @k1awbot test",
      "",
      "[reply|from:quotedparty]",
      "",
      "[attachments|from:quotedparty] /tmp",
      "- /photo-22.jpg",
      "",
      TELEGRAM_GUEST_TURN_NOTE,
    ].join("\n"),
  );
});

test("Routing runtime keeps replied voice transcription inside Guest Mode reply context", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({
    processInbound: async (files, rawText) => ({
      rawText,
      promptFiles: files,
      handlerOutputs: files.some((file) => file.kind === "voice")
        ? ["guest replied voice transcript"]
        : [],
      handledFiles: [],
    }),
  });

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-dm-voice-reply-1",
        chat: { id: 98, type: "private", username: "counterparty" } as never,
        from: { id: 7, is_bot: false, username: "llblab" } as TestUser & {
          username: string;
        },
        text: "@k1awbot respond",
        reply_to_message: {
          message_id: 22,
          chat: { id: 7, type: "private" },
          from: {
            id: 99,
            is_bot: false,
            username: "quotedparty",
          } as TestUser & { username: string },
          voice: { file_id: "voice", mime_type: "audio/ogg" },
        } as never,
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    [
      "[telegram|guest:counterparty] @k1awbot respond",
      "",
      "[reply|from:quotedparty]",
      "",
      "[attachments|from:quotedparty] /tmp",
      "- /voice-22.ogg",
      "",
      "[outputs|from:quotedparty]",
      "- guest replied voice transcript",
      "",
      TELEGRAM_GUEST_TURN_NOTE,
    ].join("\n"),
  );
});

test("Routing runtime keeps private guest identity when replying to the bot", async () => {
  const { routeRuntime, telegramQueueStore } = createRouteHarness({});

  await routeRuntime.handleUpdate(
    {
      guest_message: {
        guest_query_id: "guest-dm-bot-reply-1",
        chat: {
          id: 99,
          type: "private",
          username: "counterparty",
        } as never,
        from: { id: 7, is_bot: false, username: "llblab" } as TestUser & {
          username: string;
        },
        text: "@k1awbot follow up",
        reply_to_message: {
          message_id: 23,
          chat: { id: 99, type: "private" },
          from: { id: 123, is_bot: true, username: "k1awbot" } as TestUser & {
            username: string;
          },
          text: "Bot answer",
        } as TestMessage,
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    [
      "[telegram|guest:counterparty] @k1awbot follow up",
      "",
      "[reply|from:k1awbot] Bot answer",
      "",
      TELEGRAM_GUEST_TURN_NOTE,
    ].join("\n"),
  );
});

test("Routing runtime preserves follower target and marks generated prompt buttons selected", async () => {
  const selectedMarkups: unknown[] = [];
  const { buttonActionStore, events, routeRuntime, telegramQueueStore } =
    createRouteHarness({
      editMessageReplyMarkup: async (chatId, messageId, replyMarkup) => {
        selectedMarkups.push({ chatId, messageId, replyMarkup });
      },
      getLocalThreadLabelForTarget: ({ threadId }) =>
        threadId === 55 ? "Nimbus" : undefined,
    });
  const callbackData = buttonActionStore.register({
    text: "Continue",
    prompt: "Continue from button",
  });

  await routeRuntime.handleUpdate(
    {
      callback_query: {
        id: "callback-1",
        from: { id: 7, is_bot: false },
        data: callbackData,
        message: {
          message_id: 44,
          message_thread_id: 55,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          reply_markup: {
            inline_keyboard: [
              [{ text: "Approve", callback_data: callbackData }],
            ],
          },
        },
      },
    },
    { cwd: "/repo" },
  );

  const queued = telegramQueueStore.getQueuedItems()[0];
  assert.equal(queued?.kind, "prompt");
  assert.deepEqual(queued?.kind === "prompt" ? queued.target : undefined, {
    chatId: 100,
    threadId: 55,
  });
  assert.equal(
    queued?.kind === "prompt" ? queued.replyToMessageId : undefined,
    44,
  );
  assert.equal(
    queued?.kind === "prompt" && queued.content[0]?.type === "text"
      ? queued.content[0].text
      : "",
    "[telegram|thread:Nimbus] Continue from button",
  );
  assert.equal(events.includes("dispatch"), true);
  assert.deepEqual(selectedMarkups, [
    {
      chatId: 100,
      messageId: 44,
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "Approve",
              disabled: {},
              style: "primary",
            },
          ],
        ],
      },
    },
  ]);
});

for (const failure of [false, true])
test(`Routing multiselect uses guarded native edits and admits one final contextual turn (failed-edit=${failure})`, async () => {
  let edits = 0;
  const { buttonActionStore, events, routeRuntime, telegramQueueStore } = createRouteHarness({
    editMessageReplyMarkup: async (chatId, messageId, next, options) => {
      assert.equal(chatId, 100); assert.equal(messageId, 44);
      assert.equal(typeof options?.assertLocalAuthority, "function");
      options!.assertLocalAuthority!();
      edits++;
      if (failure) throw new Error("Unknown selection edit");
      markup = next;
      options!.assertLocalAuthority!();
    },
    getLocalThreadLabelForTarget: () => "Nimbus",
  });
  let markup = planTelegramButtonReply('<!-- telegram_choice {"question":"Two","choices":["A","B","C"],"select":2} -->',
    { registerAction: buttonActionStore.register }).replyMarkup!;
  const click = (index: number, sender = 7) => routeRuntime.handleUpdate({
    callback_query: { id: `multi-${edits}-${index}`, from: { id: sender, is_bot: false },
      data: markup.inline_keyboard[index]![0]!.callback_data,
      message: { message_id: 44, message_thread_id: 55, chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false }, reply_markup: markup } },
  }, { cwd: "/repo" });
  await click(0, 8);
  assert.equal(edits, 0, "Unpaired input cannot consume the control");
  if (failure) await assert.rejects(click(0), /Unknown selection edit/u); else await click(0);
  assert.equal(edits, 1);
  assert.equal(telegramQueueStore.getQueuedItems().length, 0);
  await click(1);
  const queued = telegramQueueStore.getQueuedItems();
  assert.equal(queued.length, failure ? 0 : 1);
  if (!failure) {
    assert.equal(queued[0]!.kind, "prompt");
    assert.deepEqual(queued[0]!.target, { chatId: 100, threadId: 55 });
    assert.equal(queued[0]!.replyToMessageId, 44);
    assert.equal(queued[0]!.kind === "prompt" && queued[0]!.historyText, '{"question":"Two","answer":["A","B"]}');
    assert.equal(events.filter(event => event === "dispatch").length, 1);
  }
});

for (const rendering of ["rich", "html"] as const) for (const failure of [false, true])
test(`Routing wizard edits in original mode/target and admits only its aggregate (rendering=${rendering}, failed-edit=${failure})`, async () => {
  let markup: NonNullable<ReturnType<typeof planTelegramButtonReply>["replyMarkup"]>, textEdits = 0, keyboardEdits = 0;
  const { buttonActionStore, routeRuntime, telegramQueueStore, events } = createRouteHarness({
    getLocalThreadLabelForTarget: () => "Nimbus",
    editMessageReplyMarkup: async (_chat, _id, next, options) => {
      options!.assertLocalAuthority!(); keyboardEdits++; markup = next;
    },
    editSelectionMessage: async (chatId, messageId, markdown, mode, next, options) => {
      assert.equal(chatId, 100); assert.equal(messageId, 44); assert.equal(mode, rendering);
      assert.match(markdown, /Second\?/u); assert.doesNotMatch(markdown, /First\?/u);
      options.assertLocalAuthority!(); textEdits++;
      if (failure) throw new Error("Unknown wizard edit");
      markup = next; options.assertLocalAuthority!();
    },
  });
  const plan = planTelegramButtonReply('Intro.<!-- telegram_choice [{"question":"First?","choices":["A"]},{"question":"Second?","choices":["B"]}] -->Tail.',
    { registerAction: buttonActionStore.register, rendering });
  markup = plan.replyMarkup!;
  const firstKeys = structuredClone(markup);
  const click = (data: string | undefined) => routeRuntime.handleUpdate({
    callback_query: { id: `wizard-${textEdits}-${keyboardEdits}`, from: { id: 7, is_bot: false }, data,
      message: { message_id: 44, message_thread_id: 55, chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false }, reply_markup: markup } },
  }, { cwd: "/repo" });
  const first = click(markup.inline_keyboard[0]![0]!.callback_data);
  if (failure) await assert.rejects(first, /Unknown wizard edit/u); else await first;
  assert.equal(textEdits, 1); assert.equal(telegramQueueStore.getQueuedItems().length, 0);
  await click(firstKeys.inline_keyboard[0]![0]!.callback_data);
  assert.equal(textEdits, 1);
  if (!failure) await click(markup.inline_keyboard[0]![0]!.callback_data);
  const queued = telegramQueueStore.getQueuedItems();
  assert.equal(queued.length, failure ? 0 : 1);
  assert.equal(keyboardEdits, failure ? 0 : 1);
  if (!failure) {
    assert.deepEqual(queued[0]!.target, { chatId: 100, threadId: 55 });
    assert.equal(queued[0]!.replyToMessageId, 44);
    assert.equal(queued[0]!.kind === "prompt" && queued[0]!.historyText, '[{"question":"First?","answer":"A"},{"question":"Second?","answer":"B"}]');
    assert.equal(events.filter(event => event === "dispatch").length, 1);
  }
});

for (const direct of [true, false]) for (const rendering of ["rich", "html"] as const)
test(`Routing wizard reaches native edit and final admission through guarded transport (direct=${direct}, rendering=${rendering})`, async () => {
  const bodies: Record<string, unknown>[] = [], wire: unknown[][] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.telegram\.org\/bot123:wizard-fixture\//u);
    const body = JSON.parse(String(init?.body)); bodies.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id, chat: { id: body.chat_id } } }));
  };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  try {
    const native = createTelegramBridgeApiRuntime({
      client: createTelegramApiClient(() => "123:wizard-fixture"), tempDir: "/tmp",
      maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {},
    });
    const proxy = BusLeader.createTelegramBusLeaderApiProxy({ call: native.call, callMultipart: native.callMultipart, downloadFile: native.downloadFile });
    const api = createTelegramBusAwareApiRuntime({ directRuntime: native, ownsDirect: () => direct,
      async callFollowerApi(method, args, options) {
        assertTelegramApiCallAuthority(options?.assertAuthority, false);
        const snapshot = structuredClone(args); wire.push(snapshot);
        const result = await proxy(method, snapshot);
        assertTelegramApiCallAuthority(options?.assertAuthority, true);
        return result;
      } });
    const { buttonActionStore, routeRuntime, telegramQueueStore } = createRouteHarness({
      editMessageReplyMarkup: api.editMessageReplyMarkup,
      editSelectionMessage: async (chat, message, markdown, rendering, markup, options) =>
        editTelegramSingleMarkdownMessage(chat, message, markdown, rendering, markup, { editMessage: api.editMessageText }, options),
    });
    let markup = planTelegramButtonReply('<!-- telegram_choice [{"question":"One","choices":["A"]},{"question":"Two","choices":["B"]}] -->',
      { registerAction: buttonActionStore.register, rendering }).replyMarkup!;
    const click = () => routeRuntime.handleUpdate({ callback_query: {
      id: `native-${bodies.length}`, from: { id: 7, is_bot: false }, data: markup.inline_keyboard[0]![0]!.callback_data,
      message: { message_id: 44, message_thread_id: 55, chat: { id: 100, type: "private" }, reply_markup: markup },
    } }, { cwd: "/repo" });
    await click();
    assert.equal(telegramQueueStore.getQueuedItems().length, 0); assert.equal(bodies.length, 1);
    if (rendering === "rich") assert.deepEqual(bodies[0]!.rich_message, { markdown: "**Two**\n\n2 / 2" });
    else { assert.match(String(bodies[0]!.text), /<b>Two<\/b>/u); assert.equal(bodies[0]!.parse_mode, "HTML"); assert.equal(bodies[0]!.rich_message, undefined); }
    assert.equal(bodies[0]!.chat_id, 100); assert.equal(bodies[0]!.message_id, 44);
    markup = bodies[0]!.reply_markup as typeof markup;
    await click();
    assert.equal(bodies.length, 2); assert.equal(telegramQueueStore.getQueuedItems().length, 1);
    if (!direct) for (const args of wire) assert.deepEqual(args[2], { maxAttempts: 1, retrySafety: "non-idempotent" });
  } finally { restore(); globalThis.fetch = previousFetch; }
});

test("All command age policy requires a valid source timestamp and excludes bound threads", () => {
  const now = 10_000_000;
  const date = (now - ThreadReroute.TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS) / 1000;
  assert.equal(Routing.isTelegramAllTabCommandExpired({ date }, now), true);
  assert.equal(Routing.isTelegramAllTabCommandExpired({ date }, now - 1), false);
  assert.equal(Routing.isTelegramAllTabCommandExpired({ date, message_thread_id: 42 }, now), false);
  for (const invalid of [undefined, 0, -1, NaN, Infinity, now / 1000 + 1]) {
    assert.equal(Routing.isTelegramAllTabCommandExpired({ date: invalid }, now), false);
  }
});







for (const scenario of ["expired-empty", "expired-restored", "classic", "bound"] as const) {
  test(`All command restart routing respects target and mode: ${scenario}`, async (t) => {
    const now = 10_000_000;
    t.mock.method(Date, "now", () => now);
    await withTopicStore(async (threadStore, path) => {
      threadStore.setBotState({ threadMode: scenario === "classic" ? "disabled" : "enabled", updatedAtMs: now });
      const record = {
        profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 },
        status: "active" as const, createdAtMs: now, updatedAtMs: now,
        instanceId: "leader-a", slot: "A", threadName: "Axial",
      };
      if (scenario !== "expired-empty") threadStore.upsert(record);
      await threadStore.persist();
      const update = { update_id: 123, message: {
        message_id: 12,
        date: (now - ThreadReroute.TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS) / 1000,
        ...(scenario === "bound" ? { message_thread_id: 42 } : {}),
        chat: { id: 100, type: "private" as const }, from: { id: 7, is_bot: false }, text: "/start",
      } };
      const journal = Journal.createTelegramUpdateJournalStore({
        path: `${path}.inbox`,
        botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:target-recovery" }),
      });
      journal.appendBatch([update]);
      const run = async () => {
        const harness = createRouteHarness({ threadStore });
        const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<typeof update, TestContext>({
          journal, hasAuthority: () => true,
          defaultHandle: (input, ctx) => harness.routeRuntime.handleUpdate(input, ctx),
        });
        try {
          worker.start({ cwd: "/repo" });
          await worker.waitForDrain();
          await new Promise<void>((resolve) => setImmediate(resolve));
          return harness.events;
        } finally {
          await worker.stop();
        }
      };
      const events = await run();
      assert.equal(events.includes("dispatch"), false);
      assert.equal(events.includes("status-menu"), scenario === "classic" || scenario === "bound");
      const chooserCount = events.filter((event) => event.startsWith("interactive:html:")).length;
      assert.equal(chooserCount, 0);
      assert.deepEqual(journal.read().entries.map((entry) => entry.updateId), []);
    });
  });
}



test("Unsettled unbound prompt keeps its route after later chooser pruning", async (t) => {
  let now = 10_000_000;
  t.mock.method(Date, "now", () => now);
  await withTopicStore(async (threadStore, path) => {
    threadStore.upsert({
      profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 },
      status: "active", createdAtMs: now, updatedAtMs: now,
      instanceId: "leader-a", slot: "A", threadName: "Axial",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({ threadStore });
    const update = { update_id: 123, message: {
      message_id: 12, message_thread_id: 99, date: now / 1000,
      chat: { id: 100, type: "private" as const }, from: { id: 7, is_bot: false },
      text: "retained original prompt",
    } };
    const journal = Journal.createTelegramUpdateJournalStore({
      path: `${path}.inbox`,
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:unbound-retention" }),
    });
    journal.appendBatch([update]);
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<typeof update, TestContext>({
      journal, hasAuthority: () => true,
      defaultHandle: (input, ctx) => routeRuntime.handleUpdate(input, ctx),
    });
    try {
      worker.start({ cwd: "/repo" });
      await worker.waitForDrain();
      assert.equal(journal.read().entries[0]?.state, "pending");
      assert.equal(worker.getState().deferredClaimCount, 1);
      now += 30 * 60_000 + 1;
      journal.appendBatch([{ ...update, update_id: 124,
        message: { ...update.message, message_id: 13, date: now / 1000, text: "later prompt" } }]);
      worker.signal();
      await worker.waitForDrain();
      assert.equal(worker.getState().deferredClaimCount, 2);
      assert.deepEqual(telegramQueueStore.getQueuedItems(), [], "Age is not permission to route or discard");
      const callback = { callback_query: {
        id: "original-route", from: { id: 7, is_bot: false },
        message: { message_id: 99, message_thread_id: 99, chat: { id: 100, type: "private" as const } },
        data: "reroute:1:42",
      } };
      await routeRuntime.handleUpdate(callback, { cwd: "/repo" });
      assert.equal(events.includes("answer:Routing choice expired"), false,
        "Pruning must not orphan a still-deferred durable source");
      assert.equal(telegramQueueStore.getQueuedItems().length, 1);
      assert.equal(journal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
      assert.equal(journal.read().entries.find(entry => entry.updateId === 124)?.state, "pending");
      await routeRuntime.handleUpdate(callback, { cwd: "/repo" });
      assert.equal(telegramQueueStore.getQueuedItems().length, 1, "Old button must not queue the source twice");
    } finally {
      await worker.stop();
    }
  });
});

for (const winner of ["cancellation", "selection"] as const) test(`Unbound deferred source allows only ${winner} to win the routing race`, async () => {
  await withTopicStore(async (threadStore, path) => {
    threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 },
      status: "active", createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Axial" });
    await threadStore.persist();
    let holdSelection = false;
    let entered!: () => void;
    let release!: () => void;
    const enteredSelection = new Promise<void>(resolve => { entered = resolve; });
    const pendingSelection = new Promise<void>(resolve => { release = resolve; });
    const { routeRuntime, telegramQueueStore, events } = createRouteHarness({ threadStore,
      async runWorkspaceOperation(input, operation) {
        if (holdSelection && input.operationId.startsWith("workspace-reroute:")) { entered(); await pendingSelection; }
        return operation();
      },
    });
    const update = { update_id: 123, message: { message_id: 12, message_thread_id: 99,
      chat: { id: 100, type: "private" as const }, from: { id: 7, is_bot: false }, text: "preserve this original" } };
    const options = { path: `${path}.inbox`,
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:race-fixture" }) };
    const journal = Journal.createTelegramUpdateJournalStore(options);
    let source: unknown;
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<typeof update, TestContext>({
      journal, getJournalBindingKey: () => Journal.createTelegramUpdateJournalBindingKey(options), hasAuthority: () => true,
      defaultHandle(input, ctx) { source = input.message; return routeRuntime.handleUpdate(input, ctx); },
    });
    const callback = { callback_query: { id: "choose-route", from: { id: 7, is_bot: false },
      message: { message_id: 99, message_thread_id: 99, chat: { id: 100, type: "private" as const } }, data: "reroute:1:42" } };
    const authority = { operatorAuthorityId: "owner:7", isCurrent: () => true };
    let selection: Promise<void> | undefined;
    try {
      worker.start({ cwd: "/repo" });
      await worker.waitForDrain();
      journal.appendBatch([update]);
      worker.signal();
      await worker.waitForDrain();
      assert.equal(Updates.supportsTelegramDeferredAbandonment(source, Journal.createTelegramUpdateJournalBindingKey(options)), true);
      if (winner === "cancellation") {
        const result = Updates.abandonTelegramDeferredUpdate(source, authority);
        assert.ok(result);
        await worker.waitForDrain();
        const records = threadStore.list();
        await routeRuntime.handleUpdate(callback, { cwd: "/repo" });
        assert.ok(events.includes("answer:Routing choice expired"));
        assert.deepEqual(threadStore.list(), records);
        assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
        assert.deepEqual(journal.read().entries, []);
        assert.deepEqual(JSON.parse(await readFile(result.retainedPath, "utf8")).entry.update, update);
      } else {
        holdSelection = true;
        selection = routeRuntime.handleUpdate(callback, { cwd: "/repo" });
        await enteredSelection;
        assert.equal(Updates.abandonTelegramDeferredUpdate(source, authority), undefined,
          "Selection must reserve the source before awaited Workspace admission");
        assert.equal(Updates.getTelegramUpdateExecutionFence(source)?.isCurrent(), true);
        assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
        release();
        await selection;
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(telegramQueueStore.getQueuedItems().length, 1);
        assert.equal(journal.read().entries[0]?.state, "queued");
        assert.equal(Updates.abandonTelegramDeferredUpdate(source, authority), undefined);
      }
    } finally { release(); await selection?.catch(() => undefined); await worker.stop(); }
  });
});

for (const scenario of ["cancel", "restore-menu", "owner", "chat", "thread", "chooser", "profile", "source-profile", "session", "epoch",
  "command", "unsupported", "historical", "selected", "forward-unknown", "storage-failure", "storage-recovery", "edit-failure", "workspace-denied",
  "voice", "photo", "document", "sticker", "voice-recovery", "orphan-protected"] as const) {
  test(`Owner cancellation travels from chooser through the native worker and journal (${scenario})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 }, status: "active",
        createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Axial" });
      if (scenario === "forward-unknown") threadStore.upsert({ profileKey: "cwd:/other", target: { chatId: 100, threadId: 43 },
        status: "active", createdAtMs: 1, updatedAtMs: 1, instanceId: "follower-a", slot: "B", threadName: "Beacon" });
      await threadStore.persist();
      let owner = 7;
      let active = true;
      let epoch = 1;
      let failStorage = false;
      let failEdit = scenario === "edit-failure";
      let denyWorkspace = scenario === "workspace-denied";
      let abandonCalls = 0;
      const options = { path: `${path}.inbox`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:owner-cancel" }) };
      const bindingKey = Journal.createTelegramUpdateJournalBindingKey(options);
      let activeBinding = scenario === "source-profile" ? "another-journal" : bindingKey;
      const journal = Journal.createTelegramUpdateJournalStore({ ...options, onPublicationBoundary(boundary, target) {
        if (failStorage && boundary === "before-write" && !target.startsWith(`${options.path}.retained`)) {
          failStorage = false;
          throw new Error("fixture interrupted cancellation");
        }
      } });
      const surfaces: Array<{ text: string; mode: unknown; keyboard: unknown }> = [];
      const editedIds: number[] = [];
      const deletedIds: number[] = [];
      const apiCalls: string[] = [];
      const { routeRuntime, telegramQueueStore, events } = createRouteHarness({ threadStore,
        configStore: { get: () => ({} as never), getAllowedUserId: () => owner,
          persistAllowedUserId: async () => true, persist: async () => undefined },
        getAdmissionJournalBinding: () => activeBinding, isContextActive: () => active, getCurrentLeaderEpoch: () => epoch,
        // The strict journal census: an empty result proves no retained arrival still names the unbound tab.
        inspectTemporaryThreadSources: () => scenario === "orphan-protected" ? [124] : [],
        foreignOwnedUpdateForwarder: { forwardMessage: async () => retryableForeignUpdateSettlement() },
        async runWorkspaceOperation(input, operation) {
          if (denyWorkspace && input.operationKind === "workspace.cancel-unbound-routing") throw new Error("fixture Workspace fence");
          return operation();
        },
        async sendInteractiveMessage(_chat, text, mode, keyboard) { surfaces.push({ text, mode, keyboard }); return 99; },
        async editInteractiveMessage(_chat, messageId, text, mode, keyboard) {
          editedIds.push(messageId);
          if (failEdit && text.includes("Routing cancelled")) { failEdit = false; throw new Error("fixture chooser edit failure"); }
          surfaces.push({ text, mode, keyboard });
        },
        async callApi(method) { apiCalls.push(method); return true as never; },
        // The edit-failure fault fails the chooser delete and its fallback notice once, so retirement itself fails.
        async deleteMessage(_chat, messageId) { apiCalls.push("deleteMessage"); if (failEdit) throw new Error("fixture chooser delete failure"); deletedIds.push(messageId); },
      });
      const update = { update_id: 123, message: { message_id: 12, message_thread_id: 99,
        chat: { id: 100, type: "private" as const }, from: { id: 7, is_bot: false },
        ...(scenario === "voice" || scenario === "voice-recovery" ? { voice: { file_id: "fixture-voice", file_unique_id: "v", duration: 1 } }
          : scenario === "photo" ? { photo: [{ file_id: "fixture-photo", file_unique_id: "p", width: 1, height: 1 }], caption: "private caption" }
          : scenario === "document" ? { document: { file_id: "fixture-doc", file_unique_id: "d", file_name: "report.pdf" } }
          : scenario === "sticker" ? { sticker: { file_id: "fixture-sticker", file_unique_id: "s", width: 1, height: 1 } }
          : { text: scenario === "command" ? "/start" : "retain this private original" }) } };
      if (scenario === "historical") journal.appendBatch([update]);
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, abandonPending: scenario === "unsupported" ? undefined : input => { abandonCalls++; return journal.abandonPending(input); } },
        getJournalBindingKey: () => bindingKey, hasAuthority: () => true,
        defaultHandle: (input, ctx) => routeRuntime.handleUpdate(input, ctx),
      });
      let nextUpdateId = 124;
      const click = async (data: string, fault = false, review = false) => {
        journal.appendBatch([{ update_id: nextUpdateId++, callback_query: {
          id: `click-${nextUpdateId}`, from: { id: owner, is_bot: false }, data,
          message: { message_id: review ? 500 : scenario === "chooser" ? 98 : 99,
            message_thread_id: review ? 42 : scenario === "thread" ? 98 : 99,
            chat: { id: scenario === "chat" ? 101 : 100, type: "private" } },
        } }]);
        failStorage = fault;
        worker.signal();
        await worker.waitForDrain();
      };
      try {
        worker.start({ cwd: "/repo" });
        await worker.waitForDrain();
        if (scenario !== "historical") journal.appendBatch([update]);
        const sourceEntry = journal.read().entries[0]!;
        worker.signal();
        await worker.waitForDrain();
        const hasCancel = JSON.stringify(surfaces[0]?.keyboard ?? {}).includes("reroutecancel:1");
        if (scenario === "historical") {
          assert.equal(surfaces.length, 0, "The last-boundary hold must not recreate a route chooser");
          assert.equal(worker.getState().historicalClaimCount, 1);
        }
        if (hasCancel) {
          assert.doesNotMatch(surfaces[0]!.text, /Cancel routing keeps/);
          assert.match(JSON.stringify(surfaces[0]!.keyboard), /"text":"⛔️ Cancel routing"/);
          assert.doesNotMatch(JSON.stringify(surfaces[0]!.keyboard), /❌ Cancel routing/);
        }
        if (scenario === "owner") owner = 8;
        if (scenario === "profile") activeBinding = "another-journal";
        if (scenario === "session") active = false;
        if (scenario === "epoch") epoch = 2;
        if (scenario === "restore-menu") {
          await click("rerouterestore:1");
          assert.doesNotMatch(JSON.stringify(surfaces.at(-1)?.keyboard), /reroutecancel:/);
          assert.match(JSON.stringify(surfaces.at(-1)?.keyboard), /"text":"⬆️ Back"/);
          await click("rerouteroot:1");
          assert.match(JSON.stringify(surfaces.at(-1)?.keyboard), /reroutecancel:1/);
          assert.match(JSON.stringify(surfaces.at(-1)?.keyboard), /"text":"⛔️ Cancel routing"/);
        }
        if (scenario === "selected") await click("reroute:1:42");
        if (scenario === "forward-unknown") await click("reroute:1:43");
        const storageFault = scenario.startsWith("storage-") || scenario === "voice-recovery";
        await click("reroutecancel:1", storageFault);
        if (storageFault || scenario === "edit-failure" || scenario === "workspace-denied") {
          assert.ok(events.some(event => /^answer:(?:Not fully cancelled|Cancelled; tap Cancel again)/u.test(event)), events.join("\n"));
          if (scenario !== "workspace-denied") {
            await click("reroute:1:42");
            assert.equal(telegramQueueStore.getQueuedItems().length, 0, "Uncertain or committed cancellation must revoke old destination buttons");
          }
          denyWorkspace = false;
          if (scenario === "storage-recovery" || scenario === "voice-recovery") {
            await click("reroutecancel:review:open", false, true);
            if (scenario === "voice-recovery") assert.match(surfaces.at(-1)!.text, /📎 voice(?!\w)/);
            const retry = JSON.stringify(surfaces.at(-1)!.keyboard).match(/reroutecancel:review:[a-z0-9]+:retry:0/)?.[0];
            assert.ok(retry);
            await click(retry, false, true);
          } else await click("reroutecancel:1");
        }
        const succeeds = ["cancel", "command", "restore-menu", "storage-failure", "storage-recovery", "edit-failure", "workspace-denied",
          "voice", "photo", "document", "sticker", "voice-recovery", "orphan-protected"].includes(scenario);
        if (succeeds) {
          assert.equal(journal.read().entries.some(entry => entry.updateId === 123), false);
          assert.equal(journal.read().operatorDispositions?.length, 1);
          assert.equal(abandonCalls, storageFault ? 2 : 1);
          if (scenario === "storage-recovery" || scenario === "voice-recovery") {
            assert.deepEqual(editedIds, [500, 500], "Recovery re-renders only its review");
            assert.match(surfaces.at(-1)!.text, /⛔️ Routing cancelled\./);
          } else assert.equal(surfaces.some(surface => surface.text.includes("Routing cancelled")), false, "Cancel deletes the chooser, not a notice");
          assert.deepEqual(deletedIds, [99], "The one-shot chooser is deleted only after the durable acknowledgement");
          const retained = journal.inspectPendingRetention(sourceEntry);
          assert.ok(retained);
          assert.deepEqual(JSON.parse(await readFile(retained.retainedPath, "utf8")).entry.update, update);
          assert.deepEqual(apiCalls.filter(method => method === "closeForumTopic" || method === "deleteForumTopic"), [],
            "Source cancellation alone cannot delete a tab without composed reader, original and one-shot Workspace authority");
          await click("reroute:1:42");
          await click("reroutecancel:1");
          assert.equal(telegramQueueStore.getQueuedItems().length, 0);
          assert.equal(abandonCalls, storageFault ? 2 : 1);
        } else {
          assert.equal(abandonCalls, 0);
          assert.equal(journal.read().operatorDispositions, undefined);
          assert.equal(journal.read().entries.find(entry => entry.updateId === 123)?.state,
            scenario === "selected" ? "queued" : scenario === "command" ? undefined : "pending");
        }
        assert.equal(hasCancel, !["unsupported", "source-profile", "historical"].includes(scenario));
      } finally { await worker.stop(); }
    });
  });
}

for (const artifact of ["source", "compiled"] as const) {
for (const runtimeChurn of [false, true]) for (const deferredReceipt of [false, true]) for (const readerMode of ["uncomposed", "supported", "changed", "unsupported-origin", "non-leader", "drain-during-toast", "unknown", "session", "binding", "v1-only", "new-work", "reader-issued", "http-fence", "api-false", "new-epoch", "timer-only", "session-hint", "source-lost", "session-renewed", "session-renewed-clear", "session-issued", "same-session-new"] as const) {
if (artifact === "compiled" && (deferredReceipt || (readerMode !== "supported" && readerMode !== "unknown"))) continue;
test(`Native orphan last Cancel cleanup follows fresh admitted one-shot authority (runtimeChurn=${runtimeChurn}, deferredReceipt=${deferredReceipt}, readers=${readerMode}${artifact === "compiled" ? ", artifact=compiled" : ""})`, async () => {
  await withTopicStore(async (threadStore, path) => {
    const chatId = readerMode === "uncomposed" || readerMode === "unsupported-origin" ? 100 : 7;
    const readerRegistry = Bus.createTelegramBusFollowerRegistry(), readerProtocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "same", capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER, ...(readerMode === "v1-only" ? [] : [Bus.TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER])] });
    const reader = { instanceId: "reader", profileKey: "manual:reader", registrationGeneration: "g1", connectedAtMs: 1, protocol: readerProtocol };
    readerRegistry.register(reader);
    let capturedReaders = false, sessionGeneration = 1, epoch = 1, injected = false, nativeFenceRefused = false;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${path}.admission`, profileKey: "profile:orphan",
      owner: { processId: process.pid, processBirthId: `${process.pid}:orphan` }, getProcessLiveness: () => "alive" });
    const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
    threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId, threadId: 42 }, status: "active",
      createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Axial" });
    await threadStore.persist();
    const agentDir = join(dirname(path), "agent"), directory = Paths.resolveTelegramTempDir(agentDir);
    const pollingPath = Paths.resolveTelegramSessionPollingJournalPath("leader", agentDir);
    const serialize = Journal.createTelegramJournalSourceSerialization(() => join(agentDir, "journals.transaction"));
    const options = { path: pollingPath, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:orphan-cancel" }), withSourceSerialization: serialize };
    const bindingKey = Journal.createTelegramUpdateJournalBindingKey(options);
    const journal = Journal.createTelegramUpdateJournalStore(options);
    const inspectAbandonment = createTestSourceAbandonmentInspector(Journal, {
      path: pollingPath, profileName: "default", botToken: "123:orphan-cancel", withSourceSerialization: serialize,
    });
    const workspace = threadStore.workspaceRestore({ profileName: "default", tokenSha256: options.botIdentity.tokenSha256,
      onPublicationBoundary(boundary) {
        const cleanup = ledger.read().leases.some(value => value.operationKind === "workspace.temporary-thread");
        if (readerMode !== "uncomposed") assert.ok(cleanup || ledger.read().leases.some(value => value.operationKind === "workspace.cancel-unbound-routing"), "Original registration or fresh cleanup still holds profile admission");
        if (deferredReceipt && cleanup && !injected && readerMode === "reader-issued" && boundary === "after-rename") {
          injected = true; readerRegistry.remove("reader"); readerRegistry.register(reader);
        }
        if (deferredReceipt && cleanup && !injected && readerMode === "new-work" && boundary === "after-write-before-rename") {
          injected = true;
          independent.appendBatch([{ update_id: 902, message: { message_id: 902, chat: { id: chatId, type: "private" }, from: { id: 7, is_bot: false }, text: "late accepted work" } }]);
          independent.markQueued({ queueKind: "prompt", receiptId: "late-queue", sourceUpdateIds: [902],
            owner: { instanceId: "independent", processId: process.pid, processBirthId: `${process.pid}:independent`, sessionGeneration: 1 } });
        }
      } });
    const independent = Journal.createTelegramUpdateJournalStore({ ...options, path: Paths.resolveTelegramSessionJournalPath("other", "manual:other", agentDir) });
    let receipt: Journal.TelegramUpdateJournalQueuedCompletion | undefined;
    if (deferredReceipt) {
      independent.appendBatch([900, 901].map(update_id => ({ update_id, message: { message_id: update_id, message_thread_id: 77,
        chat: { id: chatId, type: "private" }, from: { id: 7, is_bot: false }, text: "Independent accepted work" } })));
      independent.markQueued({ queueKind: "prompt", receiptId: "independent", sourceUpdateIds: [900, 901],
        owner: { instanceId: "independent", processId: process.pid, processBirthId: `${process.pid}:independent`, sessionGeneration: 1 } });
      receipt = { queueKind: "prompt", receiptId: "independent", sourceUpdateIds: [900, 901], queueOwner: independent.read().entries[0]!.queueOwner! };
    }
    const references = Journal.createTelegramUpdateJournalReferenceRegistry();
    await mkdir(join(directory, "runtime"), { recursive: true });
    await writeFile(join(directory, "state.json"), "state one", { mode: 0o600 });
    await writeFile(join(directory, "logs.jsonl"), "first event\n");
    let inspections = 0;
    const apiCalls: Array<{ method: string; threadId?: unknown }> = [];
    const cleanupOutcomes: unknown[] = [];
    let nextChooser = 200;
    let heldOriginal: { path: string; held: string; bytes: Buffer } | undefined;
    const events: string[] = [];
    const harness = createRouteHarness({ threadStore, instanceId: "leader-a", getSessionGeneration: () => sessionGeneration,
      recordRuntimeEvent(_category, _error, details) {
        if (details?.phase === "orphan-cancel-cleanup-outcome") cleanupOutcomes.push(details.outcome);
      },
      getWorkspaceRestoreStore: () => workspace, inspectRestoreSourceAbandonment: id => inspectAbandonment(id),
      ...(readerMode !== "uncomposed" ? { captureOrphanIntentReaderCompatibility() { capturedReaders = true; return readerRegistry.captureOrphanIntentReaderCompatibility!(readerProtocol); },
        hasWorkspaceRestoreAuthority: () => readerMode !== "non-leader",
        captureOrphanCleanupReaderCompatibility() { return readerRegistry.captureOrphanIntentReaderCompatibility!(readerProtocol, "cleanup"); } } : {}),
      configStore: { get: () => ({} as never), getAllowedUserId: () => 7,
        persistAllowedUserId: async () => true, persist: async () => undefined },
      getAdmissionJournalBinding: () => bindingKey, isContextActive: () => true, getCurrentLeaderEpoch: () => epoch,
      inspectTemporaryThreadSources(target, requiredJournalBindingKeys, ownInputs) {
        inspections++;
        return serialize(() => Journal.isTelegramThreadCleanupJournalNamespaceClear({ directory, profile: "default", botIdentity: options.botIdentity,
          pollingPath, requiredJournalBindingKeys, cleanup: { target: { chatId: target.chatId, threadId: target.threadId! }, ownInputs: ownInputs ?? [] },
          limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10000 },
          withSourceReference(sourcePath, operation) {
            return references.withReference({ referenceClass: "operator-disposition", recoveryKey: Journal.createTelegramUpdateJournalBindingKey({ path: sourcePath, botIdentity: options.botIdentity }) }, () => {
              if (runtimeChurn) {
                fs.appendFileSync(join(directory, "logs.jsonl"), "native cleanup observation\n");
                fs.writeFileSync(join(directory, "runtime", "next-state"), "state two", { mode: 0o600 });
                fs.renameSync(join(directory, "runtime", "next-state"), join(directory, "state.json"));
              }
              return operation();
            });
          },
        }) ? [] : undefined);
      },
      async runWorkspaceOperation(input, operation) { return readerMode === "uncomposed" ? operation() : operations.run(input, operation); },
      async sendInteractiveMessage(_c, _t, _m, kb) { events.push("chooser:" + JSON.stringify(kb).match(/reroutecancel:[a-z0-9]+/)?.[0]); return nextChooser++; },
      async editInteractiveMessage() { if (capturedReaders && readerMode === "changed") { readerRegistry.remove("reader"); readerRegistry.register(reader); } },
      async callApi(method, body, options) {
        if (deferredReceipt && method === "deleteForumTopic" && readerMode === "http-fence") {
          readerRegistry.remove("reader"); readerRegistry.register(reader);
        }
        try { options?.assertAuthority?.(); } catch (error) { nativeFenceRefused = true; throw error; }
        if (method === "deleteForumTopic") {
          assert.equal(workspace.listTemporaryThreads()[0]?.cleanupIssued, true, "Clear and deferred orphan cleanup both durably spend before transport");
          assert.equal(options?.maxAttempts, 1); assert.equal(options?.retrySafety, "non-idempotent"); assert.equal(typeof options?.assertAuthority, "function");
          assert.ok(ledger.read().leases.some(value => value.operationKind === "workspace.temporary-thread"), "HTTP remains inside fresh profile admission");
          if (deferredReceipt && (readerMode === "session-renewed" || readerMode === "session-renewed-clear")) {
            assert.equal(workspace.listTemporaryThreads()[0]?.orphanCancellation?.sessionGeneration, 2);
            assert.equal(workspace.listTemporaryThreads()[0]?.source.updateId, 400);
          }
          if (deferredReceipt && readerMode === "new-epoch") {
            const frame = workspace.listTemporaryThreads()[0]!;
            assert.equal(frame.executor.leaderEpoch, "2"); assert.equal(frame.orphanCancellation?.executor.leaderEpoch, "1");
          }
        }
        apiCalls.push({ method, threadId: (body as { message_thread_id?: unknown } | undefined)?.message_thread_id });
        if (method === "deleteForumTopic" && readerMode === "unknown") throw new Error("Issued deletion ACK lost");
        return (readerMode === "api-false" && method === "deleteForumTopic" ? false : true) as never;
      },
      async deleteMessage() { if (capturedReaders && readerMode === "changed") { readerRegistry.remove("reader"); readerRegistry.register(reader); } },
    });
    const nativeUpdates = artifact === "source" ? Updates : await import("../dist/lib/updates.js") as unknown as typeof Updates;
    const routeRuntime = artifact === "source" ? harness.routeRuntime :
      (await import("../dist/lib/routing.js") as unknown as typeof Routing).createTelegramInboundRouteRuntime<TestUpdate, TestMessage, TestCallbackQuery, TestContext, TestModel>(harness.routingDeps);
    if (readerMode === "drain-during-toast") {
      const answer = harness.routingDeps.answerCallbackQuery;
      harness.routingDeps.answerCallbackQuery = async (id, text) => {
        if (text === "Routing cancelled" && receipt && workspace.listTemporaryThreads().some(value => value.phase === "orphan-cancelled"))
          assert.deepEqual(independent.completeQueued([receipt]).removedUpdateIds, [900, 901]);
        await answer(id, text);
      };
    }
    const worker = nativeUpdates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
      journal, getJournalBindingKey: () => bindingKey, hasAuthority: () => true,
      defaultHandle: (input, ctx) => routeRuntime.handleUpdate(input, ctx),
    });
    const message = (id: number, text: string) => ({ update_id: id, message: { message_id: id, message_thread_id: 99,
      chat: { id: chatId, type: "private" as const }, from: { id: 7, is_bot: false }, text } });
    let nextUpdateId = 300;
    const click = async (data: string, messageId: number) => {
      journal.appendBatch([{ update_id: nextUpdateId++, callback_query: { id: `click-${nextUpdateId}`, from: { id: 7, is_bot: false }, data,
        message: { message_id: messageId, message_thread_id: 99, chat: { id: chatId, type: "private" } } } }]);
      worker.signal();
      await worker.waitForDrain();
    };
    try {
      worker.start({ cwd: "/repo" });
      await worker.waitForDrain();
      journal.appendBatch([message(101, "/start")]);
      worker.signal();
      await worker.waitForDrain();
      journal.appendBatch([message(102, "second private input")]);
      worker.signal();
      await worker.waitForDrain();
      await click("reroutecancel:1", 200);
      assert.equal(apiCalls.some(call => call.method === "deleteForumTopic"), false, "A second unspent input still needs the tab");
      assert.ok(harness.events.includes("answer:Routing cancelled"));
      assert.deepEqual(cleanupOutcomes, [], "Ordinary sibling protection is not an exceptional final-Cancel outcome");
      await click("reroutecancel:2", 201);
      await routeRuntime.waitForRestoreSettlement();
      const deletions = apiCalls.filter(call => call.method === "deleteForumTopic");
      if (["uncomposed", "changed", "non-leader"].includes(readerMode)) {
        assert.equal(harness.events.filter(event => event === "answer:Routing cancelled; tab cleanup unavailable").length, 1);
        assert.deepEqual(cleanupOutcomes, [], "A refused intent is reported once on the original tap, without a detached attempt");
        assert.equal(inspectAbandonment(102)?.updateId, 102);
      }
      if (readerMode === "supported" || readerMode === "v1-only")
        assert.deepEqual(cleanupOutcomes, deferredReceipt || readerMode === "v1-only" ? ["retained"] : []);
      if (readerMode === "unknown" && !deferredReceipt) assert.deepEqual(cleanupOutcomes, ["unconfirmed"]);
      const clearCleanupRefused = ["uncomposed", "changed", "unsupported-origin", "non-leader", "v1-only"].includes(readerMode);
      assert.equal(deletions.length, (deferredReceipt && readerMode !== "drain-during-toast") || clearCleanupRefused ? 0 : 1,
        JSON.stringify(apiCalls) + events.join("|"));
      if (!deferredReceipt) {
        if (!clearCleanupRefused) assert.equal(deletions[0]!.threadId, 99);
        if (readerMode === "unknown") {
          const originals = [101, 102].map(id => {
            const proof = inspectAbandonment(id)!;
            return { path: proof.retainedPath, bytes: fs.readFileSync(proof.retainedPath) };
          });
          journal.appendBatch([message(400, "/quit")]); worker.signal(); await worker.waitForDrain();
          nextUpdateId = 401;
          await click("reroutecancel:3", 202); await routeRuntime.waitForRestoreSettlement();
          assert.equal(inspectAbandonment(400)?.updateId, 400, "The fresh routing source can be cancelled without replaying cleanup");
          assert.equal(harness.events.filter(event => event === "answer:Routing cancelled; tab removal unconfirmed").length, 1);
          assert.deepEqual(cleanupOutcomes, ["unconfirmed"], "A new cancel cannot renew or relabel the issued cleanup outcome");
          for (const original of originals) assert.deepEqual(fs.readFileSync(original.path), original.bytes);
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
          assert.equal(apiCalls.filter(call => call.method === "deleteForumTopic").length, 1,
            "An issued unknown orphan deletion must remain spent across a fresh input and its final Cancel");
        }
      } else {
        assert.ok(receipt);
        const renewBlocked = readerMode === "session-renewed" || readerMode === "same-session-new";
        if (readerMode !== "drain-during-toast" && !renewBlocked) assert.deepEqual(independent.completeQueued([receipt]).removedUpdateIds, [900, 901]);
        else if (!renewBlocked) assert.deepEqual(independent.read().entries, [], "The native owner drained before the original immediate-delete branch ran");
        if (!renewBlocked) assert.deepEqual(harness.routingDeps.inspectTemporaryThreadSources!({ chatId, threadId: 99 }, [bindingKey], []), [], "Fresh native clearance now exists after exact-owner disposition");
        const frames = workspace.listTemporaryThreads();
        const registered = ["supported", "unknown", "session", "binding", "v1-only", "new-work", "reader-issued", "http-fence", "api-false", "new-epoch", "timer-only", "session-hint", "source-lost", "session-renewed", "session-renewed-clear", "session-issued", "same-session-new"].includes(readerMode);
        if (registered) {
          assert.equal(frames.length, 1); assert.equal(frames[0]!.phase, "orphan-cancelled");
          assert.deepEqual(frames[0]!.inputs, [{ journalBindingKey: bindingKey, updateIds: [102] }]);
          assert.equal(frames[0]!.orphanCancellation?.sessionGeneration, 1); assert.equal(frames[0]!.cleanupIssued, undefined);
        } else assert.deepEqual(frames, [], "An absent grant or confirmed cleanup leaves no orphan frame");
        if (["session-renewed", "session-renewed-clear", "session-issued", "same-session-new"].includes(readerMode)) {
          const original = frames[0]!, originalBytes = fs.readFileSync(original.orphanCancellation!.originals[0]!.retainedPath);
          if (readerMode === "session-issued") {
            const readers = readerRegistry.captureOrphanIntentReaderCompatibility!(readerProtocol, "cleanup")!;
            await operations.run({ operationId: "issued-before-session", operationKind: "workspace.temporary-thread", scopes: [{ kind: "profile" }] }, async () => {
              assert.ok(workspace.issueCancelledOrphanThreadCleanup(original, { operatorUserId: 7, executor: original.executor,
                sessionGeneration: 1, isCurrent: () => sessionGeneration === 1 && readers() }, id => inspectAbandonment(id)!));
            });
          }
          if (readerMode !== "same-session-new") sessionGeneration = 2;
          journal.appendBatch([message(400, "fresh independent input")]); worker.signal(); await worker.waitForDrain();
          nextUpdateId = 401; await click("reroutecancel:3", 202); await routeRuntime.waitForRestoreSettlement();
          assert.equal(inspectAbandonment(400)?.updateId, 400, "New cancellation retains its own original");
          assert.deepEqual(fs.readFileSync(original.orphanCancellation!.originals[0]!.retainedPath), originalBytes);
          if (renewBlocked) {
            const successor = workspace.listTemporaryThreads()[0]!;
            assert.equal(successor.source.updateId, readerMode === "session-renewed" ? 400 : 102);
            assert.equal(successor.orphanCancellation?.sessionGeneration, sessionGeneration);
            assert.equal(successor.cleanupIssued, undefined);
            if (readerMode === "session-renewed") assert.notEqual(successor.token, original.token, "A fresh cancellation never rebases the old grant");
            assert.deepEqual(independent.completeQueued([receipt]).removedUpdateIds, [900, 901]);
          }
        }
        if (readerMode === "session") sessionGeneration = 2;
        if (readerMode === "new-epoch") epoch = 2;
        if (readerMode === "source-lost") {
          const original = frames[0]!.orphanCancellation!.originals[0]!;
          heldOriginal = { path: original.retainedPath, held: join(dirname(path), "held-original.json"), bytes: fs.readFileSync(original.retainedPath) };
          fs.renameSync(heldOriginal.path, heldOriginal.held);
        }
        if (readerMode === "binding") {
          threadStore.upsertWorkspaceBinding({ ...Threads.createTelegramWorkspaceBindingIdentity("/replacement", 0, "replacement")!,
            target: { chatId, threadId: 99 }, slot: "B", updatedAtMs: 1 }); await threadStore.persist();
        }
        if (readerMode !== "timer-only") {
          if (readerMode !== "session-hint") routeRuntime.onDeliverySettled({ cwd: "/repo" });
          routeRuntime.onSessionSettled({ cwd: "/repo" });
          if (readerMode === "session-hint") {
            await routeRuntime.waitForRestoreSettlement();
            assert.equal(apiCalls.filter(call => call.method === "deleteForumTopic").length, 1, "Session settlement owns an immediate observation, not only the later timer");
          }
        }
        await new Promise(resolve => setTimeout(resolve, 1200)); await routeRuntime.waitForRestoreSettlement();
        const issued = ["supported", "unknown", "drain-during-toast", "api-false", "new-epoch", "timer-only", "session-hint", "session-renewed", "session-renewed-clear", "same-session-new"].includes(readerMode);
        assert.equal(apiCalls.filter(call => call.method === "deleteForumTopic").length, issued ? 1 : 0,
          "Only fresh same-session v2 authority after actual disposition can issue once: " + JSON.stringify({ frames: workspace.listTemporaryThreads(), events: harness.events }));
        if (["unknown", "reader-issued", "http-fence", "api-false", "session-issued"].includes(readerMode)) {
          assert.equal(workspace.listTemporaryThreads()[0]?.cleanupIssued, true);
          const cold = Threads.createTelegramTopicTargetStore({ path }); await cold.load();
          assert.deepEqual(cold.workspaceRestore({ profileName: "default", tokenSha256: options.botIdentity.tokenSha256 }).listTemporaryThreads(), workspace.listTemporaryThreads(), "Cold readers retain actual issued uncertainty");
          routeRuntime.onDeliverySettled({ cwd: "/repo" }); routeRuntime.onSessionSettled({ cwd: "/repo" });
          await new Promise(resolve => setTimeout(resolve, 1100)); await routeRuntime.waitForRestoreSettlement();
          assert.equal(apiCalls.filter(call => call.method === "deleteForumTopic").length, issued ? 1 : 0, "An issued unknown delete never retries");
          if (readerMode === "http-fence") assert.equal(nativeFenceRefused, true, "Actual HTTP assertion sees the spent original reader membership");
        } else if (issued) assert.deepEqual(workspace.listTemporaryThreads(), [], "Confirmed exact cleanup retires only its own frame");
      }
      if (deferredReceipt && readerMode === "new-work") {
        assert.equal(injected, true); assert.equal(workspace.listTemporaryThreads()[0]?.cleanupIssued, undefined);
        assert.equal(independent.read().entries.find(value => value.updateId === 902)?.queueReceiptId, "late-queue", "New custody is not erased to manufacture clearance");
      }
      assert.equal(apiCalls.some(call => call.method === "closeForumTopic"), false, "Private orphan deletion cannot depend on unsupported forum closing");
      assert.equal(apiCalls.some(call => call.method === "deleteForumTopic" && call.threadId === 42), false, "A bound tab is never touched");
      assert.equal(inspections > 0, deferredReceipt || !clearCleanupRefused,
        "Missing origin/reader/leader admission refuses before namespace access; admitted cleanup still requires its census");
      assert.deepEqual(references.list(), []);
      if (heldOriginal) { const held = heldOriginal; fs.renameSync(held.held, held.path); heldOriginal = undefined; assert.deepEqual(fs.readFileSync(held.path), held.bytes); }
      assert.equal(inspectAbandonment(101)?.updateId, 101);
      assert.equal(inspectAbandonment(102)?.updateId, 102);
    } finally { sessionGeneration += 1; if (heldOriginal) fs.renameSync(heldOriginal.held, heldOriginal.path); await worker.stop(); }
  });
});

}
}

for (const artifact of ["source", "compiled"] as const) for (const scenario of [
  "clear", "queued", "same-id", "crossed-proof", "reader-loss", "session-loss",
  "lost-publish-ack", "post-publish-reader", "post-publish-session",
] as const)
test(`Session-journal orphan handoff consumes native historical proofs (${artifact}/${scenario})`, async () => {
  const J = artifact === "source" ? Journal : await import("../dist/lib/journal.js") as unknown as typeof Journal;
  const U = artifact === "source" ? Updates : await import("../dist/lib/updates.js") as unknown as typeof Updates;
  const R = artifact === "source" ? Routing : await import("../dist/lib/routing.js") as unknown as typeof Routing;
  const T = artifact === "source" ? Threads : await import("../dist/lib/threads.js") as unknown as typeof Threads;
  await withTopicStore(async (initial, path) => {
    initial.upsert({ profileKey: "cwd:/journal-review", target: { chatId: 7, threadId: 42 }, status: "active",
      createdAtMs: 1, updatedAtMs: 1, instanceId: "journal-leader", slot: "A", threadName: "Review" });
    await initial.persist();
    const threads = artifact === "source" ? initial : T.createTelegramTopicTargetStore({ path }); await threads.load();
    const agentDir = join(dirname(path), "agent"), directory = Paths.resolveTelegramTempDir(agentDir);
    const token = "fixture:journal-handoff", identity = J.createTelegramUpdateJournalBotIdentity({ botToken: token, botId: 777 });
    const nextId = scenario === "same-id" || scenario === "crossed-proof" ? 101 : 401;
    let pollingPath = Paths.resolveTelegramSessionPollingJournalPath("first", agentDir), generation = 1;
    const serialize = J.createTelegramJournalSourceSerialization(() => join(directory, "runtime", "journals.transaction"));
    const references = J.createTelegramUpdateJournalReferenceRegistry();
    const bindings = J.createTelegramUpdateJournalBindingRuntime({ base: {
      getProfileName: () => "default", getBotToken: () => token, getBotId: () => 777, withSourceSerialization: serialize,
      onRecovery() { assert.fail("Historical lookup cannot repair or prepare another source"); },
    }, getRuntimeDir: () => directory, getLeaderJournalPath: () => pollingPath,
      getFollowerJournalPath: key => Paths.resolveTelegramSessionJournalPath("other", key, agentDir),
      getActiveFollowerBindingKey: () => "unused", isFollowerRegistered: () => false });
    let binding = bindings.resolveLeader()!;
    const first = binding, oldKey = first.recoveryKey;
    let publicationFault = false;
    const workspace = threads.workspaceRestore({ profileName: "default", tokenSha256: identity.tokenSha256,
      onPublicationBoundary(boundary) {
        if (generation !== 2 || boundary !== "after-rename" || publicationFault) return;
        if (!["lost-publish-ack", "post-publish-reader", "post-publish-session"].includes(scenario)) return;
        publicationFault = true;
        if (scenario === "lost-publish-ack") throw new Error("Lost replacement publication acknowledgement");
        if (scenario === "post-publish-reader") { registry.remove("reader"); registry.register(reader); }
        if (scenario === "post-publish-session") generation = 3;
      } });
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${path}.admission`, profileKey: "journal-review",
      owner: { processId: process.pid, processBirthId: `${process.pid}:journal-review` }, getProcessLiveness: () => "alive" });
    const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
    const queued = J.createTelegramUpdateJournalStore({ path: Paths.resolveTelegramSessionJournalPath("other", "manual:other", agentDir), botIdentity: identity });
    const owner = { instanceId: "independent", processId: process.pid, processBirthId: `${process.pid}:independent`, sessionGeneration: 1 };
    queued.appendBatch([{ update_id: 900, message: { message_id: 900, message_thread_id: 77, chat: { id: 7, type: "private" }, text: "independent work" } }]);
    queued.markQueued({ queueKind: "prompt", receiptId: "independent", sourceUpdateIds: [900], owner });
    const receipt = { queueKind: "prompt" as const, receiptId: "independent", sourceUpdateIds: [900], queueOwner: queued.read().entries[0]!.queueOwner! };
    const registry = Bus.createTelegramBusFollowerRegistry(), protocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "journal-review",
      capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER, Bus.TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER] });
    const reader = { instanceId: "reader", profileKey: "manual:reader", registrationGeneration: "1", connectedAtMs: 1, protocol };
    registry.register(reader);
    const births = new WeakMap<object, number>(), lookups: Array<{ key: string; id: number }> = [];
    let nextMessage = 500, injected = false, deletes = 0;
    const harness = createRouteHarness({ threadStore: threads, instanceId: "journal-leader", getSessionGeneration: () => generation,
      isContextActive: ctx => births.get(ctx) === generation, getAdmissionJournalBinding: () => binding.recoveryKey, getCurrentLeaderEpoch: () => 1,
      getWorkspaceRestoreStore: () => workspace, hasWorkspaceRestoreAuthority: () => true,
      captureOrphanIntentReaderCompatibility: () => registry.captureOrphanIntentReaderCompatibility!(protocol),
      captureOrphanCleanupReaderCompatibility: () => registry.captureOrphanIntentReaderCompatibility!(protocol, "cleanup"),
      inspectRestoreSourceAbandonment(id, key = binding.recoveryKey) {
        lookups.push({ key, id });
        return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key }, () => {
          const proof = bindings.inspectSourceAbandonment(key, id);
          if (generation === 2 && key === oldKey) {
            if (scenario === "crossed-proof") return bindings.inspectSourceAbandonment(binding.recoveryKey, nextId);
            if (!injected && scenario === "reader-loss") { injected = true; registry.remove("reader"); registry.register(reader); }
            if (!injected && scenario === "session-loss") { injected = true; generation = 3; }
          }
          return proof;
        });
      },
      inspectTemporaryThreadSources(target, requiredJournalBindingKeys, ownInputs) {
        return serialize(() => J.isTelegramThreadCleanupJournalNamespaceClear({ directory, profile: "default", botIdentity: identity,
          pollingPath, requiredJournalBindingKeys, cleanup: { target: { chatId: target.chatId, threadId: target.threadId! }, ownInputs: ownInputs ?? [] },
          limits: { maxDirectoryEntries: 200, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10000 },
          withSourceReference(sourcePath, operation) { return references.withReference({ referenceClass: "operator-disposition",
            recoveryKey: J.createTelegramUpdateJournalBindingKey({ path: sourcePath, botIdentity: identity }) }, operation); },
        }) ? [] : undefined);
      },
      runWorkspaceOperation: (metadata, operation) => operations.run(metadata, operation),
      sendInteractiveMessage: async () => nextMessage++, editInteractiveMessage: async () => {}, deleteMessage: async () => {},
      async callApi(method, body, options) {
        options?.assertAuthority?.();
        if (method === "deleteForumTopic") {
          assert.equal(body.message_thread_id, 99); assert.equal(options?.maxAttempts, 1);
          const frame = workspace.listTemporaryThreads()[0]!;
          assert.equal(frame.orphanCancellation?.sessionGeneration, 2); assert.equal(frame.source.journalBindingKey, binding.recoveryKey);
          assert.equal(frame.cleanupIssued, true); assert.ok(ledger.read().leases.some(value => value.operationKind === "workspace.temporary-thread"));
          deletes++;
        }
        return true as never;
      },
    });
    const runtime = R.createTelegramInboundRouteRuntime<TestUpdate, TestMessage, TestCallbackQuery, TestContext, TestModel>(harness.routingDeps);
    let worker: ReturnType<typeof U.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>> | undefined;
    const start = () => {
      const own = binding, ctx = { cwd: `/session-${generation}` }; births.set(ctx, generation);
      worker = U.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({ journal: own.journal, getJournalBindingKey: () => own.recoveryKey,
        hasAuthority: () => births.get(ctx) === generation, defaultHandle: (input, current) => runtime.handleUpdate(input, current) });
      worker.start(ctx); return ctx;
    };
    const message = (id: number, messageId: number) => ({ update_id: id, message: { message_id: messageId, message_thread_id: 99,
      chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false }, text: generation === 1 ? "old private input" : "new private input" } });
    const cancel = (id: number, button: number, messageId: number) => ({ update_id: id, callback_query: {
      id: `cancel-${id}`, from: { id: 7, is_bot: false }, data: `reroutecancel:${button}`,
      message: { message_id: messageId, message_thread_id: 99, chat: { id: 7, type: "private" as const } } } });
    try {
      start(); await worker!.waitForDrain();
      first.journal.appendBatch([message(101, 201)]); worker!.signal(); await worker!.waitForDrain();
      first.journal.appendBatch([cancel(300, 1, 500)]); worker!.signal(); await worker!.waitForDrain(); await runtime.waitForRestoreSettlement();
      const previous = workspace.listTemporaryThreads()[0]!;
      assert.equal(previous.source.journalBindingKey, oldKey); assert.equal(previous.orphanCancellation?.sessionGeneration, 1); assert.equal(deletes, 0);
      const originalPath = previous.orphanCancellation!.originals[0]!.retainedPath, oldBytes = await readFile(originalPath);
      await worker!.stop(); worker = undefined;
      // Historical observation must acquire its own physical family, never reuse stopped worker callables.
      first.journal.read = () => { assert.fail("Stopped source read callable was reused"); };
      generation = 2; pollingPath = Paths.resolveTelegramSessionPollingJournalPath("second", agentDir); binding = bindings.resolveLeader()!;
      lookups.length = 0;
      assert.notEqual(binding.recoveryKey, oldKey);
      const ctx = start(); await worker!.waitForDrain();
      binding.journal.appendBatch([message(nextId, 301)]); worker!.signal(); await worker!.waitForDrain();
      if (scenario !== "queued") assert.deepEqual(queued.completeQueued([receipt]).removedUpdateIds, [900]);
      binding.journal.appendBatch([cancel(600, 2, 501)]); worker!.signal(); await worker!.waitForDrain(); await runtime.waitForRestoreSettlement();
      const healthy = ["clear", "queued", "same-id", "lost-publish-ack", "post-publish-reader"].includes(scenario);
      assert.ok(lookups.some(value => value.key === oldKey && value.id === 101));
      assert.ok(lookups.some(value => value.key === binding.recoveryKey && value.id === nextId));
      const fresh = references.withReference({ referenceClass: "operator-disposition", recoveryKey: binding.recoveryKey },
        () => bindings.inspectSourceAbandonment(binding.recoveryKey, nextId))!;
      assert.ok(fresh?.originalTarget); assert.equal(fresh.originalTarget.messageId, 301);
      const freshBytes = await readFile(fresh.retainedPath);
      if (scenario === "queued") {
        const successor = workspace.listTemporaryThreads()[0]!;
        assert.equal(successor.source.journalBindingKey, binding.recoveryKey); assert.equal(successor.cleanupIssued, undefined);
        assert.equal(queued.read().entries[0]?.state, "queued"); assert.equal(deletes, 0);
        assert.deepEqual(queued.completeQueued([receipt]).removedUpdateIds, [900]);
        runtime.onDeliverySettled(ctx); await runtime.waitForRestoreSettlement();
      }
      assert.equal(deletes, healthy ? 1 : 0, JSON.stringify(harness.events));
      if (healthy) assert.deepEqual(workspace.listTemporaryThreads(), []);
      else if (scenario === "post-publish-session") {
        const retained = workspace.listTemporaryThreads();
        assert.equal(retained.length, 1); assert.equal(retained[0]!.source.journalBindingKey, binding.recoveryKey);
        assert.equal(retained[0]!.orphanCancellation?.sessionGeneration, 2); assert.equal(retained[0]!.cleanupIssued, undefined);
      } else assert.deepEqual(workspace.listTemporaryThreads(), [previous], "Unknown or spent original authority cannot replace the retained frame");
      if (["lost-publish-ack", "post-publish-reader", "post-publish-session"].includes(scenario)) assert.equal(publicationFault, true);
      assert.deepEqual(await readFile(originalPath), oldBytes); assert.deepEqual(await readFile(fresh.retainedPath), freshBytes);
      assert.deepEqual(references.list(), []); assert.deepEqual(ledger.read().leases, []);
    } finally { generation++; await worker?.stop(); }
  });
});

for (const scenario of ["success", "media", "page", "unsupported", "corrupt", "owner", "profile", "epoch", "session",
  "chooser", "thread", "stale", "navigation", "restart-control", "edit-failure", "lease-failure", "lease-drift", "bad-index"] as const) {
  test(`Pending cancellation review uses fresh owner controls and durable originals (${scenario})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      const options = { path: `${path}.recovery`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:recovery-ui" }) };
      const bindingKey = Journal.createTelegramUpdateJournalBindingKey(options);
      const initial = Journal.createTelegramUpdateJournalStore(options);
      const originals = Array.from({ length: 6 }, (_, index) => ({ update_id: 123 + index,
        message: { message_id: 12 + index, message_thread_id: 99, chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false }, text: `original <${index}>` } }));
      if (scenario === "media") {
        const media: Array<Record<string, unknown>> = [
          { voice: { file_id: "v", file_unique_id: "v", duration: 1 } },
          { photo: [{ file_id: "p", file_unique_id: "p", width: 1, height: 1 }], caption: "sunset <2>" },
          { document: { file_id: "d", file_unique_id: "d", file_name: "report.pdf" } },
        ];
        media.forEach((fields, index) => {
          const message = originals[index + 1]!.message as Record<string, unknown>;
          delete message.text;
          Object.assign(message, fields);
        });
      }
      initial.appendBatch([...originals, ...(scenario === "unsupported" ? [
        { update_id: 130, message: { ...originals[0]!.message, from: { id: 8, is_bot: false }, text: "PRIVATE OTHER OWNER" } },
        { update_id: 131, message: { ...originals[0]!.message, text: "/private-command" } },
        { update_id: 132, message: { ...originals[0]!.message, media_group_id: "album", text: "PRIVATE GROUP" } },
        { update_id: 133, message: { ...originals[0]!.message, text: "PRIVATE FORWARDED" }, pi_telegram_forwarded: true },
      ] : [])]);
      const entries = initial.read().entries;
      const interrupted = Journal.createTelegramUpdateJournalStore({ ...options, onPublicationBoundary(boundary, target) {
        if (boundary === "before-write" && !target.startsWith(`${options.path}.retained`)) throw new Error("fixture interrupted commit");
      } });
      for (const entry of entries) assert.throws(() => interrupted.abandonPending({ entry, journalBindingKey: bindingKey,
        operatorAuthorityId: "owner:7", isCurrent: () => true }));
      const retainedPath = initial.inspectPendingRetention(entries[0]!)!.retainedPath;
      if (scenario === "corrupt") await writeFile(retainedPath, "{corrupt");
      const retainedBytes = await readFile(retainedPath, "utf8");
      const journal = Journal.createTelegramUpdateJournalStore(options);
      let owner = 7;
      let binding = bindingKey;
      let epoch = 1;
      let active = true;
      let failEdit = scenario === "edit-failure";
      let denyLease = scenario === "lease-failure";
      let abandonCalls = 0;
      const surfaces: Array<{ chat: number; id: number; text: string; mode: unknown; markup: unknown }> = [];
      const routeOptions: RouteHarnessOptions = { threadStore,
        configStore: { get: () => ({} as never), getAllowedUserId: () => owner,
          persistAllowedUserId: async () => true, persist: async () => undefined },
        getAdmissionJournalBinding: () => binding, getCurrentLeaderEpoch: () => epoch, isContextActive: () => active,
        async runWorkspaceOperation(input, operation) {
          if (input.operationKind === "workspace.recover-unbound-cancellation") {
            if (denyLease) throw new Error("fixture admission fence");
            if (scenario === "lease-drift") binding = "foreign";
          }
          return operation();
        },
        async editInteractiveMessage(chat, id, text, mode, markup) {
          if (failEdit && text.includes("Routing cancelled")) { failEdit = false; throw new Error("fixture edit failure"); }
          surfaces.push({ chat, id, text, mode, markup });
        },
        async callApi() { throw new Error("Recovery must not create/delete/probe a Thread"); },
        async deleteMessage() { throw new Error("Recovery must not delete original messages"); },
      };
      let harness = createRouteHarness(routeOptions);
      const readViewId = () => {
        const markup = JSON.stringify(surfaces.at(-1)!.markup);
        for (const button of markup.matchAll(/"callback_data":"([^"]+)"/g)) assert.ok(Buffer.byteLength(button[1]!) <= 64);
        const id = markup.match(/reroutecancel:review:([a-z0-9]+):refresh/)?.[1];
        assert.ok(id);
        return id;
      };
      const executed: number[] = [];
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, abandonPending(input) { abandonCalls++; return journal.abandonPending(input); } },
        getJournalBindingKey: () => bindingKey, hasAuthority: () => true,
        async defaultHandle(update, ctx) { executed.push(update.update_id); await harness.routeRuntime.handleUpdate(update, ctx); },
      });
      let updateId = 200;
      const click = async (data: string, wrongTarget = false) => {
        journal.appendBatch([{ update_id: updateId++, callback_query: { id: `query-${updateId}`, from: { id: owner, is_bot: false }, data,
          message: { message_id: wrongTarget && scenario === "chooser" ? 501 : 500,
            message_thread_id: wrongTarget && scenario === "thread" ? 43 : 42, chat: { id: 100, type: "private" } } } }]);
        worker.signal();
        await worker.waitForDrain();
      };
      try {
        worker.start({ cwd: "/repo" });
        await worker.waitForDrain();
        assert.deepEqual(executed, []);
        await click("reroutecancel:review:open");
        assert.match(surfaces.at(-1)!.text, /original &lt;0&gt;/);
        if (scenario === "media") {
          assert.match(surfaces.at(-1)!.text, /📎 voice(?!\w)/);
          assert.match(surfaces.at(-1)!.text, /📎 photo: sunset &lt;2&gt;/);
          assert.match(surfaces.at(-1)!.text, /📎 report\.pdf/);
        }
        assert.equal(surfaces.at(-1)!.mode, "html");
        const firstViewId = readViewId();
        assert.match(JSON.stringify(surfaces.at(-1)!.markup), new RegExp(`review:${firstViewId}:more`));
        assert.equal(abandonCalls, 0, "Opening review cannot commit cancellation");
        let viewId = firstViewId;
        let expectedSource = 123;
        if (scenario === "page" || scenario === "unsupported") {
          await click(`reroutecancel:review:${viewId}:more`); viewId = readViewId(); expectedSource = 128;
          assert.match(surfaces.at(-1)!.text, /original &lt;5&gt;/);
          assert.doesNotMatch(JSON.stringify(surfaces.at(-1)), /PRIVATE OTHER OWNER|PRIVATE FORWARDED/);
          if (scenario === "unsupported") {
            assert.match(surfaces.at(-1)!.text, /\/private-command/, "commands are cancellable like any other input");
            assert.match(surfaces.at(-1)!.text, /PRIVATE GROUP/, "album members are cancellable like any other input");
          }
          assert.doesNotMatch(JSON.stringify(surfaces.at(-1)!.markup), /:more/);
        }
        if (scenario === "stale" || scenario === "navigation" || scenario === "restart-control") {
          if (scenario === "stale") { await click(`reroutecancel:review:${viewId}:refresh`); viewId = readViewId(); }
          if (scenario === "navigation") await click("menu:queue");
          if (scenario === "restart-control") {
            await worker.stop();
            harness = createRouteHarness(routeOptions);
            worker.start({ cwd: "/repo" }); await worker.waitForDrain();
            await click("reroutecancel:review:open"); viewId = readViewId();
          }
          await click(`reroutecancel:review:${firstViewId}:retry:0`);
          assert.equal(abandonCalls, 0, "Obsolete controls cannot cancel an original, even after router recreation in the same message");
          if (scenario === "navigation") { await click("reroutecancel:review:open"); viewId = readViewId(); }
        }
        if (scenario === "owner") owner = 8;
        if (scenario === "profile") binding = "foreign";
        if (scenario === "epoch") epoch = 2;
        if (scenario === "session") active = false;
        await click(`reroutecancel:review:${viewId}:retry:${scenario === "bad-index" ? 999 : 0}`, true);
        if (scenario === "edit-failure" || scenario === "lease-failure") {
          assert.ok(harness.events.some(event => /^answer:(?:Routing cancelled; view update failed|Recovery incomplete)/u.test(event)), harness.events.join("\n"));
          assert.equal(abandonCalls, scenario === "edit-failure" ? 1 : 0);
          denyLease = false;
          await click(`reroutecancel:review:${viewId}:retry:0`);
        }
        const rejects = ["corrupt", "owner", "profile", "epoch", "session", "chooser", "thread", "lease-drift", "bad-index"].includes(scenario);
        assert.equal(abandonCalls, rejects ? (scenario === "corrupt" ? 1 : 0) : 1);
        assert.equal(journal.read().entries.some(entry => entry.updateId === expectedSource), rejects);
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.ok(executed.every(id => id >= 200), "Protected originals never enter routing or the agent");
        if (!rejects) {
          assert.match(surfaces.at(-1)!.text, /⛔️ Routing cancelled\./);
          assert.doesNotMatch(JSON.stringify(surfaces.at(-1)!.markup), new RegExp(`review:${viewId}:retry:0`));
          assert.deepEqual(journal.appendBatch([originals[expectedSource - 123]!]).duplicateUpdateIds, [expectedSource]);
        } else assert.equal(journal.read().operatorDispositions, undefined);
        assert.equal(await readFile(retainedPath, "utf8"), retainedBytes);
      } finally { await worker.stop(); }
    });
  });
}

for (const sourceKind of ["command", "voice", "unknown"] as const) {
  for (const [targetKind, forceReview] of [["unbound", false], ["unbound", true], ["bound", false]] as const) {
    test(`Historical unsupported retain-only (${sourceKind}, ${targetKind}, ${forceReview ? "unsafe boolean override" : "production classifier"})`, async () => {
      await withTopicStore(async (threadStore, path) => {
        if (targetKind === "bound") {
          threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 99 }, status: "active",
            createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A" });
          await threadStore.persist();
        }
        const options = { path: `${path}.unsupported-history`,
          botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:unsupported-history" }) };
        const journal = Journal.createTelegramUpdateJournalStore(options);
        const binding = Journal.createTelegramUpdateJournalBindingKey(options);
        journal.appendBatch([{ update_id: 123, message: { message_id: 12, message_thread_id: 99,
          chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false },
          ...(sourceKind === "command" ? { text: "/next" } : sourceKind === "voice" ?
            { voice: { file_id: "fixture-voice", duration: 1 } } : { future_input: { value: "original" } }) } }]);
        const original = structuredClone(journal.read().entries[0]!);
        const harness = createRouteHarness({ threadStore, getCurrentLeaderEpoch: () => 1,
          getAdmissionJournalBinding: () => binding, isContextActive: () => true });
        const handled: number[] = [], completed: number[] = [], classifications: number[] = [];
        const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Updates.TelegramUpdateFlow & Journal.TelegramJournaledUpdate, TestContext>({
          journal, getJournalBindingKey: () => binding, hasAuthority: () => true,
          spendHistoricalInput: true,
          async shouldReviewHistoricalInput(entry, ctx, signal) {
            classifications.push(entry.updateId);
            assert.deepEqual(entry, original, "Classification sees the exact original, not a handler projection");
            assert.equal(await harness.routeRuntime.shouldReviewHistoricalInput(entry, ctx, signal), "retain");
            return forceReview ? true : "retain";
          },
          registry: { version: 1, add: () => () => {}, async dispatch(update) {
            handled.push((update as Journal.TelegramJournaledUpdate).update_id);
            return "consume" as const;
          } },
          defaultHandle() { assert.fail("The companion handler owns this fixture outcome; no Pi execution is supplied"); },
          onUpdateCompleted: id => { completed.push(id); },
        });
        try {
          worker.start({ cwd: "/repo" }); await worker.waitForDrain();
          assert.deepEqual(classifications, [123]);
          assert.deepEqual(handled, [], "Neither retained originals nor spent sources reach a handler");
          assert.deepEqual(completed, []);
          assert.deepEqual(journal.read().entries, forceReview ? [] : [original], "Only the retain verdict preserves exact original evidence");
          assert.equal(worker.getState().historicalClaimCount ?? 0, forceReview ? 0 : 1);
          assert.equal(journal.read().operatorDispositions, undefined);
          journal.appendBatch([{ update_id: 124, message: { ...(original.update.message as object), message_id: 13 } }]);
          worker.signal(); await worker.waitForDrain();
          assert.deepEqual(handled, [124]);
          assert.deepEqual(classifications, [123], "Same-kind arrivals on the same target remain live, not historical");
          for (let generation = 0; generation < 2 && !forceReview; generation++) {
            await worker.stop(); worker.start({ cwd: "/repo" }); await worker.waitForDrain();
            assert.deepEqual(journal.read().entries, [original]);
            assert.deepEqual(handled, [124]);
            assert.equal(worker.getState().historicalClaimCount, 1);
          }
        } finally { await worker.stop(); }
      });
    });
  }
}

test("Historical routing classification is narrow and fails closed before stale context access", async () => {
  await withTopicStore(async (threadStore, path) => {
    threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 }, status: "active",
      createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A" });
    await threadStore.persist();
    const journal = Journal.createTelegramUpdateJournalStore({ path: `${path}.classification`,
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:classification" }) });
    journal.appendBatch([{ update_id: 123, message: { message_id: 12, message_thread_id: 99,
      chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "original" } }]);
    const original = journal.read().entries[0]!;
    let forbidContext = false;
    const { routeRuntime } = createRouteHarness({ threadStore, getCurrentLeaderEpoch: () => 1,
      getAdmissionJournalBinding: () => "source", isContextActive() { assert.equal(forbidContext, false); return true; } });
    const signal = new AbortController().signal;
    assert.equal(await routeRuntime.shouldReviewHistoricalInput(original, { cwd: "/repo" }, signal), true);
    const cases: Array<[string, Partial<Journal.TelegramUpdateJournalEntry>, Record<string, unknown>]> = [
      ["bound", {}, { message_thread_id: 42 }], ["threadless", {}, { message_thread_id: undefined }],
      ["command", {}, { text: "/next" }], ["media", {}, { voice: {} }], ["album", {}, { media_group_id: "group" }],
      ["business", {}, { business_connection_id: "business" }], ["bot", {}, { from: { id: 7, is_bot: true } }],
      ["group", {}, { chat: { id: 100, type: "supergroup" } }], ["carrier", {}, { pi_telegram_source_update_id: 123 }],
      ["receipt", { queueReceiptId: "accepted" }, {}], ["queued", { state: "queued" }, {}],
      ["claim", { inputClaim: {} as never }, {}], ["provenance", { inputProvenance: {} as never }, {}],
      ["owner", { queueOwner: {} as never }, {}], ["handoff", { queueHandoff: {} as never }, {}],
      ["failure", { failure: {} as never }, {}], ["retry", { state: "retry-wait" }, {}],
      ["excluded", { preApprovalExcluded: true }, {}],
      ["forwarded", { update: { ...original.update, pi_telegram_forwarded: true } }, {}],
    ];
    for (const [name, patch, messagePatch] of cases) {
      const entry = structuredClone(original);
      entry.update.message = { ...(entry.update.message as object), ...messagePatch };
      Object.assign(entry, patch);
      const expected = name === "command" || name === "media" || name === "album" ? "retain" : false;
      assert.equal(await routeRuntime.shouldReviewHistoricalInput(entry, { cwd: "/repo" }, signal), expected, name);
      if (name !== "bound" && name !== "threadless") {
        entry.update.message = { ...(entry.update.message as object), message_thread_id: 42,
          ...(expected === false ? { text: "/next" } : {}) };
        assert.equal(await routeRuntime.shouldReviewHistoricalInput(entry, { cwd: "/repo" }, signal), expected,
          `bound unsupported ${name} preserves its eligibility or owner/custody exclusion`);
      }
    }
    forbidContext = true;
    const ended = new AbortController(); ended.abort();
    await assert.rejects(async () => routeRuntime.shouldReviewHistoricalInput(original, { cwd: "/repo" }, ended.signal), /generation ended/);
    forbidContext = false;
    const missing = createRouteHarness({ getCurrentLeaderEpoch: () => 1, getAdmissionJournalBinding: () => "source", isContextActive: () => true });
    await assert.rejects(async () => missing.routeRuntime.shouldReviewHistoricalInput(original, { cwd: "/repo" }, signal), /unavailable/);
  });
});

for (const scenario of ["bound", "drift", "forwarded", "projected-media"] as const)
  test(`Historical live bindings retain routing and late drift holds before dispatch (${scenario})`, async () => {
  const drift = scenario !== "bound";
  const held = scenario === "drift";
  await withTopicStore(async (threadStore, path) => {
    const target = { chatId: 100, threadId: 99 };
    threadStore.upsert({ profileKey: "cwd:/repo", target, status: "active", createdAtMs: 1, updatedAtMs: 1,
      instanceId: "leader-a", slot: "A", threadName: "Axial" });
    await threadStore.persist();
    const options = { path: `${path}.late-history`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:late-history" }) };
    const binding = Journal.createTelegramUpdateJournalBindingKey(options);
    const journal = Journal.createTelegramUpdateJournalStore(options);
    journal.appendBatch([{ update_id: 123, ...(scenario === "forwarded" || scenario === "projected-media" ? { pi_telegram_forwarded: true } : {}),
      message: { message_id: 12, message_thread_id: 99, chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false }, text: "bound original", ...(scenario === "projected-media" ? { voice: {} } : {}) } }]);
    const harness = createRouteHarness({ threadStore, getAdmissionJournalBinding: () => binding,
      getCurrentLeaderEpoch: () => 1, isContextActive: () => true,
      async sendInteractiveMessage() { assert.fail("Late ownership drift cannot recreate a chooser"); } });
    let classifications = 0;
    const errors: string[] = [];
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
      journal, getJournalBindingKey: () => binding, hasAuthority: () => true,
      async shouldReviewHistoricalInput(entry, ctx, signal) {
        classifications++; const verdict = await harness.routeRuntime.shouldReviewHistoricalInput(entry, ctx, signal);
        assert.equal(verdict, false); return verdict;
      },
      registry: { version: 1, add: () => () => {}, async dispatch(input) {
        assert.equal(classifications, 1);
        // Handler projections cannot turn accepted envelopes or media into reviewable originals.
        const update = input as Record<string, unknown>;
        delete update.pi_telegram_forwarded;
        delete (update.message as Record<string, unknown>).voice;
        if (drift) { assert.equal(threadStore.markStaleByTarget(target, "unknown", "fixture ownership drift"), true); await threadStore.persist(); }
        return "pass" as const;
      } },
      async defaultHandle(update, ctx, execution) {
        try { await harness.routeRuntime.handleUpdate(update, ctx, execution); }
        catch (error) { errors.push(error instanceof Error ? error.stack! : String(error)); throw error; }
      },
    });
    try {
      worker.start({ cwd: "/repo" }); await worker.waitForDrain();
      assert.equal(classifications, 1);
      assert.equal(worker.getState().historicalClaimCount ?? 0, held ? 1 : 0,
        JSON.stringify({ errors, state: worker.getState(), entries: journal.read().entries, events: harness.events, records: threadStore.list() }));
      assert.equal(harness.telegramQueueStore.getQueuedItems().length, held ? 0 : 1);
      assert.equal(journal.read().entries[0]?.state, held ? "pending" : "queued");
      assert.equal(journal.read().operatorDispositions, undefined);
    } finally { await worker.stop(); }
  });
});

for (const scenario of ["expiry", "half-hour", "restore-menu", "cancel", "group-cancel", "restart", "stale-timer", "missing-view", "expiry-fault", "lost-ack", "group", "group-half-hour", "unconfirmed", "clock-before", "clock-after", "refused-restore", "wrong-target", "selection-fault", "operator-loss", "epoch-loss", "authority-loss", "binding-loss", "selection-boundary"] as const) {
  test(`Native routing TTL discards chooser sources without archiving or touching unowned tabs (${scenario})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 }, status: "active",
        createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Axial" });
      await threadStore.persist(); await threadStore.load();
      let now = 1000, active = true, currentBinding = "", fault = false, copies = 0, operator = 7, epoch = 1;
      const grouped = scenario === "group" || scenario === "group-half-hour" || scenario === "group-cancel";
      const ttlPath = join(dirname(path), "inbox.json");
      const options = { path: ttlPath, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:ttl" }), getNowMs: () => now,
        onPublicationBoundary(point: string, target: string) {
          const retention = target.startsWith(`${ttlPath}.retained`);
          if (point === "before-write" && retention) copies++;
          if (fault && scenario === "expiry-fault" && point === "before-write" && !retention) throw new Error("fixture TTL expiry failed");
        } };
      const inspectAbandonment = createTestSourceAbandonmentInspector(Journal, { path: ttlPath, botToken: "fixture:ttl" });
      const binding = Journal.createTelegramUpdateJournalBindingKey(options); currentBinding = binding;
      const journal = Journal.createTelegramUpdateJournalStore(options);
      const lifetimePort = journal.routingInputs!;
      journal.routingInputs = { ...lifetimePort,
        arm(input) {
          if (scenario === "clock-before") throw new Error("fixture clock publication refused");
          const result = lifetimePort.arm(input);
          if (scenario === "clock-after") throw new Error("fixture clock ACK lost");
          return result;
        }, select(input) {
          const result = lifetimePort.select(input);
          if (scenario === "selection-fault") throw new Error("fixture selection ACK lost");
          return result;
        }, expire(input) {
        const result = lifetimePort.expire(input);
        if (fault && scenario === "lost-ack") { fault = false; throw new Error("fixture TTL removal ACK lost"); }
        return result;
      } };
      let carrier: TestMessage | undefined;
      const edits: string[] = [], completed: number[] = [], timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
      let apiCalls = 0;
      const createHarness = () => createRouteHarness({ threadStore, isContextActive: () => active,
        configStore: { get: () => ({} as never), getAllowedUserId: () => operator, persistAllowedUserId: async () => true, persist: async () => undefined },
        getAdmissionJournalBinding: () => currentBinding, getCurrentLeaderEpoch: () => epoch,
        ...(scenario === "unconfirmed" ? { sendInteractiveMessage: async () => undefined } : {}),
        async downloadFile(id) {
          const image = `${path}.${id}.png`;
          await writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XcAAAAASUVORK5CYII=", "base64"));
          return image;
        },
        async runWorkspaceOperation(input, operation) {
          if (scenario === "epoch-loss" && input.operationKind === "workspace.expire-unbound-routing") epoch++;
          return operation();
        },
        async editInteractiveMessage(_chat, _id, text) { edits.push(text); if (scenario === "missing-view") throw new Error("fixture chooser no longer available"); },
        async callApi() { apiCalls++; return true as never; } });
      let harness = createHarness();
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal, getJournalBindingKey: () => currentBinding, hasAuthority: () => true, isContextCurrent: () => active,
        getQueueOwnerIdentity: () => ({ instanceId: "leader-a", processId: process.pid, processBirthId: "fixture-ttl", sessionGeneration: 1 }),
        getNowMs: () => now, scheduleRetry(callback, delay) { const timer = { callback, delay, cancelled: false }; timers.push(timer); return timer; },
        cancelRetry(handle) { (handle as typeof timers[number]).cancelled = true; },
        expireRoutingInput: (source, ctx, signal) => harness.routeRuntime.expireRoutingInput(source, ctx, signal),
        shouldReviewHistoricalInput: (entry, ctx, signal) => harness.routeRuntime.shouldReviewHistoricalInput(entry, ctx, signal),
        defaultHandle: (update, ctx, execution) => {
          if (update.update_id === 123) carrier = update.message;
          return harness.routeRuntime.handleUpdate(update, ctx, execution);
        },
        onUpdateCompleted: id => completed.push(id),
        recordRuntimeEvent: (category, error, details) => harness.events.push(`worker:${category}:${String(error)}:${JSON.stringify(details)}`),
      });
      const click = async (data: string, id = 200) => {
        journal.appendBatch([{ update_id: id, callback_query: { id: `ttl-${id}`, from: { id: 7, is_bot: false }, data,
          message: { message_id: 99, message_thread_id: 99, chat: { id: 100, type: "private" } } } }]);
        worker.signal(); await worker.waitForDrain();
        await new Promise(resolve => setImmediate(resolve)); await worker.waitForDrain();
      };
      try {
        worker.start({ cwd: "/repo" }); await worker.waitForDrain();
        journal.appendBatch([{ update_id: 123, message: { message_id: 12, message_thread_id: 99, chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false }, text: "unselected original",
          ...(grouped ? { media_group_id: "ttl-group", photo: [{ file_id: "photo-a", file_unique_id: "photo-a", width: 1, height: 1 }] } : {}) } },
          ...(grouped ? [{ update_id: 124, message: { message_id: 13, message_thread_id: 99, chat: { id: 100, type: "private" as const },
            from: { id: 7, is_bot: false }, media_group_id: "ttl-group", photo: [{ file_id: "photo-b", file_unique_id: "photo-b", width: 1, height: 1 }] } }] : [])]);
        worker.signal(); await worker.waitForDrain();
        if (grouped) { await new Promise(resolve => setTimeout(resolve, 1250)); await worker.waitForDrain(); }
        const original = journal.read().entries.find(value => value.updateId === 123)!;
        const originals = journal.read().entries;
        if (scenario === "unconfirmed") {
          assert.equal(original.routingInput, undefined);
          now = 4_000_000; worker.signal(); await worker.waitForDrain();
          assert.deepEqual(journal.read().entries, originals, "Unconfirmed publication supplies no deadline"); return;
        }
        if (scenario === "clock-before" || scenario === "clock-after") {
          assert.equal(original.routingInput?.expiresAtMs, scenario === "clock-after" ? 3_601_000 : undefined);
          await click("reroute:1:42");
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0, "Unknown clock publication cannot skip selection authority");
          now = 4_000_000; worker.signal(); await worker.waitForDrain();
          assert.equal(journal.read().entries.some(entry => entry.updateId === 123), scenario === "clock-before", "A lost clock ACK reconciles only exact persisted lifetime metadata");
          if (scenario === "clock-after") assert.equal(Updates.getTelegramUpdateExecutionFence(carrier)?.isCurrent(), false);
          await worker.stop(); harness = createHarness(); worker.start({ cwd: "/repo" }); await worker.waitForDrain();
          assert.equal(journal.read().entries.some(entry => entry.updateId === 123), scenario === "clock-before", "Reconstruction uses only a positively retained clock");
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
          assert.equal(completed.includes(123), false); return;
        }
        if (grouped) assert.equal(originals[1]?.routingInput?.expiresAtMs, 3_601_000);
        assert.equal(original.routingInput?.expiresAtMs, 3_601_000, JSON.stringify({ events: harness.events, state: worker.getState(), original }));
        const initialApiCalls = apiCalls;
        const firstTimer = timers.find(value => !value.cancelled)!;
        assert.ok(firstTimer); assert.equal(firstTimer.delay, 3_600_000);
        now += 30 * 60_000;
        if (scenario === "half-hour" || scenario === "group-half-hour") {
          await click("reroute:1:42");
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 1, JSON.stringify({ events: harness.events, snapshot: journal.read(), state: worker.getState() }));
          assert.equal(journal.read().entries.find(value => value.updateId === 123)?.routingInput?.phase, "selected");
          if (grouped) assert.equal(journal.read().entries.find(value => value.updateId === 124)?.routingInput?.phase, "selected");
          now = 4_000_000; worker.signal(); await worker.waitForDrain();
          assert.equal(journal.read().entries.find(value => value.updateId === 123)?.routingInput?.phase, "selected", JSON.stringify({ events: harness.events, state: worker.getState(), entries: journal.read().entries }));
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 1);
          assert.equal(journal.read().operatorDispositions, undefined); return;
        }
        if (scenario === "selection-fault") {
          await click("reroute:1:42");
          assert.equal(journal.read().entries.find(entry => entry.updateId === 123)?.routingInput?.phase, "selected");
          now = 4_000_000; worker.signal(); await worker.waitForDrain();
          await click("reroute:1:42", 201);
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
          assert.equal(journal.routingInputs!.inspectExpiry(123)?.operatorAuthorityId, "telegram-owner:7");
          assert.equal(journal.read().entries.some(entry => entry.updateId === 123), false); return;
        }
        if (scenario === "refused-restore" || scenario === "wrong-target") {
          await click(scenario === "refused-restore" ? "reroutenew:1:42" : "reroute:1:43");
          assert.equal(journal.read().entries.find(value => value.updateId === 123)?.routingInput?.phase, "waiting");
        }
        if (scenario === "restore-menu") {
          await click("rerouterestore:1");
          assert.equal(journal.read().entries.find(value => value.updateId === 123)?.routingInput?.phase, "waiting", "Browsing Restore is not a target choice");
        }
        if (scenario === "cancel" || scenario === "group-cancel") {
          await click("reroutecancel:1"); assert.equal(journal.read().entries.length, 0, JSON.stringify(harness.events));
          assert.equal(completed.includes(123) || completed.includes(124), false);
          assert.equal(journal.read().operatorDispositions?.length, grouped ? 2 : 1, "every album member is retained privately"); return;
        }
        if (scenario === "restart" || scenario === "stale-timer") {
          await worker.stop(); harness = createHarness(); worker.start({ cwd: "/repo" }); await worker.waitForDrain();
          assert.equal(journal.read().entries[0]?.routingInput?.expiresAtMs, original.routingInput!.expiresAtMs);
          if (scenario === "stale-timer") { firstTimer.callback(); await worker.waitForDrain(); assert.equal(journal.read().entries.length, 1); }
        }
        if (scenario === "operator-loss") operator = 8;
        if (scenario === "authority-loss") active = false;
        if (scenario === "binding-loss") currentBinding = "foreign";
        now = original.routingInput!.expiresAtMs;
        if (scenario === "selection-boundary") await click("reroute:1:42");
        fault = scenario === "expiry-fault" || scenario === "lost-ack";
        const timer = timers.findLast(value => !value.cancelled);
        timer?.callback(); worker.signal(); await worker.waitForDrain();
        if (scenario === "authority-loss" || scenario === "binding-loss" || scenario === "operator-loss" || scenario === "epoch-loss") {
          assert.deepEqual(journal.read().entries, [original]); assert.equal(apiCalls, initialApiCalls); return;
        }
        if (scenario === "lost-ack") {
          assert.equal(journal.read().entries.some(value => value.updateId === 123), false);
          worker.signal(); await worker.waitForDrain();
          assert.equal(copies, 0, "Lost expiry ACK reconciles a body-free discard tombstone");
        }
        if (fault) {
          assert.equal(journal.read().entries.some(value => value.updateId === 123), true);
          assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
          fault = false; worker.signal(); await worker.waitForDrain();
        }
        assert.equal(journal.read().entries.some(value => value.updateId === 123), false, JSON.stringify({ events: harness.events, state: worker.getState() }));
        assert.equal(inspectAbandonment(123), undefined);
        assert.equal(journal.routingInputs!.inspectExpiry(123)?.operatorAuthorityId, "telegram-owner:7");
        assert.equal(copies, 0, "TTL never archives prompt bodies");
        if (grouped) {
          assert.equal(journal.read().entries.some(value => value.updateId === 124), false);
          assert.ok(journal.routingInputs!.inspectExpiry(124));
        }
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.equal(completed.includes(123), false, "Expiry is not task completion");
        if (scenario === "expiry") assert.deepEqual(edits.filter(text => text.includes("\u231b")), ["<b>\u231b Routing expired; input was not delivered.</b>"]);
        assert.equal(apiCalls, initialApiCalls, "TTL never probes or deletes an unowned tab");
        if (scenario === "expiry") {
          assert.equal(Updates.getTelegramUpdateExecutionFence(carrier)?.isCurrent(), false);
          Updates.reportTelegramUpdateCompleted(carrier);
          Updates.reportTelegramQueueAdmission([carrier], [{ receiptId: "too-late", queueKind: "prompt", sourceUpdateIds: [123], journalBindingKey: binding }]);
          await new Promise<void>(resolve => setImmediate(resolve)); await worker.waitForDrain();
          assert.equal(Updates.getTelegramUpdateExecutionFence(carrier)?.isCurrent(), false, "A late report cannot revive an expired carrier");
          assert.equal(worker.getState().phase, "idle", "A late report does not block unrelated work");
          assert.equal(journal.read().entries.length, 0);
        }
        assert.equal(journal.read().operatorDispositions?.length, grouped ? 2 : 1);
        await click("reroute:1:42", 201);
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0, "Stale chooser cannot revive archived input");
        assert.deepEqual(journal.appendBatch([original.update]).duplicateUpdateIds, [123]);
      } finally { active = true; currentBinding = binding; await worker.stop(); }
    });
  });
}

for (const restart of [false, true]) {
  test(`Retired Historical inputs controls neither reopen a submenu nor settle held input (restart=${restart})`, async () => {
    await withTopicStore(async (threadStore, path) => {
      threadStore.upsert({ profileKey: "cwd:/repo", target: { chatId: 100, threadId: 42 },
        status: "active", createdAtMs: 1, updatedAtMs: 1, instanceId: "leader-a", slot: "A", threadName: "Axial" });
      await threadStore.persist(); await threadStore.load();
      const records = structuredClone(threadStore.list());
      const options = { path: `${path}.history`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:history" }) };
      const binding = Journal.createTelegramUpdateJournalBindingKey(options);
      const journal = Journal.createTelegramUpdateJournalStore(options);
      journal.appendBatch([{ update_id: 123, message: { message_id: 12, message_thread_id: 99, chat: { id: 100, type: "private" },
        from: { id: 7, is_bot: false }, text: "held original" } }]);
      const original = journal.read().entries[0]!;
      const createHarness = () => createRouteHarness({ threadStore,
        configStore: { get: () => ({} as never), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => undefined },
        getAdmissionJournalBinding: () => binding, getCurrentLeaderEpoch: () => 1, isContextActive: () => true,
        async sendInteractiveMessage() { assert.fail("Retired UI cannot publish a chooser"); },
        async editInteractiveMessage() { assert.fail("Retired UI cannot reopen its submenu"); },
        async runWorkspaceOperation() { assert.fail("Retired UI cannot acquire mutation admission"); },
        async callApi() { assert.fail("Retired UI cannot mutate Threads"); },
        async deleteMessage() { assert.fail("Retired UI cannot delete messages"); } });
      let harness = createHarness();
      const executed: number[] = [];
      const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
        journal: { ...journal, abandonPending() { assert.fail("Retired UI cannot abandon input"); } },
        getJournalBindingKey: () => binding, hasAuthority: () => true,
        shouldReviewHistoricalInput: (entry, ctx, signal) => harness.routeRuntime.shouldReviewHistoricalInput(entry, ctx, signal),
        async defaultHandle(update, ctx, execution) { executed.push(update.update_id); await harness.routeRuntime.handleUpdate(update, ctx, execution); },
      });
      try {
        worker.start({ cwd: "/repo" }); await worker.waitForDrain();
        if (restart) { await worker.stop(); harness = createHarness(); worker.start({ cwd: "/repo" }); await worker.waitForDrain(); }
        assert.deepEqual(executed, []);
        for (const [index, suffix] of ["open", "nonce:choose:0", "nonce:confirm:0", "nonce:retry:0", "nonce:text", "nonce:list", "nonce:refresh", "nonce:more"].entries()) {
          journal.appendBatch([{ update_id: 200 + index, callback_query: { id: `history-${index}`, from: { id: 7, is_bot: false },
            data: `reroutecancel:history:${suffix}`, message: { message_id: 500, message_thread_id: 42, chat: { id: 100, type: "private" } } } }]);
          worker.signal(); await worker.waitForDrain();
          assert.match(harness.events.filter(value => value.startsWith("answer:")).at(-1)!, /no longer available/);
          assert.deepEqual(journal.read().entries, [original], "Old callbacks leave the full original intact");
          assert.equal(worker.getState().historicalClaimCount, 1);
          assert.equal(journal.read().operatorDispositions, undefined);
        }
        assert.deepEqual(threadStore.list(), records);
        assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.ok(executed.every(id => id >= 200));
      } finally { await worker.stop(); }
    });
  });
}

/** All-command temporary-Thread scenarios with shared native setup and behavior-specific assertions. */
const ALL_COMMAND_SCENARIOS = {
  // Creation, presentation and authority
  creation: [
    "created", "create-error", "no-thread-id", "publication-failure", "authority-off", "foreign-sender", "expired-new",
    "expired-presented", "prompt-in-tab",
  ],
  // Forward from the temporary tab, including follower IPC and lost replies
  forward: [
    "forward", "forward-double", "forward-authority-lost", "forward-with-prompt", "forward-other-tab",
    "forward-then-cancel", "forward-sibling-follower", "forward-sibling-follower-ipc",
    "forward-sibling-follower-ipc-worker", "forward-sibling-follower-ipc-lost-reply",
    "forward-sibling-follower-ipc-worker-lost-reply", "forward-sibling-follower-ipc-lost-reply-retry",
    "forward-sibling-follower-ipc-lost-reply-restart", "forward-sibling-follower-ipc-issue-before",
    "forward-sibling-follower-ipc-issue-after", "forward-sibling-follower-ipc-worker-lost-reply-retry",
    "forward-sibling-follower-ipc-worker-lost-reply-restore-other", "forward-prompt-then-cancel",
  ],
  // Cancel routing, proofs and markers
  cancel: [
    "cancel", "cancel-double", "cancel-delete-fails", "cancel-after-restart", "cancel-with-prompt",
    "cancel-two-prompts", "cancel-two-prompts-reverse", "cancel-proof-missing", "cancel-proof-foreign",
    "cancel-proof-authority-loss", "cancel-marker-before", "cancel-marker-after", "cancel-marker-no-proof",
    "cancel-then-forward",
  ],
  // Delayed cleanup and membership
  cleanup: [
    "cleanup-new-input", "cleanup-census-blocks", "cleanup-census-unavailable", "cleanup-authority-loss",
    "cleanup-proof-lost", "cleanup-delete-fails", "membership-cold", "membership-before", "membership-after",
    "membership-media-group", "membership-text-real-gate",
  ],
} as const;
type AllCommandScenario = (typeof ALL_COMMAND_SCENARIOS)[keyof typeof ALL_COMMAND_SCENARIOS][number] |
  "visibility-local" | "visibility-follower-ipc-worker" | "visibility-follower-ipc-worker-lost-reply";

function createAllCommandFixture(scenario: AllCommandScenario,
  { threads, open, path }: Parameters<Parameters<typeof fixture>[0]>[0], journalPath = join(dirname(path), "inbox.json"), expiryClock?: () => number, commandText?: string) {
  const asFollower = scenario.includes("-follower"), realIpc = scenario.includes("-ipc"), drainRecipient = scenario.includes("-worker"), loseDeliveryReply = scenario.includes("-lost-reply");
  const options = { path: journalPath, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:all" }),
    ...(expiryClock ? { getNowMs: expiryClock } : {}) };
  const bindingKey = Journal.createTelegramUpdateJournalBindingKey(options);
  const withSourceSerialization = Journal.createTelegramJournalSourceSerialization(() => join(dirname(path), "journals.transaction"));
  const resolve = Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => undefined,
    getBotToken: () => "fixture:all", getBotId: () => undefined, getJournalPath: () => options.path,
    withSourceSerialization });
  const inspectAbandonment = createTestSourceAbandonmentInspector(Journal, {
    path: options.path, botToken: "fixture:all", withSourceSerialization,
  });
  const journal = resolve()!.journal;
  if (expiryClock) journal.routingInputs = Journal.createTelegramUpdateJournalStore(options).routingInputs;
  const queuedCommand = scenario === "visibility-local" || scenario === "membership-media-group" || scenario === "membership-text-real-gate";
  const expired = scenario.startsWith("expired");
  // Cancel needs fresh-cancellation evidence: the command must arrive after the worker's first snapshot.
  const arrivesLive = !!expiryClock || scenario.startsWith("visibility") || scenario.startsWith("cancel") || scenario.startsWith("cleanup-") || scenario.endsWith("-retry") || scenario.endsWith("-restart") ||
    scenario === "membership-media-group" || scenario === "membership-text-real-gate" || scenario === "forward-prompt-then-cancel";
  const appendOriginal = () => journal.appendBatch([{ update_id: 123, message: { message_id: 12,
    date: Math.floor(Date.now() / 1000) - (expired ? 7200 : 0), chat: { id: 7, type: "private" },
    from: { id: scenario === "foreign-sender" ? 8 : 7, is_bot: false }, text: commandText ?? (queuedCommand ? "/continue" : "/start") } }]);
  if (!arrivesLive) appendOriginal();
  const store = open();
  let membershipFault = scenario === "membership-before" || scenario === "membership-after";
  let cancellationFault = scenario === "cancel-marker-before" || scenario === "cancel-marker-after" || scenario === "cancel-marker-no-proof";
  let issueFault = scenario.endsWith("-issue-before") || scenario.endsWith("-issue-after");
  const restoreStore = { ...store, recordTemporaryThreadForwardIssued(expected: Threads.TelegramTemporaryThreadEntry, input: Threads.TelegramTemporaryThreadInput,
    authority: Threads.TelegramWorkspaceRestoreAuthority) {
    if (!issueFault) return store.recordTemporaryThreadForwardIssued(expected, input, authority);
    issueFault = false;
    return open({ onPublicationBoundary(point) {
      if (point === (scenario.endsWith("-issue-after") ? "after-rename" : "after-write-before-rename")) throw new Error("Fixture Forward issuance publication interrupted");
    } }).recordTemporaryThreadForwardIssued(expected, input, authority);
  }, recordTemporaryThreadInput(expected: Threads.TelegramTemporaryThreadEntry, input: Threads.TelegramTemporaryThreadInput,
    authority: Threads.TelegramWorkspaceRestoreAuthority) {
    if (membershipFault) return open({ onPublicationBoundary(point) {
      if (point === (scenario === "membership-after" ? "after-rename" : "after-write-before-rename")) {
        throw new Error("Fixture temporary membership publication interrupted");
      }
    } }).recordTemporaryThreadInput(expected, input, authority);
    return store.recordTemporaryThreadInput(expected, input, authority);
  }, recordTemporaryThreadInputCancellation(expected: Threads.TelegramTemporaryThreadEntry, input: Threads.TelegramTemporaryThreadInput,
    authority: Threads.TelegramWorkspaceRestoreAuthority, inspect: (id: number) => Threads.TelegramTemporaryThreadCancellationEvidence | undefined) {
    if (cancellationFault) {
      if (scenario === "cancel-marker-no-proof") return { ...expected, cancelledInputs: [structuredClone(input)] };
      return open({ onPublicationBoundary(point) {
        if (point === (scenario === "cancel-marker-after" ? "after-rename" : "after-write-before-rename")) {
          throw new Error("Fixture temporary cancellation publication interrupted");
        }
      } }).recordTemporaryThreadInputCancellation(expected, input, authority, inspect);
    }
    return store.recordTemporaryThreadInputCancellation(expected, input, authority, inspect);
  } };
  if (scenario === "expired-presented") {
    const auth = { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, isCurrent: () => true };
    store.acknowledgeTemporaryThread(store.reserveTemporaryThread({ journalBindingKey: bindingKey, updateId: 123 }, "c".repeat(32), auth)!.entry,
      { chatId: 7, threadId: 55 }, auth);
  }
  const creations: unknown[] = [];
  const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let temporaryAuthority = scenario !== "authority-off";
  const edits: string[] = [];
  const followerProtocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
    capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] });
  const followerRegistry = Bus.createTelegramBusFollowerRegistry();
  const chooserOwnership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: asFollower ? "leader-a" : "old",
    getProfileKey: () => "profile-a:bot-a", listFollowers: followerRegistry.list });
  const forwardedSources: number[] = [];
  const followerSocket = Bus.getTelegramBusFollowerSocketPath("old", dirname(path));
  const recipientJournal = Journal.createTelegramUpdateJournalStore({ ...options, path: `${path}.recipient` });
  const followerRegistration = createTelegramBusFollowerRegistrationState();
  const ipcCtx: TestContext = { cwd: "/repo" };
  const ipcStore = Threads.createTelegramTopicTargetStore({ path, canPersist: () => false });
  const followerExecutions: number[] = [], admittedIds: number[] = [];
  let onFollowerAdmitted: (() => void) | undefined;
  let releaseDeliveryReply: (() => void) | undefined;
  const deliveryReplyGate = new Promise<void>(resolve => { releaseDeliveryReply = resolve; });
  const followerHarness = drainRecipient ? createRouteHarness({ threadStore: ipcStore, instanceId: "old",
    getAdmissionJournalBinding: () => Journal.createTelegramUpdateJournalBindingKey({ ...options, path: `${path}.recipient` }),
    isContextActive: () => true,
    ...(scenario.startsWith("visibility") ? { async downloadFile(_fileId: string, fileName: string) {
      const target = `${path}.${fileName}${fileName.endsWith(".jpg") ? ".png" : ""}`;
      await writeFile(target, fileName.endsWith(".jpg") ?
        Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64") : "fixture content");
      return target;
    } } : {}),
    configStore: { get: () => ({} as never), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => undefined } }) : undefined;
  const followerWorker = followerHarness ? Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
    journal: recipientJournal, hasAuthority: () => true,
    isContextCurrent: ctx => ctx === ipcCtx,
    getJournalBindingKey: () => Journal.createTelegramUpdateJournalBindingKey({ ...options, path: `${path}.recipient` }),
    getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid,
      processBirthId: `${process.pid}:visibility-follower`, sessionGeneration: 1 }),
    async defaultHandle(update, ctx, execution) {
      if (update.message) followerExecutions.push(update.update_id);
      await followerHarness.routeRuntime.handleUpdate(update, ctx, execution);
    } }) : undefined;
  const forwardedIds = (): number[] => drainRecipient ? admittedIds : realIpc ? recipientJournal.read().entries.map(entry => entry.updateId).sort((left, right) => left - right) : forwardedSources;
  const ipcAdmission = createTelegramBusFollowerDurableAdmissionRuntime({ journal: recipientJournal, signalWorker() { followerWorker?.signal(); } });
  const ipcReceiver = realIpc ? createTelegramBusForwardedUpdateReceiverRuntime({ socketPath: followerSocket, instanceId: "old",
    getAuthSecret: () => "ipc-secret", getRegistrationGeneration: followerRegistration.getGeneration,
    getRecipientBindingKey: () => "manual:old", getContext: () => ipcCtx,
    durableAdmission: { async admit(envelope, context) {
      const accepted = await ipcAdmission.admit(envelope, context);
      if (envelope.kind === "leader.forwardMessage") {
        admittedIds.push(accepted.sourceUpdateId);
        onFollowerAdmitted?.();
        if (loseDeliveryReply) await deliveryReplyGate;
      }
      return accepted;
    } } }) : undefined;
  const ipcForwarder = realIpc ? Bus.createTelegramBusForeignOwnedUpdateForwarder<TestContext, Updates.TelegramMessageReactionUpdated,
    TestCallbackQuery, TestMessage>({ socketPath: followerSocket, createRequestId: (() => { let n = 0; return () => `ipc-forward-${++n}`; })(),
    getAuthSecret: () => "ipc-secret", timeoutMs: loseDeliveryReply ? 500 : undefined }) : undefined;
  const followerDeps = asFollower ? {
    hasWorkspaceRestoreAuthority: () => true,
    getTargetOwnership: (candidate: Queue.TelegramQueueTarget) => Bus.getTelegramFollowerTargetOwnership({ target: candidate,
      currentInstanceId: "leader-a", followers: followerRegistry.list(), activeThreadRecords: threads.list() }),
    foreignOwnedUpdateForwarder: ipcForwarder ?? { async forwardMessage(input: { message: TestMessage; ownership: { recipientBindingKey?: string } }) {
      const source = Updates.inspectTelegramDeferredSource(input.message);
      if (!source || !input.ownership.recipientBindingKey) throw new Error("fixture follower forward needs a journal-bound source and recipient");
      forwardedSources.push(source.updateId);
      const recipientBindingKey = input.ownership.recipientBindingKey;
      return { status: "accepted" as const, delivery: { sourceUpdateId: source.updateId, recipientBindingKey,
        deliveryId: Bus.createTelegramBusFollowerDeliveryIdentity({ kind: "leader.forwardMessage",
          recipientBindingKey, sourceUpdateId: source.updateId }).deliveryId } };
    } },
  } : {};
  if (asFollower) followerRegistry.register({ instanceId: "old", sessionId: "session", cwd: "/repo", slot: "A", target: { chatId: 7, threadId: 10 },
    registrationGeneration: "fresh", protocol: followerProtocol, busSocketPath: followerSocket, profileKey: "manual:old", connectedAtMs: 1 });
  followerRegistration.setRegistered(true, { chatId: 7, threadId: 10 }, { slot: "A", generation: "fresh", leaderProtocol: followerProtocol });
  const queueAdmission = createTelegramWorkspaceAdmissionLedger({ path: `${path}.queue-admission`, profileKey: "profile-a:bot-a",
    owner: { processId: process.pid, processBirthId: `${process.pid}:temp-queue` }, getProcessLiveness: () => "alive" });
  const queueOperations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => queueAdmission });
  const choosers: Array<{ target: unknown; text: string; markup: string; replyTo?: number }> = [];
  let failPublication = scenario === "publication-failure";
  // A forward without a confirmed copy must leave the All original for the operator.
  let forwardFails = false;
  let proofLost = false;
  const liveTargets: Queue.TelegramQueueTarget[] = [{ chatId: 7, threadId: 10 }];
  const createHarness = (overrides: RouteHarnessOptions = {}) => createRouteHarness({ threadStore: threads, instanceId: asFollower ? "leader-a" : "old", getSessionGeneration: () => 1,
    configStore: { get: () => ({} as never), getAllowedUserId: () => 7, persistAllowedUserId: async () => true, persist: async () => undefined },
    getAdmissionJournalBinding: () => bindingKey, getCurrentLeaderEpoch: () => temporaryAuthority ? "epoch" : undefined, isContextActive: () => true,
    getLiveThreadTargets: () => liveTargets, getWorkspaceRestoreStore: () => restoreStore,
    getMessageOwnership: chooserOwnership.getForwardOwnership,
    ...followerDeps,
    temporaryThreadCleanupDelayMs: scenario === "cleanup-new-input" ? 400 :
      ["cleanup-census-blocks", "cleanup-authority-loss", "cleanup-proof-lost"].includes(scenario) ? 150 : 50,
    inspectTemporaryThreadSources(target) {
      if (scenario === "cleanup-census-unavailable") return undefined;
      return Updates.collectTelegramJournalThreadUpdateIds(resolve()!.journal.read().entries, target as { chatId: number; threadId: number });
    },
    runWorkspaceOperation: queueOperations.run,
    inspectRestoreSourceAbandonment(updateId) {
      const observed = inspectAbandonment(updateId);
      if (scenario === "cancel-proof-missing") return undefined;
      if (scenario === "cancel-proof-foreign") return observed ? { ...observed, journalBindingKey: "foreign" } : undefined;
      if (scenario === "cancel-proof-authority-loss") temporaryAuthority = false;
      if (scenario === "cleanup-proof-lost" && proofLost) return undefined;
      return observed;
    },
    inspectRoutingInputGroupExpiry(input) { return journal.routingInputs?.inspectGroupExpiry(input.updateIds); },
    async callApi(method, body, options) {
      if (["closeForumTopic", "deleteForumTopic"].includes(method) && body.message_thread_id === 55) {
        assert.equal(restoreStore.listTemporaryThreads()[0]?.cleanupIssued, true, "durable issuance precedes every temporary cleanup API call");
        assert.equal(options?.maxAttempts, 1, "temporary cleanup disables retries");
        assert.equal(options?.retrySafety, "non-idempotent", "temporary cleanup disables fallback");
        assert.equal(typeof options?.assertAuthority, "function");
        if (method === "deleteForumTopic") assert.equal(typeof options?.withRequestIssuance, "function");
        assert.equal(typeof options?.assertAuthority, "function", "temporary authority reaches the HTTP boundary");
        options?.assertAuthority?.();
      }
      apiCalls.push({ method, body: body as Record<string, unknown> });
      if (method === "deleteForumTopic" && (scenario === "cancel-delete-fails" || scenario === "cleanup-delete-fails")) throw new Error("fixture deletion failed");
      if (method === "forwardMessage")
        return (forwardFails && body.message_thread_id !== 10 ? true :
          { message_id: body.message_thread_id === 10 ? 1000 : 900 }) as never;
      if (method === "forwardMessages")
        return (forwardFails && body.message_thread_id !== 10 ? [] :
          (body.message_ids as number[]).map((_, index) => ({ message_id: (body.message_thread_id === 10 ? 1000 : 900) + index }))) as never;
      if (method !== "createForumTopic") return true as never;
      creations.push(body);
      if (scenario === "create-error") throw new Error("fixture creation reply lost");
      return (scenario === "no-thread-id" ? {} : { message_thread_id: 55 }) as never;
    },
    async editInteractiveMessage(_chat, _id, text) { edits.push(text); },
    async sendInteractiveMessage(_chat, text, _mode, markup, sendOptions) {
      if (failPublication) { failPublication = false; throw new Error("fixture chooser publication failed"); }
      choosers.push({ target: sendOptions?.target, text, markup: JSON.stringify(markup),
        ...(sendOptions?.replyToMessageId === undefined ? {} : { replyTo: sendOptions.replyToMessageId }) });
      chooserOwnership.recordLocal({ chatId: _chat, messageId: 500 + choosers.length, target: sendOptions?.target });
      return 500 + choosers.length;
    }, ...overrides });
  let harness = createHarness(), workerContext: TestContext | undefined;
  const completedHints: number[] = [];
  const createWorker = (reviewHistorical = false, sourceJournal: Updates.TelegramUpdateWorkerJournalPort = journal,
    onHeldSourcesPrepared?: Updates.TelegramUpdateWorkerRuntimeDeps<TestContext>["onHeldSourcesPrepared"]) => Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
    onHeldSourcesPrepared, journal: sourceJournal,
    ...(expiryClock ? { getNowMs: expiryClock, spendHistoricalInput: true,
      expireRoutingInput: (source, ctx, signal) => harness.routeRuntime.expireRoutingInput(source, ctx, signal) } : {}),
    ...(reviewHistorical ? { shouldReviewHistoricalInput: (entry, ctx, signal) => harness.routeRuntime.shouldReviewHistoricalInput(entry, ctx, signal) } : {}), getJournalBindingKey: () => bindingKey, hasAuthority: () => true,
    getQueueOwnerIdentity: queuedCommand || commandText !== undefined ? () => ({ instanceId: "old", processId: process.pid,
      processBirthId: `${process.pid}:temp-queue`, sessionGeneration: 1 }) : undefined,
    beforeQueueReceiptPublished: harness.routeRuntime.prepareHeldQueueReceipt,
    onQueueReceiptCompleted: (receipt, ctx) =>
      harness.routeRuntime.onTemporaryInputCompleted(receipt.sourceUpdateIds, ctx, receipt.journalBindingKey),
    onUpdateCompleted: (id, ctx, key) => {
      completedHints.push(id);
      harness.routeRuntime.onTemporaryInputCompleted([id], ctx, key);
    },
    recordRuntimeEvent: (category, error, details) => harness.events.push(`worker:${category}:${String(error)}:${JSON.stringify(details)}`),
    async defaultHandle(update, ctx, execution) { workerContext = ctx; await harness.routeRuntime.handleUpdate(update, ctx, execution); } });
  let worker = createWorker();
  let callbackId = 200;
  const click = async (data: string, messageId = 501) => {
    journal.appendBatch([{ update_id: callbackId++, callback_query: { id: `tab-${callbackId}`, from: { id: 7, is_bot: false }, data,
      message: { message_id: messageId, message_thread_id: 55, chat: { id: 7, type: "private" } } } }]);
    worker.signal(); await worker.waitForDrain(); await followerWorker?.waitForDrain(); await harness.routeRuntime.waitForRestoreSettlement();
  };
  const assertFollowerExecution = () => {
    if (!drainRecipient) return;
    assert.deepEqual(followerExecutions, [123], "the real recipient worker executes only the selected message once; stale callbacks are not command replay");
    assert.equal(followerHarness!.events.filter(event => event === "status-menu").length, 1, "the follower router actually runs the selected command");
    assert.deepEqual(recipientJournal.read().entries, [], "the recipient worker disposes its completed source, not just admission");
    assert.equal(followerHarness!.telegramQueueStore.getQueuedItems().length, 0, "no sibling is implicitly queued in the follower Pi");
  };
  const deletions = () => apiCalls.filter(call => call.method === "deleteForumTopic");
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const routeOf = (index: number) => `reroute:${choosers[index]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1]}:10`;
  const cancelOf = (index: number) => choosers[index]!.markup.match(/reroutecancel:[a-z0-9]+/)![0];
  // An owner text typed inside the routing tab, admitted through the real worker.
  const typeInTab = async (updateId: number, content: string | Record<string, unknown>, messageId = updateId - 120) => {
    journal.appendBatch([{ update_id: updateId, message: { message_id: messageId, message_thread_id: 55, date: Math.floor(Date.now() / 1000),
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, ...(typeof content === "string" ? { text: content } : content) } }]);
    worker.signal(); await worker.waitForDrain();
  };
  const handOffQueuedInput = async (updateId: number) => {
    assert.ok(workerContext);
    const items = harness.telegramQueueStore.getQueuedItems();
    const item = items.find(value => value.admissionReceipts?.some(receipt => receipt.sourceUpdateIds.includes(updateId)));
    assert.ok(item, "the exact selected input owns one live prompt receipt");
    const receipt = item.admissionReceipts!.find(value => value.sourceUpdateIds.includes(updateId))!;
    assert.equal(worker.isQueueReceiptCommitted(receipt), true, "the selected input has exact admitted receipt authority");
    assert.equal(worker.completeQueueReceipts({ receipts: [receipt], ctx: workerContext, reason: "prompt-handoff" }), true,
      "source disposition uses the real worker and exact receipt owner, not fabricated completion");
    // The fixture supplies the subsequent Pi handoff; it does not assert model/task completion.
    harness.telegramQueueStore.setQueuedItems(items.filter(value => value !== item));
    await worker.waitForDrain(); await harness.routeRuntime.waitForRestoreSettlement();
  };
  const handOffFollowerQueuedInput = async () => {
    assert.ok(followerHarness && followerWorker);
    const items = followerHarness.telegramQueueStore.getQueuedItems();
    assert.equal(items.length, 1);
    const receipts = items[0]!.admissionReceipts!;
    assert.ok(receipts.every(receipt => followerWorker.isQueueReceiptCommitted(receipt)));
    assert.equal(followerWorker.completeQueueReceipts({ receipts, ctx: ipcCtx, reason: "prompt-handoff" }), true,
      "Recipient disposition uses its exact native receipt owner, not donor ACK or answer completion");
    followerHarness.telegramQueueStore.setQueuedItems([]);
    await followerWorker.waitForDrain();
  };
  const assertLostDeliveryProtection = async () => {
    assert.deepEqual(admittedIds, [123], "the real receiver accepted exactly the selected message before the IPC reply was lost");
    if (drainRecipient) assertFollowerExecution();
    else assert.deepEqual(recipientJournal.read().entries.map(entry => entry.updateId), [123], "accepted recipient custody survives the lost reply");
    assert.deepEqual([123, 150].map(id => journal.read().entries.find(entry => entry.updateId === id)?.state), ["pending", "pending"]);
    assert.equal(inspectAbandonment(150), undefined, "unknown Forward never cancels a sibling");
    assert.equal(harness.events.includes("status-menu"), false, "the leader never executes the follower's command");
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
    assert.equal(store.listTemporaryThreads().length, 1);
    assert.deepEqual(deletions(), []);
    await click(cancelOf(1), 502);
    await sleep(150); await harness.routeRuntime.waitForRestoreSettlement();
    assert.ok(inspectAbandonment(150), "an independent sibling stays cancellable at its original chooser");
    assert.equal(journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending", "the issued but unacknowledged source stays protected");
    assert.equal(inspectAbandonment(123), undefined);
    assert.equal(store.listTemporaryThreads().length, 1);
    assert.deepEqual(deletions(), [], "a cancelled sibling cannot dispose of an unresolved selected group or its tab");
    assert.deepEqual(admittedIds, [123], "no automatic replay or sibling delivery");
    if (drainRecipient) assertFollowerExecution();
    else assert.deepEqual(recipientJournal.read().entries.map(entry => entry.updateId), [123]);
    releaseDeliveryReply?.(); await sleep(20);
    assert.equal(journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending", "a reply released after client timeout cannot settle the leader source");
    assert.deepEqual(deletions(), []);
  };

  // Accessors keep restart and fault witnesses on the live closure, never a copied worker or harness.
  return {
    admittedIds, apiCalls, assertFollowerExecution, assertLostDeliveryProtection, bindingKey, cancelOf, choosers,
    click, completedHints, createHarness, createWorker, creations, deletions, drainRecipient, edits,
    followerHarness, followerWorker, followerRegistry, forwardedIds, handOffQueuedInput, handOffFollowerQueuedInput, inspectAbandonment, journal, liveTargets, loseDeliveryReply, open,
    options, path, recipientJournal, resolve,
    routeOf, sleep, store, threads, typeInTab,
    set forwardFails(value: boolean) { forwardFails = value; },
    /** Diagnostic snapshot for cross-process assertions. */
    diagnose: () => JSON.stringify({ leaderEvents: harness.events, followerEvents: followerHarness?.events,
      journal: journal.read().entries.map(entry => [entry.updateId, entry.state]),
      recipient: recipientJournal.read().entries.map(entry => [entry.updateId, entry.state]),
      temporary: store.listTemporaryThreads(), completedHints, admittedIds, followerExecutions }),
    /** Cross-process ACKs settle asynchronously; slower runners (Windows named pipes) need a bounded wait, not a fixed tick. */
    async settleUntil(done: () => boolean, timeoutMs = 3000) {
      for (const started = Date.now(); !done() && Date.now() - started < timeoutMs;) await sleep(20);
      await harness.routeRuntime.waitForRestoreSettlement();
    },
    set onFollowerAdmitted(value: typeof onFollowerAdmitted) { onFollowerAdmitted = value; },
    get callbackId() { return callbackId; },
    set callbackId(value: typeof callbackId) { callbackId = value; },
    get cancellationFault() { return cancellationFault; },
    set cancellationFault(value: typeof cancellationFault) { cancellationFault = value; },
    get harness() { return harness; },
    set harness(value: typeof harness) { harness = value; },
    get membershipFault() { return membershipFault; },
    set membershipFault(value: typeof membershipFault) { membershipFault = value; },
    get proofLost() { return proofLost; },
    set proofLost(value: typeof proofLost) { proofLost = value; },
    get temporaryAuthority() { return temporaryAuthority; },
    set temporaryAuthority(value: typeof temporaryAuthority) { temporaryAuthority = value; },
    get worker() { return worker; },
    set worker(value: typeof worker) { worker = value; },
    async start(source?: readonly Journal.TelegramUpdateJournalInput[]) {
      followerWorker?.start(ipcCtx); await followerWorker?.waitForDrain();
      await ipcReceiver?.start();
      worker.start({ cwd: "/repo" }); await worker.waitForDrain();
      if (source) { journal.appendBatch(source); worker.signal(); await worker.waitForDrain(); }
      else if (arrivesLive) { appendOriginal(); worker.signal(); await worker.waitForDrain(); }
    },
    async stop() {
      temporaryAuthority = false;
      releaseDeliveryReply?.();
      await worker.stop(); await ipcReceiver?.stop(); await followerWorker?.stop();
    },
  };
}
type AllCommandFixture = ReturnType<typeof createAllCommandFixture>;

for (const scenario of ["clear", "full-capacity", "unrelated-ambiguous", "busy-ambiguous", "delete-unknown"] as const) {
  test(`All /start Restore keeps its new tab and disposes only the old binding before menu release (${scenario})`, async () => {
    await fixture(async frame => {
      const pending: Threads.TelegramThreadPendingProvision = { id: "other-create", owner: "manual-follower",
        instanceId: "other", workspaceBindingKey: "other-binding", slot: "X", status: "ambiguous", startedAtMs: 1 };
      if (scenario === "full-capacity") {
        for (let index = 1; index < 26; index++) frame.threads.upsertWorkspaceBinding({
          ...Threads.createTelegramWorkspaceBindingIdentity(`/repo/${index}`, index, `session-${index}`)!,
          target: { chatId: 7, threadId: 100 + index }, slot: String.fromCharCode(65 + index), updatedAtMs: 1,
        });
        await frame.threads.persist();
      } else if (scenario !== "clear") { frame.threads.upsertPendingProvision(pending); await frame.threads.persist(); }
      const unaffectedBindings = frame.threads.listWorkspaceBindings().filter(binding => binding.slot !== "A");
      const f = createAllCommandFixture("cancel", frame, undefined, undefined, "/start");
      let identity: Parameters<NonNullable<RouteHarnessOptions["setCurrentLeaderIdentity"]>>[0] = { target: { chatId: 7, threadId: 10 }, slot: "A", threadName: "Amber" };
      const calls: string[] = [];
      const originalApi = f.harness.routingDeps.callApi!;
      const publication = Activity.createTelegramActivityPublicationRuntime();
      let observe: ReturnType<typeof Bindings.createTelegramLiveTargetWorkObserver<TestContext>>;
      f.harness = f.createHarness({
        hasWorkspaceRestoreAuthority: () => true, hasWorkspaceLiveRebindAuthority: () => true,
        canUsePreDispatchRebind: () => true,
        liveRebindCommandCompletionTimeoutMs: 100,
        liveRebindCleanupSchedule: { delaysMs: [1], intervalMs: 10, windowMs: 30 },
        beginCommandEffectWork: publication.beginWork,
        setCurrentLeaderIdentity(value) { identity = structuredClone(value); calls.push("binding"); },
        workspaceRestoreRecipient: { getSessionId: () => "session", getCwd: () => "/repo", getLeaderIdentity: () => identity,
          followerRegistry: Bus.createTelegramBusFollowerRegistry(),
          observeLeaderWork: (target, ctx) => observe(target, ctx) },
        async sendStatusMessage() { calls.push("menu"); assert.equal(identity.target.threadId, 55); },
        async callApi<T>(method: string, body: Record<string, unknown>, options?: Parameters<typeof originalApi>[2]) {
          if (method === "deleteForumTopic") {
            assert.equal(body.message_thread_id, 10, "Restore must never delete its new tab");
            assert.equal(frame.store.listLiveRebindings()[0]?.inputRelease, "held");
            assert.equal(frame.store.listLiveRebindings()[0]?.cleanup, "issued");
            assert.ok(f.journal.read().entries.some(entry => entry.updateId === 123), "The command stays held during deletion");
            assert.deepEqual(frame.threads.listWorkspaceBindings()[0]?.target, { chatId: 7, threadId: 55 });
            assert.equal(calls.includes("menu"), false);
            calls.push("delete");
            options?.assertAuthority?.();
            if (scenario === "delete-unknown") throw new Error("Fixture delete response lost");
          }
          return originalApi<T>(method, body, options);
        },
      });
      observe = Bindings.createTelegramLiveTargetWorkObserver({ queue: f.harness.telegramQueueStore,
        activeTurn: f.harness.activeTurnRuntime, lifecycle: f.harness.bridgeRuntime.lifecycle,
        isIdle: () => scenario !== "busy-ambiguous", hasPendingMessages: () => false, hasPendingControl: () => false,
        publication, activity: { hasPending: () => false }, delivery: { hasPendingTarget: () => false }, api: { hasPendingTarget: () => false } });
      f.worker = f.createWorker();
      try {
        await f.start();
        const chooser = f.routeOf(0).split(":")[1];
        await f.click(`rerouterestore:${chooser}`);
        await f.click(`reroutenew:${chooser}:10`);
        assert.deepEqual(calls, scenario === "busy-ambiguous" ? ["binding", "menu"] : ["binding", "delete", "menu"], f.diagnose());
        assert.deepEqual(frame.threads.listWorkspaceBindings()[0]?.target, { chatId: 7, threadId: 55 });
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
        if (scenario === "full-capacity") {
          const bindings = frame.threads.listWorkspaceBindings();
          assert.equal(bindings.length, 26);
          assert.equal(bindings.find(binding => binding.slot === "A")?.sessionId, "session");
          assert.deepEqual(bindings.filter(binding => binding.slot !== "A"), unaffectedBindings);
        } else if (scenario !== "clear") assert.deepEqual(frame.threads.listPendingProvisions(), [pending]);
        const retained = frame.store.listLiveRebindings()[0];
        if (scenario === "delete-unknown") assert.equal(retained?.cleanup, "unknown");
        else if (scenario !== "busy-ambiguous") assert.equal(retained?.cleanup, "confirmed");
        await f.click(`reroutenew:${chooser}:10`);
        assert.equal(calls.filter(call => call === "menu").length, 1);
        assert.equal(calls.filter(call => call === "delete").length, scenario === "busy-ambiguous" ? 0 : 1);
      } finally { await f.stop(); }
    }, "leader");
  });
}

for (const boundary of ["sibling", "delete-unknown", "recipient-lost", "completion-before", "completion-after"] as const) {
  test(`Temporary Reroute menu acceptance remains one-shot across ${boundary}`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame, undefined, undefined, "/start");
      const callApi = f.harness.routingDeps.callApi!;
      let menus = 0, deletions = 0;
      f.harness = f.createHarness({
        liveRebindCommandCompletionTimeoutMs: 10,
        async sendStatusMessage() { menus++; },
        async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: Parameters<typeof callApi>[2]) {
          const deleting = method === "deleteForumTopic" && body.message_thread_id === 55;
          if (deleting) {
            deletions++;
            assert.equal(menus, 0, "Execution stays held while deletion is in flight");
            await new Promise(resolve => setTimeout(resolve, 2));
            assert.equal(menus, 0);
          }
          const result = await callApi<TResponse>(method, body, options);
          if (deleting && boundary === "delete-unknown") throw new Error("Fixture lost delete acknowledgement");
          if (deleting && boundary === "recipient-lost") f.temporaryAuthority = false;
          return result;
        },
      });
      const sourceJournal = boundary.startsWith("completion-") ? { ...f.journal,
        removeCompletedExact(...input: Parameters<NonNullable<typeof f.journal.removeCompletedExact>>) {
          if (boundary === "completion-after") f.journal.removeCompletedExact!(...input);
          throw new Error("Fixture lost source-removal acknowledgement");
        },
      } : f.journal;
      f.worker = f.createWorker(false, sourceJournal);
      try {
        await f.start();
        if (boundary === "sibling") await f.typeInTab(150, "independent pending input");
        await f.click(f.routeOf(0));
        assert.equal(menus, boundary === "sibling" || boundary === "delete-unknown" ? 1 : 0);
        assert.equal(deletions, boundary === "delete-unknown" || boundary === "recipient-lost" ? 1 : 0);
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), boundary === "completion-before");
        if (boundary === "sibling") assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending");
        if (deletions) assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, true, "Uncertain cleanup retains its one-shot grant");
        const before = { menus, deletions };
        await f.click(f.routeOf(0));
        assert.deepEqual({ menus, deletions }, before, "Repeated controls cannot replay acceptance, effects or deletion");
      } finally { await f.stop(); }
    });
  });
}

for (const command of ["start", "help", "status", "model", "thinking", "queue", "settings"] as const) {
  test(`Temporary Reroute settles source and deletes its tab before local /${command} menu execution`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame, undefined, undefined, `/${command}`);
      const observations: number[] = [];
      const observeMenu = async () => {
        observations.push(f.deletions().length);
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
      };
      f.harness = f.createHarness({
        menuActions: { ...f.harness.routingDeps.menuActions, sendStatusMessage: observeMenu,
          openModelMenu: observeMenu, openThinkingMenu: observeMenu },
        openQueueMenu: observeMenu, openSettingsMenu: observeMenu,
      });
      f.worker = f.createWorker();
      try {
        await f.start();
        await f.click(f.routeOf(0));
        assert.deepEqual(observations, [1], `The accepted destination command must not render before source cleanup: ${JSON.stringify(f.harness.events)}`);
        await f.click(f.routeOf(0));
        assert.deepEqual(observations, [1], "A repeated chooser cannot execute the accepted command twice");
      } finally { await f.stop(); }
    });
  });
}

for (const mode of ["warm", "cold", "created-after-guard", "unreadable"] as const) {
  test(`Pending Transit chooser vetoes actual unbound reconciliation (${mode})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      const earlyGuard = Threads.createTelegramCleanupTargetProtection(frame.threads);
      try {
        await f.start();
        const entry = f.store.listTemporaryThreads()[0]!;
        assert.ok(entry.target);
        assert.ok(f.cancelOf(0), "the native worker owns a waiting routing choice");
        let store = frame.threads;
        if (mode === "cold") {
          store = Threads.createTelegramTopicTargetStore({ path: frame.path });
          await store.load();
        }
        const guard = mode === "created-after-guard" ? earlyGuard : Threads.createTelegramCleanupTargetProtection(store);
        if (mode === "unreadable") await writeFile(frame.path, "{broken", { mode: 0o600 });
        const plan = ThreadReconciler.planThreadReconciliation({
          nowMs: Date.now(), currentLeaderEpoch: entry.executor.leaderEpoch,
          records: [], unboundMessages: [{ target: entry.target!, observedAtMs: Date.now(), messageId: 501 }],
        });
        assert.ok(plan.actions.some(action => action.kind === "close-delete-unbound-topic"), "the fixture reaches a real destructive plan, not an empty no-op");
        const calls: string[] = [];
        await ThreadReconciler.applyThreadReconciliationPlan(plan, {
          getCurrentLeaderEpoch: () => entry.executor.leaderEpoch,
          isCleanupTargetProtected: guard,
          async callApi<TResponse>(method: string) { calls.push(method); return true as TResponse; },
        });
        assert.deepEqual(calls, [], "a pending source blocks both closing and deletion");
        assert.equal(f.journal.read().entries.find(value => value.updateId === 123)?.state, "pending");
        assert.equal(f.inspectAbandonment(123), undefined);
        if (mode !== "unreadable") assert.equal(f.store.listTemporaryThreads().length, 1);
      } finally { await f.stop(); }
    });
  });
}

for (const mode of ["message-gone", "tab-gone", "unparsed-absence", "forged-absence", "foreign-absence", "closed-tab", "denied", "unknown-delete", "journal-changed"] as const) {
  test(`Transit Cancel uses exact journal custody despite unavailable Telegram view (${mode})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      let absentError: unknown;
      if (["tab-gone", "unparsed-absence", "foreign-absence", "closed-tab", "denied"].includes(mode)) {
        const savedFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(JSON.stringify({ ok: false,
          ...(mode === "unparsed-absence" ? {} : { error_code: mode === "denied" ? 403 : 400 }),
          description: mode === "closed-tab" ? "Bad Request: topic closed" : "Bad Request: message thread not found" }),
          { status: mode === "denied" ? 403 : 400 });
        try {
          await TelegramApi.createTelegramApiClient(() => "fixture").call("deleteForumTopic",
            { chat_id: 7, message_thread_id: mode === "foreign-absence" ? 99 : 55 }, { maxAttempts: 1, retrySafety: "non-idempotent" });
        } catch (error) { absentError = error; }
        finally { globalThis.fetch = savedFetch; }
        assert.ok(absentError, "the real client supplies a parsed method/target-bound rejection without network access");
      }
      try {
        await f.start();
        const original = f.journal.read().entries.find(entry => entry.updateId === 123)!;
        const cancel = f.cancelOf(0);
        const rawApi = f.harness.routingDeps.callApi!;
        let attempts = 0, chooserDisposals = 0;
        // The real deleteMessage adapter maps typed HTTP 400 already-absent evidence to success
        // (covered in telegram-api.test.ts). Supply that port result here; the callback carries no view body/thread id.
        f.harness.routingDeps.deleteMessage = async () => { chooserDisposals++; };
        f.harness.routingDeps.editInteractiveMessage = async () => { throw new Error("chooser view is unavailable"); };
        f.harness.routingDeps.callApi = async <TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApi.TelegramApiCallOptions) => {
          if (method === "deleteForumTopic") {
            attempts++;
            assert.equal(body.message_thread_id, 55);
            assert.ok(f.inspectAbandonment(123), "journal retention commits before any tab deletion");
            if (absentError) throw absentError;
            if (mode === "forged-absence") throw Object.assign(new Error("Bad Request: message thread not found"), { status: 400 });
            if (mode === "unknown-delete") throw new Error("transport outcome unknown");
          }
          return rawApi<TResponse>(method, body, options);
        };
        if (mode === "journal-changed") f.journal.markQueued({
          queueKind: "prompt", receiptId: "changed-custody", sourceUpdateIds: [123],
          owner: { instanceId: "recipient", processId: process.pid, processBirthId: `${process.pid}:changed`, sessionGeneration: 1 },
        });
        f.journal.appendBatch([{ update_id: 199, callback_query: { id: "cached-cancel", from: { id: 7, is_bot: false }, data: cancel,
          message: { message_id: 501, date: 0, chat: { id: 7, type: "private" } } } }]);
        f.worker.signal(); await f.worker.waitForDrain(); await f.harness.routeRuntime.waitForRestoreSettlement();
        if (mode === "journal-changed") {
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
          assert.equal(f.inspectAbandonment(123), undefined);
          assert.equal(attempts, 0);
          assert.equal(chooserDisposals, 0);
          return;
        }
        const proof = f.inspectAbandonment(123)!;
        assert.ok(proof, JSON.stringify(f.harness.events));
        assert.deepEqual(JSON.parse(readFileSync(proof.retainedPath, "utf8")).entry.update, original.update,
          "the retained original comes from the native journal, not the missing display copy");
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
        assert.equal(attempts, 1);
        // Private-chat missing-topic answers are unreachable, not proven deletions, so tab-gone keeps its grant.
        const retained = ["tab-gone", "unparsed-absence", "forged-absence", "foreign-absence", "closed-tab", "denied", "unknown-delete"].includes(mode);
        assert.equal(f.store.listTemporaryThreads().length, retained ? 1 : 0, JSON.stringify(f.harness.events));
        assert.equal(f.harness.events.includes("status-menu"), false);
        await f.click(cancel);
        assert.equal(attempts, 1, "an old callback cannot repeat the tab deletion or the private retention");
        assert.equal(f.journal.read().operatorDispositions?.filter(value => value.updateId === 123).length, 1);
      } finally { await f.stop(); }
    });
  });
}

for (const mode of ["unselected", "restart", "cold-leader", "multiple-choosers", "partial-cohort", "metadata-before", "metadata-after", "metadata-permanent", "expiry-delete-unknown", "lost-forward", "independent-work"] as const) {
  test(`Chooser expiry ends donor custody without archiving or cancelling recipient work (${mode})`,
    async testContext => {
    await fixture(async frame => {
      let now = Date.now();
      const scenario = mode === "lost-forward" ? "forward-sibling-follower-ipc-lost-reply" :
        mode === "expiry-delete-unknown" ? "cleanup-delete-fails" : "cancel";
      const f = createAllCommandFixture(scenario, frame, undefined, () => Math.max(now, Date.now()));
      let metadataBlocked = mode === "metadata-permanent", metadataAttempts = 0, generation = 1;
      let expiryStore: Threads.TelegramWorkspaceRestore | undefined;
      const mockedCleanup = mode === "metadata-before" || mode === "metadata-permanent" || mode === "expiry-delete-unknown";
      if (mode === "metadata-before" || mode === "metadata-after" || mode === "metadata-permanent") {
        let fail = true;
        const store = { ...f.store, recordTemporaryThreadInputExpiry(...args: Parameters<Threads.TelegramWorkspaceRestore["recordTemporaryThreadInputExpiry"]>) {
          metadataAttempts++;
          if (metadataBlocked) throw new Error("fixture persistent expiry metadata failure");
          if (fail && mode === "metadata-before") { fail = false; throw new Error("fixture expiry metadata refused"); }
          const result = f.store.recordTemporaryThreadInputExpiry(...args);
          if (fail) { fail = false; throw new Error("fixture expiry metadata ACK lost"); }
          return result;
        } };
        expiryStore = store;
        f.harness = f.createHarness({ getWorkspaceRestoreStore: () => store, getSessionGeneration: () => generation }); f.worker = f.createWorker();
      }
      try {
        await f.start();
        if (mode === "multiple-choosers") await f.typeInTab(150, "unselected sibling");
        if (mode === "partial-cohort") {
          // Supplied grouped chooser publication and one earlier donor ACK; all mutations use native journal/Workspace ports.
          f.journal.appendBatch([150, 151].map(id => ({ update_id: id, message: { message_id: id, message_thread_id: 55,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: `grouped member ${id}` } })));
          const armed = f.journal.routingInputs!.arm({ entries: f.journal.read().entries.filter(entry => entry.updateId >= 150),
            journalBindingKey: f.bindingKey, operatorUserId: 7, publishedAtMs: Math.max(now, Date.now()), isCurrent: () => true });
          f.journal.routingInputs!.select({ entries: armed, journalBindingKey: f.bindingKey, operatorUserId: 7, isCurrent: () => true });
          const entry = f.store.listTemporaryThreads()[0]!, group = { journalBindingKey: f.bindingKey, updateIds: [150, 151] };
          const authority = { executor: entry.executor, operatorUserId: 7, isCurrent: () => true };
          const member = f.store.recordTemporaryThreadInput(entry, group, authority)!;
          assert.ok(f.store.recordTemporaryThreadForwardIssued(member, group, authority));
          f.recipientJournal.appendBatch([{ update_id: 150, message: { message_id: 150, message_thread_id: 10,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "accepted grouped member" } }]);
          f.journal.removeCompleted([150]);
          f.worker.signal(); await f.worker.waitForDrain();
        }
        const original = f.journal.read().entries.find(entry => entry.updateId === 123)!;
        assert.equal(original.routingInput?.phase, "waiting", JSON.stringify(f.harness.events));
        const deadline = Math.max(...f.journal.read().entries.filter(entry => entry.routingInput).map(entry => entry.routingInput!.expiresAtMs));
        const route = f.routeOf(0), cancel = f.cancelOf(0);
        if (mode === "lost-forward") await f.click(route);
        const recipientBefore = structuredClone(f.recipientJournal.read().entries);
        if (mode === "lost-forward") assert.equal(recipientBefore.length, 1, JSON.stringify({ events: f.harness.events, entries: f.journal.read().entries }));
        if (mode === "independent-work") {
          f.journal.appendBatch([{ update_id: 150, message: { message_id: 30, message_thread_id: 55,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "independent accepted work" } }]);
          f.journal.markQueued({ queueKind: "prompt", receiptId: "independent", sourceUpdateIds: [150],
            owner: { instanceId: "independent", processId: process.pid, processBirthId: "fixture-independent", sessionGeneration: 1 } });
        }
        if (mode === "restart" || mode === "cold-leader") {
          await f.worker.stop();
          const forgotten = Promise.withResolvers<void>();
          f.harness = f.createHarness(mode === "cold-leader" ? { instanceId: "successor", hasWorkspaceRestoreAuthority: () => true } : {});
          f.worker = f.createWorker(true, f.journal, mode === "cold-leader" ? async input => {
            await f.harness.routeRuntime.forgetPreviousWorld(input, () => () => true); forgotten.resolve();
          } : undefined);
          f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
          if (mode === "cold-leader") {
            await forgotten.promise;
            assert.equal(f.store.listTemporaryThreads().length, 1, "Cold forgetting preserves the acknowledged disposable tab until expiry");
          }
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.routingInput?.expiresAtMs, deadline);
        }
        now = deadline;
        if (mockedCleanup) testContext.mock.timers.enable({ apis: ["setTimeout"] });
        f.worker.signal(); await f.worker.waitForDrain();
        if (mockedCleanup) testContext.mock.timers.tick(1000);
        await f.harness.routeRuntime.waitForRestoreSettlement();
        if (mode === "metadata-before" || mode === "metadata-permanent") {
          assert.equal(f.worker.getState().deferredClaimCount, 0, "Confirmed expiry retains no worker claim despite metadata failure");
          assert.equal(f.worker.getState().abandoningClaimCount ?? 0, 0);
          assert.equal(f.worker.getState().journalEntryCount, 0);
          assert.deepEqual(f.deletions(), [], "Unpublished cleanup metadata licenses no deletion");
          const attempts = metadataAttempts;
          f.worker.signal(); await f.worker.waitForDrain();
          assert.equal(metadataAttempts, attempts, "Ordinary worker drains do not retry terminal prompt bodies");
          testContext.mock.timers.tick(60_000); await f.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(metadataAttempts, attempts + 1, "Only a bounded body-free tab timer retries metadata");
          if (mode === "metadata-permanent") {
            assert.equal(f.worker.getState().deferredClaimCount, 0);
            assert.deepEqual(f.deletions(), []);
            metadataBlocked = false; generation++;
            f.harness = f.createHarness({ getWorkspaceRestoreStore: () => expiryStore,
              getSessionGeneration: () => generation, hasWorkspaceRestoreAuthority: () => true });
            await f.harness.routeRuntime.forgetPreviousWorld({ ctx: { cwd: "/repo" }, journalBindingKey: f.bindingKey,
              signal: new AbortController().signal, isCurrent: () => true, routingSourceIds: [] });
            testContext.mock.timers.tick(1000); await f.harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(f.deletions().length, 1, "Fresh same-instance authority recovers body-free metadata after session replacement");
            const recovered = metadataAttempts;
            testContext.mock.timers.tick(60_000); await f.harness.routeRuntime.waitForRestoreSettlement();
            assert.equal(metadataAttempts, recovered, "The stale-generation retry is inert");
          }
        }
        if (mode === "expiry-delete-unknown") {
          assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, true);
          const attempts = f.deletions().length;
          testContext.mock.timers.tick(120_000); await f.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(f.deletions().length, attempts, "An unknown issued delete is never retried by metadata recovery");
          assert.equal(f.worker.getState().deferredClaimCount, 0);
        }
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false,
          JSON.stringify({ mode, events: f.harness.events, state: f.worker.getState() }));
        assert.ok(f.journal.routingInputs!.inspectExpiry(123));
        assert.equal(f.inspectAbandonment(123), undefined, "Expiry writes no private retention copy");
        assert.equal(f.completedHints.includes(123), false, "Expiry is not successful execution");
        if (mode === "multiple-choosers") {
          assert.ok(f.journal.routingInputs!.inspectExpiry(150));
          assert.equal(f.completedHints.includes(150), false);
        }
        if (mode === "partial-cohort") {
          assert.ok(f.journal.routingInputs!.inspectExpiry(151));
          assert.equal(f.journal.read().entries.length, 0, "Partial prior ACK cannot leave the group's final donor pending forever");
        }
        assert.equal(f.deletions().length, mode === "independent-work" ? 0 : 1);
        if (mode === "independent-work") assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "queued");
        await f.click(route); await f.click(cancel);
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false, "Old buttons never revive the expired input");
        assert.deepEqual(f.recipientJournal.read().entries, recipientBefore, "Recipient acceptance survives donor expiry");
      } finally { await f.stop(); }
    }, mode === "lost-forward" ? "follower" : "leader");
  });
}

for (const mode of ["new-world", "last-cancel"] as const) for (const fault of ["empty", "missing-predecessor", "historical-command", "shared-unknown", "shared-other-target", "shared-retry-message", "shared-retry-callback", "runtime-log-churn", "runtime-state-churn", "queued-group", "shared-offered-group", "shared-control", "corrupt", "unclassified", "reference-refusal", "slow-cancel", "queued-drained-timer", "queued-drained-wake", "queued-drained-claim-refused", "queued-drained-session", "queued-drained-unknown"] as const) {
  if (mode === "new-world" && fault.startsWith("queued-drained")) continue;
  if (mode === "last-cancel" && fault === "missing-predecessor") continue;
  if (mode === "new-world" && fault === "slow-cancel") continue;
  test(`Native temporary cleanup census protects ${mode} (${fault})`, async () => {
    // A plain waiting input in another tab can never be delivered here, so it no longer protects this tab; neither does
    // the Cancel tap itself when its handler outlasts the quiet period and its update is still in the journal.
    const cleans = fault === "empty" || fault === "shared-other-target" || fault === "slow-cancel" || fault === "runtime-log-churn" || fault === "runtime-state-churn";
    await fixture(async f => {
      const agentDir = join(await realpath(dirname(f.path)), "agent"), directory = Paths.resolveTelegramTempDir(agentDir);
      const pollingPath = Paths.resolveTelegramSessionPollingJournalPath("leader", agentDir);
      const historical = Paths.resolveTelegramSessionJournalPath("predecessor", "manual:recipient", agentDir);
      const shared = Paths.resolveTelegramSessionJournalPath("other", "manual:shared", agentDir);
      const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:all" });
      const key = (path: string) => Journal.createTelegramUpdateJournalBindingKey({ path, botIdentity });
      const empty = JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] });
      for (const path of [pollingPath, historical, shared]) {
        await mkdir(dirname(path), { recursive: true }); await writeFile(path, empty);
      }
      if (fault === "missing-predecessor") await rm(historical);
      if (["historical-command", "shared-unknown", "shared-other-target"].includes(fault)) {
        const update = fault === "shared-unknown" ? { update_id: 300 } : { update_id: 300, message: {
          message_id: 30, message_thread_id: fault === "shared-other-target" ? 999 : 55,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/status" } };
        await writeFile(fault === "historical-command" ? historical : shared, JSON.stringify({ version: 1, revision: 1,
          profile: "default", botIdentity, entries: [{ updateId: 300, update, admittedAtMs: 1, state: "pending" }] }));
      }
      const journalSerialization = Journal.createTelegramJournalSourceSerialization(() => join(dirname(f.path), "journals.transaction"));
      const drains = fault.startsWith("queued-drained");
      const ownerBearing = drains || ["queued-group", "shared-offered-group", "shared-control"].includes(fault);
      let ownerReceipt: Journal.TelegramUpdateJournalQueuedCompletion | undefined;
      let ownerJournal: Journal.TelegramUpdateJournalStore | undefined;
      let ownerOriginals: Journal.TelegramUpdateJournalEntry[] | undefined;
      if (fault === "shared-retry-message" || fault === "shared-retry-callback") {
        ownerJournal = Journal.createTelegramUpdateJournalStore({ path: shared, botIdentity, withSourceSerialization: journalSerialization });
        const message = { message_id: 300, message_thread_id: 999, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/start" };
        ownerJournal.appendBatch([{ update_id: 300, ...(fault === "shared-retry-message" ? { message } : {
          callback_query: { id: "historical-failed-button", from: { id: 7, is_bot: false }, data: "tgbtn:historical", message },
        }) }]);
        const failedAtMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
        ownerJournal.markExecutionFailure({ updateId: 300, expectedAttemptCount: 0, failedAtMs,
          failureClass: "execution-Error", summary: "Unknown prior execution outcome", disposition: "retry-wait", nextRetryAtMs: failedAtMs + 60000 });
        ownerOriginals = ownerJournal.read().entries;
        assert.equal(ownerOriginals[0]!.state, "retry-wait");
        assert.equal(ownerOriginals[0]!.queueOwner, undefined, "Absent custody is not proof that a failed handler made no effects");
      }
      if (ownerBearing) {
        ownerJournal = Journal.createTelegramUpdateJournalStore({ path: fault === "queued-group" ? historical : shared, botIdentity, withSourceSerialization: journalSerialization });
        const sourceUpdateIds = fault === "shared-control" ? [300] : [300, 301];
        ownerJournal.appendBatch(sourceUpdateIds.map(update_id => ({ update_id, message: {
          message_id: update_id, message_thread_id: 999, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
          text: fault === "shared-control" ? "/continue" : `Independent grouped work ${update_id}` } })));
        ownerJournal.markQueued({ queueKind: fault === "shared-control" ? "control" : "prompt", receiptId: "independent",
          sourceUpdateIds, owner: { instanceId: "independent", processId: process.pid, processBirthId: `${process.pid}:independent`, sessionGeneration: 1 } });
        const entry = ownerJournal.read().entries[0]!;
        const receipt = { queueKind: entry.queueKind!, receiptId: entry.queueReceiptId!, sourceUpdateIds, queueOwner: entry.queueOwner! };
        ownerReceipt = receipt;
        const ownerReader = Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "default",
          getBotToken: () => "fixture:all", getBotId: () => undefined, getJournalPath: () => fault === "queued-group" ? historical : shared,
          withSourceSerialization: journalSerialization })()!;
        assert.equal(ownerReader.journal.inspectQueuedReceipt!(receipt)?.sources.length, sourceUpdateIds.length);
        if (fault === "shared-offered-group") {
          ownerJournal.offerQueuedHandoff({ ...receipt, expectedOwner: receipt.queueOwner,
            recipientOwner: { instanceId: "recipient", processId: process.pid + 1, processBirthId: "recipient-birth", sessionGeneration: 2 },
            handoffToken: Journal.createTelegramUpdateQueueHandoffToken() });
          assert.equal(ownerReader.journal.inspectQueuedReceipt!(receipt), undefined, "Offered custody is not ordinary readiness or emptiness");
        }
        ownerOriginals = ownerJournal.read().entries;
        assert.ok(ownerOriginals.every(entry => entry.state === "queued" && (entry.update.message as TestMessage).message_thread_id === 999),
          "Original source targets differ from the cleanup target; receipt ownership, not message address, protects work");
      }
      if (fault === "corrupt") await writeFile(historical, "malformed predecessor");
      const unknown = join(dirname(historical), "journal.unknown.json");
      if (fault === "unclassified") await writeFile(unknown, "unclassified source");
      const originals = await Promise.all([historical, shared].map(path => readFile(path, "utf8").catch(() => undefined)));
      const references = Journal.createTelegramUpdateJournalReferenceRegistry();
      if (fault === "runtime-log-churn") await writeFile(join(directory, "logs.jsonl"), "initial\n");
      if (fault === "runtime-state-churn") { await mkdir(join(directory, "runtime")); await writeFile(join(directory, "state.json"), "initial state", { mode: 0o600 }); }
      let inspections = 0;
      const inspect: NonNullable<RouteHarnessOptions["inspectTemporaryThreadSources"]> = (target, required, ownInputs) => {
        inspections++;
        assert.ok(required.includes(key(pollingPath)), "Routing supplies the current source reference");
        if (mode === "new-world") assert.ok(required.includes(key(historical)), "Forgotten membership keeps its captured predecessor reference");
        return journalSerialization(() => Journal.isTelegramThreadCleanupJournalNamespaceClear({
          directory, profile: "default", botIdentity, pollingPath, requiredJournalBindingKeys: required,
          ...(target.threadId !== undefined && ownInputs ? { cleanup: { target: { chatId: target.chatId, threadId: target.threadId }, ownInputs } } : {}),
          limits: { maxDirectoryEntries: 10_000, maxFiles: 4096, maxBytes: 64 * 1024 * 1024, maxEntries: 10_000, maxWork: 100_000 },
          withSourceReference(path, operation) {
            if (fault === "reference-refusal") throw new Error("fixture observation reference unavailable");
            return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key(path) }, () => {
              if (fault === "runtime-log-churn") fs.appendFileSync(join(directory, "logs.jsonl"), "cleanup observation\n");
              if (fault === "runtime-state-churn") { fs.writeFileSync(join(directory, "runtime", "next-state"), "next state", { mode: 0o600 }); fs.renameSync(join(directory, "runtime", "next-state"), join(directory, "state.json")); }
              return operation();
            });
          },
        }) ? [] : undefined);
      };
      const bindings = structuredClone(f.threads.listWorkspaceBindings());
      if (mode === "new-world") {
        const reserved = f.store.reserveTemporaryThread({ journalBindingKey: key(historical), updateId: 100 }, "c".repeat(32), f.auth)!.entry;
        f.store.acknowledgeTemporaryThread(reserved, { chatId: 7, threadId: 55 }, f.auth);
        const ctx: TestContext = { cwd: "/leader" }, calls: string[] = [];
        const harness = createRouteHarness({ threadStore: f.threads, instanceId: "successor", getCurrentLeaderEpoch: () => "new",
          getSessionGeneration: () => 1, getAdmissionJournalBinding: () => key(pollingPath), getWorkspaceRestoreStore: () => f.store,
          hasWorkspaceRestoreAuthority: () => true, isContextActive: value => value === ctx, inspectTemporaryThreadSources: inspect,
          async runWorkspaceOperation(_input, operation) { return operation(); },
          async callApi<TResponse>(method: string) { calls.push(method); return true as TResponse; } });
        const input = { ctx, journalBindingKey: key(pollingPath), signal: new AbortController().signal, isCurrent: () => true };
        assert.deepEqual(await harness.routeRuntime.forgetPreviousWorld(input, () => () => true), { forgotten: 1, deleted: cleans ? 1 : 0 });
        assert.deepEqual(f.store.listTemporaryThreads(), [], "Blocked cleanup does not reconstruct forgotten intent");
        assert.deepEqual(await harness.routeRuntime.forgetPreviousWorld(input, () => () => true), { forgotten: 0, deleted: 0 });
        assert.deepEqual(calls, cleans ? ["deleteForumTopic"] : [], "Only plain waiting inputs addressed elsewhere are exempt; shared custody and unknown sources still protect");
      } else {
        const tab = createAllCommandFixture("cancel", f, pollingPath);
        let active = true, generation = 1;
        const originalApi = tab.harness.routingDeps.callApi!;
        tab.harness = tab.createHarness({ inspectTemporaryThreadSources: inspect, temporaryThreadCleanupDelayMs: 50,
          isContextActive: () => active, getSessionGeneration: () => generation,
          ...(fault === "queued-drained-unknown" ? { async callApi<T>(method: string, body: Record<string, unknown>, options?: Parameters<typeof originalApi>[2]) {
            const result = await originalApi<T>(method, body, options);
            if (method === "deleteForumTopic") throw new Error("Fixture lost deletion acknowledgement");
            return result;
          } } : {}),
          ...(fault === "slow-cancel" ? { async deleteMessage() { await tab.sleep(250); } } : {}) });
        tab.worker = tab.createWorker();
        try {
          await tab.start();
          const original = structuredClone(tab.journal.read().entries.find(entry => entry.updateId === 123)!);
          await tab.click(tab.cancelOf(0));
          if (fault === "slow-cancel") { await tab.sleep(400); await tab.harness.routeRuntime.waitForRestoreSettlement(); }
          assert.equal(tab.deletions().length, cleans ? 1 : 0);
          assert.equal(tab.store.listTemporaryThreads().length, cleans ? 0 : 1);
          assert.equal(tab.inspectAbandonment(123)?.updateId, 123);
          const retention = Journal.inspectTelegramUpdateJournalRetention({ directory, path: pollingPath, profile: "default", botIdentity,
            limits: { maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } });
          assert.equal(retention.retainedInputs.length, 1);
          const retained = JSON.parse(await readFile(retention.retainedInputs[0]!.path, "utf8"));
          assert.deepEqual(retained.entry, original, "The cancelled original stays byte-for-byte private");
          await tab.sleep(100); await tab.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(tab.deletions().length, cleans ? 1 : 0, "No protected or issued cleanup may issue a deletion yet");
          if (drains) {
            assert.ok(ownerReceipt && ownerJournal);
            const before = inspections;
            if (fault === "queued-drained-claim-refused") {
              await assert.rejects(async () => {
                f.threads.upsert({ profileKey: "manual:replacement", target: { chatId: 7, threadId: 55 }, status: "active",
                  createdAtMs: 2, updatedAtMs: 2, instanceId: "replacement", slot: "B", threadName: "Birch" });
                await f.threads.persist();
              }, /Protected temporary Thread target conflict/u);
              await f.threads.load();
              assert.deepEqual(f.threads.listWorkspaceBindings(), bindings, "A refused claim cannot supply replacement binding authority");
            }
            assert.deepEqual(ownerJournal.completeQueued([ownerReceipt]).removedUpdateIds, [300, 301], "Only the exact whole native receipt owner settles accepted work");
            assert.deepEqual(ownerJournal.read().entries, []);
            if (fault === "queued-drained-session") { active = false; generation++; }
            if (fault !== "queued-drained-timer") tab.harness.routeRuntime.onDeliverySettled({ cwd: "/repo" });
            await tab.sleep(1200); await tab.harness.routeRuntime.waitForRestoreSettlement();
            const blocked = fault === "queued-drained-session" || fault === "queued-drained-claim-refused";
            assert.equal(tab.deletions().length, blocked ? 0 : 1, tab.diagnose());
            assert.equal(tab.store.listTemporaryThreads().length, blocked || fault === "queued-drained-unknown" ? 1 : 0);
            if (blocked) assert.equal(tab.store.listTemporaryThreads()[0]!.cleanupIssued, undefined, "Ended authority or a still-observed conflicting claim cannot mint cleanup issuance");
            if (!blocked) assert.ok(inspections > before, "Drain causes a fresh native namespace observation, not reuse of old clearance");
            if (fault === "queued-drained-unknown") {
              assert.equal(tab.store.listTemporaryThreads()[0]!.cleanupIssued, true);
              tab.harness.routeRuntime.onDeliverySettled({ cwd: "/repo" });
              await tab.sleep(1200); await tab.harness.routeRuntime.waitForRestoreSettlement();
              assert.equal(tab.deletions().length, 1, "An issued unknown deletion can never borrow another timer or drain hint");
            }
            assert.equal(tab.inspectAbandonment(123)?.updateId, 123);
            assert.deepEqual(JSON.parse(await readFile(retention.retainedInputs[0]!.path, "utf8")).entry, original);
          }
        } finally { await tab.stop(); }
      }
      assert.ok(inspections > 0); assert.deepEqual(references.list(), []);
      if (drains) assert.equal(await readFile(historical, "utf8"), originals[0], "Native receipt completion cannot alter an unrelated family");
      else assert.deepEqual(await Promise.all([historical, shared].map(path => readFile(path, "utf8").catch(() => undefined))), originals,
        "Strict protection leaves shared, missing and corrupt evidence untouched");
      if (ownerJournal) assert.deepEqual(ownerJournal.read().entries, drains ? [] : ownerOriginals, "Only explicit exact-owner settlement may change independent custody");
      if (fault === "unclassified") assert.equal(await readFile(unknown, "utf8"), "unclassified source");
      await f.threads.load(); assert.deepEqual(f.threads.listWorkspaceBindings(), bindings, "Cleanup changes no Workspace binding");
    });
  });
}

for (const ownerState of ["dead", "dead-ambiguous", "alive-ambiguous", "alive", "unverifiable", "revived", "offered", "authority-lost", "corrupt", "missing-reference"] as const) {
  test(`Completed command Reroute rechecks historical queue custody before temporary cleanup (${ownerState})`, async () => {
    await fixture(async frame => {
      const agentDir = join(await realpath(dirname(frame.path)), "agent");
      const directory = Paths.resolveTelegramTempDir(agentDir);
      const pollingPath = Paths.resolveTelegramSessionPollingJournalPath("leader", agentDir);
      const historical = Paths.resolveTelegramSessionJournalPath("predecessor", "manual:recipient", agentDir);
      const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:all" });
      const key = (path: string) => Journal.createTelegramUpdateJournalBindingKey({ path, botIdentity });
      const old = Journal.createTelegramUpdateJournalStore({ path: historical, botIdentity });
      old.appendBatch([300, 301].map(update_id => ({ update_id, message: {
        message_id: update_id, message_thread_id: 999, chat: { id: 7, type: "private" },
        from: { id: 7, is_bot: false }, text: "historical prompt",
      } })));
      old.markQueued({ queueKind: "prompt", receiptId: "historical", sourceUpdateIds: [300, 301],
        owner: { instanceId: "old", processId: 999999, processBirthId: "old-birth", sessionGeneration: 1 } });
      if (ownerState === "offered") old.offerQueuedHandoff({
        queueKind: "prompt", receiptId: "historical", sourceUpdateIds: [300, 301],
        expectedOwner: old.read().entries[0]!.queueOwner!,
        recipientOwner: { instanceId: "recipient", processId: 999998, processBirthId: "recipient-birth", sessionGeneration: 1 },
        handoffToken: Journal.createTelegramUpdateQueueHandoffToken(),
      });
      const original = old.read().entries;
      const references = Journal.createTelegramUpdateJournalReferenceRegistry();
      const serialize = Journal.createTelegramJournalSourceSerialization(() => join(agentDir, "journals.transaction"));
      let active = true, livenessCalls = 0, recovered = 0;
      const input = (target: Queue.TelegramQueueTarget, requiredJournalBindingKeys: readonly string[], ownInputs?: readonly Threads.TelegramTemporaryThreadInput[]) => ({
        directory, profile: "default", botIdentity, pollingPath,
        requiredJournalBindingKeys: ownerState === "missing-reference"
          ? [...requiredJournalBindingKeys, key(Paths.resolveTelegramSessionJournalPath("missing", "manual:missing", agentDir))]
          : requiredJournalBindingKeys,
        cleanup: { target: { chatId: target.chatId, threadId: target.threadId! }, ownInputs: ownInputs ?? [] },
        limits: { maxDirectoryEntries: 10000, maxFiles: 4096, maxBytes: 64 * 1024 * 1024, maxEntries: 10000, maxWork: 100000 },
        withSourceReference<T>(path: string, operation: () => T): T {
          return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key(path) }, operation);
        },
      });
      const ambiguous = ownerState.endsWith("-ambiguous");
      const canRecover = ownerState === "dead" || ownerState === "dead-ambiguous";
      const unresolvedProvision: Threads.TelegramThreadPendingProvision = {
        id: "unrelated-create", owner: "manual-follower", instanceId: "unrelated-instance",
        status: "ambiguous", startedAtMs: 1, slot: "X", threadName: "Xenon",
      };
      if (ambiguous) {
        frame.threads.upsertPendingProvision(unresolvedProvision);
        await frame.threads.persist();
      }
      const f = createAllCommandFixture("cancel", frame, pollingPath, undefined, "/start");
      const menuObservations: number[] = [];
      f.harness = f.createHarness({
        async sendStatusMessage() { menuObservations.push(f.deletions().length); },
        inspectTemporaryThreadSources: (target, required, own) => serialize(() =>
          Journal.isTelegramThreadCleanupJournalNamespaceClear(input(target, required, own)) ? [] : undefined),
        recoverTemporaryThreadDeadQueueOwners: (target, required, own, current) => {
          const removed = Journal.recoverTelegramThreadCleanupDeadQueueOwners({
            ...input(target, required, own), isCurrent: () => active && current(),
            withSourceSerialization: serialize,
            recoveryOwner: { instanceId: "current", processId: process.pid, processBirthId: "current-birth", sessionGeneration: 1 },
            getQueueProcessLiveness() {
              livenessCalls++;
              if (ownerState === "authority-lost") active = false;
              if (ownerState === "corrupt") writeFileSync(historical, "malformed");
              return ownerState === "alive" || ownerState === "alive-ambiguous" || ownerState === "revived" && livenessCalls > 1 ? "alive"
                : ownerState === "unverifiable" ? "unverifiable" : "dead";
            },
          });
          recovered += removed;
          return removed;
        },
      });
      f.worker = f.createWorker();
      try {
        await f.start();
        await f.click(f.routeOf(0));
        await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false, "The original command completed");
        assert.equal(f.deletions().length, canRecover ? 1 : 0, f.diagnose());
        assert.equal(recovered, canRecover ? 2 : 0);
        assert.deepEqual(menuObservations, [canRecover ? 1 : 0], "The live menu runs after the cleanup attempt");
        if (ambiguous) {
          await frame.threads.load();
          assert.deepEqual(frame.threads.listPendingProvisions(), [unresolvedProvision], "The unrelated uncertain creation is never reset or deleted");
        }
        if (canRecover) {
          assert.deepEqual(old.read().entries, []);
          assert.equal(f.store.listTemporaryThreads().length, 0);
          assert.ok(livenessCalls >= 2, "Preflight and journal CAS each prove death");
        } else if (ownerState === "corrupt") {
          assert.equal(await readFile(historical, "utf8"), "malformed", "Strict recovery must never repair or reset");
        } else assert.deepEqual(old.read().entries, original, "Protected receipt remains unchanged");
        assert.deepEqual(references.list(), []);
      } finally { active = false; await f.stop(); }
    });
  });
}

test("Previous-process routing controls all answer one expired choice without effects", async () => {
  const calls: string[] = [];
  const harness = createRouteHarness({ async callApi<TResponse>(method: string) { calls.push(method); return true as TResponse; } });
  for (const [index, data] of ["reroute:1:42", "reroutenew:1:42", "rerouterestore:1", "reroutecancel:1"].entries()) {
    await harness.routeRuntime.handleUpdate({ callback_query: { id: `old-${index}`, from: { id: 7, is_bot: false },
      message: { message_id: 99, message_thread_id: 55, chat: { id: 7, type: "private" } }, data } }, { cwd: "/repo" });
    assert.equal(harness.events.filter(event => event.startsWith("answer:")).at(-1), `answer:${ThreadReroute.TELEGRAM_ROUTING_CHOICE_EXPIRED}`, data);
  }
  assert.equal(ThreadReroute.TELEGRAM_ROUTING_CHOICE_EXPIRED, "Routing choice expired");
  assert.deepEqual(calls, []); assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
});

for (const fault of ["none", "transport-lost", "delete-false", "delete-throws", "retained-source", "census-unavailable", "census-throws", "census-authority-loss"] as const) {
  test(`New-world restart forgets previous live/temporary state and deletes only disposable tabs once (${fault})`, async () => {
    await fixture(async ({ store, open, threads, path, request, auth }) => {
      const successor = { executor: { instanceId: "successor", leaderEpoch: "new" }, operatorUserId: 7, isCurrent: () => true };
      const temporary = (updateId: number, threadId: number | undefined, owner = auth) => {
        const reserved = store.reserveTemporaryThread({ journalBindingKey: "cold", updateId }, String(updateId).repeat(32).slice(0, 32), owner)!.entry;
        return threadId === undefined ? reserved : store.acknowledgeTemporaryThread(reserved, { chatId: 7, threadId }, owner)!;
      };
      temporary(300, 55);
      temporary(301, request.target.threadId);
      const relocation = { ...request, source: { journalBindingKey: "cold", updateIds: [301] } };
      assert.ok(await store.commitLiveRebind(relocation, recipient("leader"), auth));
      temporary(302, undefined);
      const current = temporary(303, 57, successor);
      const coldThreads = Threads.createTelegramTopicTargetStore({ path }); await coldThreads.load();
      const cold = open({ threadStore: coldThreads }), ctx: TestContext = { cwd: "/leader" };
      const calls: unknown[][] = [];
      let active = true;
      const harness = createRouteHarness({ threadStore: coldThreads, instanceId: "successor", getCurrentLeaderEpoch: () => "new",
        getSessionGeneration: () => 1, getAdmissionJournalBinding: () => "cold", getWorkspaceRestoreStore: () => cold,
        hasWorkspaceRestoreAuthority: () => true, isContextActive: value => active && value === ctx,
        inspectTemporaryThreadSources() {
          if (fault === "census-throws") throw new Error("source read refused");
          if (fault === "census-authority-loss") active = false;
          return fault === "retained-source" ? [300] : fault === "census-unavailable" ? undefined : [];
        },
        async runWorkspaceOperation(_input, operation) { return operation(); },
        async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: unknown) {
          calls.push([method, body, options]);
          if (fault === "delete-throws") throw new Error("lost delete reply");
          return (fault !== "delete-false") as TResponse;
        } });
      const bindingsBefore = coldThreads.listWorkspaceBindings();
      const input = { ctx, journalBindingKey: "cold", signal: new AbortController().signal, isCurrent: () => true };
      const before = await readFile(path, "utf8");
      const result = await harness.routeRuntime.forgetPreviousWorld(input, () => fault === "transport-lost" ? undefined : () => true);
      if (fault === "transport-lost") {
        assert.deepEqual(result, { forgotten: 0, deleted: 0 }); assert.deepEqual(calls, []);
        assert.equal(cold.listLiveRebindings().length, 1);
        assert.equal(cold.listTemporaryThreads().length, 3);
        assert.equal(await readFile(path, "utf8"), before);
        return;
      }
      assert.deepEqual(result, { forgotten: 2, deleted: fault === "none" ? 1 : 0 }, JSON.stringify(harness.events));
      const protectedSource = fault === "retained-source" || fault.startsWith("census-");
      assert.deepEqual(calls, protectedSource ? [] : [["deleteForumTopic", { chat_id: 7, message_thread_id: 55 },
        { maxAttempts: 1, retrySafety: "non-idempotent" }]], "retained or uncertain sources block the one disposable-tab attempt");
      assert.deepEqual(cold.listLiveRebindings(), [], "prior-runtime Live Rebind metadata is forgotten");
      assert.deepEqual(cold.listTemporaryThreads(), [current], "current-instance temporary state is untouched");
      await threads.load();
      assert.deepEqual(threads.listWorkspaceBindings(), bindingsBefore, "committed bindings are never rolled back");
      assert.equal(threads.listWorkspaceBindings().some(binding => binding.target.threadId === request.target.threadId), true);
      assert.deepEqual(await harness.routeRuntime.forgetPreviousWorld(input, () => () => true), { forgotten: 0, deleted: 0 });
      assert.equal(calls.length, protectedSource ? 0 : 1, "blocked, failed or unknown deletion is never retried");
    });
  });
}

for (const membership of ["live-rebind", "temporary"] as const) {
  for (const sourceKind of ["command", "voice", "unknown"] as const) {
    test(`Historical startup retains bound originals after Live Rebind metadata is forgotten (${membership}/${sourceKind})`, async () => {
      await fixture(async ({ store, open, path, request, auth }) => {
        const options = { path: join(dirname(path), "inbox.json"),
          botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:membership-history" }) };
        const inspectAbandonment = createTestSourceAbandonmentInspector(Journal, {
          path: options.path, botToken: "fixture:membership-history",
        });
        const journal = Journal.createTelegramUpdateJournalStore(options);
        const bindingKey = Journal.createTelegramUpdateJournalBindingKey(options);
        journal.appendBatch([{ update_id: 100, message: { message_id: 12, message_thread_id: 42,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
          ...(sourceKind === "command" ? { text: "/next" } : sourceKind === "voice" ?
            { voice: { file_id: "fixture-voice", duration: 1 } } : { future_input: { value: "original" } }) } }]);
        const original = structuredClone(journal.read().entries[0]!);
        if (membership === "temporary") {
          const reserved = store.reserveTemporaryThread({ journalBindingKey: bindingKey, updateId: 101 }, "c".repeat(32), auth)!.entry;
          const temporary = store.acknowledgeTemporaryThread(reserved, request.target, auth)!;
          assert.ok(store.recordTemporaryThreadInput(temporary, { journalBindingKey: bindingKey, updateIds: [100] }, auth));
        }
        // Live Rebind makes the old input's target routable, but its saved carrier does not survive this restart.
        const relocated = await store.commitLiveRebind({ ...request, source: { journalBindingKey: bindingKey,
          updateIds: membership === "live-rebind" ? [100] : [101] } }, recipient(membership === "live-rebind" ? "leader" : "follower"), auth);
        assert.equal(relocated?.phase, "rebound");
        assert.deepEqual(store.listTemporaryThreads(), [], "The live commit consumes the temporary frame, not the original journal input");
        const coldThreads = Threads.createTelegramTopicTargetStore({ path }); await coldThreads.load();
        const cold = open({ threadStore: coldThreads }), ctx: TestContext = { cwd: "/repo" };
        const bindings = structuredClone(coldThreads.listWorkspaceBindings());
        const calls: string[] = [], handled: number[] = [], classifications: Updates.TelegramHistoricalReviewVerdict[] = [];
        const harness = createRouteHarness({ threadStore: coldThreads, instanceId: "successor", getSessionGeneration: () => 2,
          getCurrentLeaderEpoch: () => "new", getAdmissionJournalBinding: () => bindingKey,
          getWorkspaceRestoreStore: () => cold, hasWorkspaceRestoreAuthority: () => true,
          isContextActive: value => value === ctx,
          inspectTemporaryThreadSources: target => Updates.collectTelegramJournalThreadUpdateIds(journal.read().entries,
            target as { chatId: number; threadId: number }),
          async runWorkspaceOperation(_input, operation) { return operation(); },
          async callApi<TResponse>(method: string) { calls.push(method); return true as TResponse; } });
        const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Updates.TelegramUpdateFlow & Journal.TelegramJournaledUpdate, TestContext>({
          journal, getJournalBindingKey: () => bindingKey, hasAuthority: () => true, spendHistoricalInput: true,
          async shouldReviewHistoricalInput(entry, context, signal) {
            const verdict = await harness.routeRuntime.shouldReviewHistoricalInput(entry, context, signal);
            classifications.push(verdict); return verdict;
          },
          registry: { version: 1, add: () => () => {}, async dispatch(update) {
            handled.push((update as Journal.TelegramJournaledUpdate).update_id); return "consume" as const;
          } },
          defaultHandle() { assert.fail("This witness records companion dispatch, not actual Pi/model replay"); },
        });
        try {
          for (let generation = 0; generation < 2; generation++) {
            worker.start(ctx); await worker.waitForDrain();
            assert.deepEqual(journal.read().entries, [original]);
            assert.equal(worker.getState().historicalClaimCount, 1);
            assert.deepEqual(handled, []);
            if (generation === 0) await worker.stop();
          }
          assert.deepEqual(classifications, ["retain", "retain"], "A bound target does not license replay of the original");
          const forgotten = await harness.routeRuntime.forgetPreviousWorld({ ctx, journalBindingKey: bindingKey,
            signal: new AbortController().signal, isCurrent: () => true }, () => () => true);
          assert.deepEqual(forgotten, { forgotten: 0, deleted: 0 });
          assert.deepEqual(cold.listLiveRebindings(), []); assert.deepEqual(cold.listTemporaryThreads(), []);
          assert.deepEqual(journal.read().entries, [original], "Forgetting itself does not dispose of an original");
          await coldThreads.load(); assert.deepEqual(coldThreads.listWorkspaceBindings(), bindings);
          assert.deepEqual(calls, [], "Committed relocation is not rolled back or deleted");
          worker.signal(); await worker.waitForDrain();
          assert.deepEqual(journal.read().entries, [original], "The current worker claim survives new-world forgetting");
          assert.deepEqual(handled, []);
          await worker.stop(); worker.start(ctx); await worker.waitForDrain();
          assert.deepEqual(classifications, ["retain", "retain", "retain"]);
          assert.deepEqual(handled, [], "Forgetting plus a bound target never dispatches the unsupported original");
          assert.deepEqual(journal.read().entries, [original], "Retention no longer depends on forgotten membership");
          assert.equal(worker.getState().historicalClaimCount, 1);
          assert.equal(inspectAbandonment(100), undefined);
        } finally { await worker.stop(); }
      }, membership === "live-rebind" ? "leader" : "follower");
    });
  }
}

test("Cold temporary command and sibling stay held when the new-world spend is not enabled", async () => {
  await fixture(async frame => {
    const { path, open } = frame;
    const f = createAllCommandFixture("created", frame);
    try {
      await f.start(); await f.typeInTab(150, "still-unassigned sibling");
      assert.equal(f.choosers.length, 2);
      const sourceBodies = structuredClone(f.journal.read().entries.map(value => value.update));
      const temporary = structuredClone(f.store.listTemporaryThreads()[0]);
      await f.worker.stop();
      const coldThreads = Threads.createTelegramTopicTargetStore({ path }); await coldThreads.load();
      const coldStore = open({ threadStore: coldThreads }), context: TestContext = { cwd: "/repo" };
      f.harness = f.createHarness({ threadStore: coldThreads, instanceId: "successor", getSessionGeneration: () => 2,
        getCurrentLeaderEpoch: () => "successor-epoch", isContextActive: ctx => ctx === context,
        getWorkspaceRestoreStore: () => coldStore });
      f.worker = f.createWorker(true, f.resolve()!.journal);
      const bytes = readFileSync(path, "utf8");
      f.worker.start(context); await f.worker.waitForDrain(); await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.deepEqual(f.journal.read().entries.map(value => value.update), sourceBodies);
      assert.deepEqual(f.journal.read().entries.map(value => value.state), ["pending", "pending"]);
      assert.deepEqual(coldStore.listTemporaryThreads(), [temporary]);
      assert.equal(readFileSync(path, "utf8"), bytes, "cold classification never adopts or consumes sources");
      assert.equal(f.creations.length, 1);
      assert.equal(f.choosers.length, 2, "a cold source never republishes ordinary controls as a side effect of dispatch");
      assert.equal(f.harness.events.includes("status-menu"), false);
      assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      assert.deepEqual(f.deletions(), [], "classification is not the future cold-disposal grant");
      assert.deepEqual(f.journal.read().sourceCompletions ?? [], []);
      assert.equal(f.inspectAbandonment(123), undefined);
      assert.equal(f.inspectAbandonment(150), undefined);
    } finally { await f.stop(); }
  });
});

async function assertCreationScenario(scenario: AllCommandScenario, f: AllCommandFixture): Promise<void> {
  if (scenario === "prompt-in-tab") {
    await f.typeInTab(150, "typed in the routing tab", 30);
    assert.equal(f.choosers.length, 2, "a prompt typed in the tab gets its own chooser");
    await f.click(f.routeOf(1), 502);
    assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 1, "the prompt is delivered");
    assert.deepEqual(f.deletions(), [],
      "another source's Forward cannot remove a retained temporary tab");
    assert.equal(f.harness.events.some(event => event.includes("tap again to close the tab")), false,
      "a Forward completes its own input; the tab's removal is a separate, delayed lifecycle");
    assert.equal(f.store.listTemporaryThreads().length, 1);
    await f.click(f.routeOf(0));
    assert.equal(f.deletions().length, 0,
      "the command's own Forward must not bypass another input's unresolved cleanup and receipt protection");
    assert.equal(f.store.listTemporaryThreads().length, 1);
    return;
  }
  if (scenario === "expired-new") {
    assert.deepEqual(f.creations, [], "an expired, never-presented replay keeps the legacy terminal settlement");
    assert.deepEqual(f.store.listTemporaryThreads(), []);
    assert.equal(f.journal.read().entries.some(value => value.updateId === 123), false);
    return;
  }
  if (scenario === "expired-presented") {
    assert.deepEqual(f.creations, [], "a presented tab is reused, never recreated");
    assert.equal(f.choosers.length, 1, "age does not expire an owner-visible tab");
    assert.deepEqual(f.choosers[0]!.target, { chatId: 7, threadId: 55 });
    assert.equal(f.journal.read().entries.some(value => value.updateId === 123), true, "the original stays in custody");
    return;
  }
  if (scenario === "authority-off" || scenario === "foreign-sender") {
    assert.deepEqual(f.creations, [], "without exact leader and owner authority no tab is created");
    assert.deepEqual(f.store.listTemporaryThreads(), []);
    return;
  }
  assert.equal(f.creations.length, 1);
  assert.match(JSON.stringify(f.creations[0]), /"chat_id":7,"name":"🚦 Routing"/);
  const [entry] = f.store.listTemporaryThreads();
  assert.deepEqual(entry?.source, { journalBindingKey: f.bindingKey, updateId: 123 });
  assert.equal(f.journal.read().entries.find(value => value.updateId === 123)?.state === "pending" ||
    f.journal.read().entries.find(value => value.updateId === 123)?.state === "retry-wait", true, "the original stays in custody");
  assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0, "nothing is sent to Pi before explicit routing");
  assert.equal(f.harness.events.some(event => event.startsWith("interactive:") ), false, "no legacy chooser is published in All");
  if (scenario === "create-error" || scenario === "no-thread-id") {
    assert.equal(entry?.phase, "creating", "an unconfirmed creation stays an unknown outcome");
    assert.deepEqual(f.choosers, []);
    assert.equal(f.harness.events.some(event => event.startsWith("reply:")), false, "uncertain tab creation never emits fallback guidance in All");
  } else {
    assert.equal(entry?.phase, "created");
    assert.deepEqual(entry?.target, { chatId: 7, threadId: 55 });
    if (scenario === "publication-failure") {
      assert.deepEqual(f.choosers, [], "a failed publication leaves the source retryable");
      f.worker.signal(); await f.sleep(1100); await f.worker.waitForDrain();
    }
    assert.equal(f.choosers.length, 1);
    assert.deepEqual(f.choosers[0]!.target, { chatId: 7, threadId: 55 });
    assert.match(f.choosers[0]!.text, /<b>🚦 Route <code>\/\w+<\/code>:<\/b>/);
    assert.doesNotMatch(f.choosers[0]!.text, /This tab was opened|nothing has been sent|Cancel routing keeps/);
    assert.match(f.choosers[0]!.markup, /reroutemenu:[a-z0-9]+/);
    assert.match(f.choosers[0]!.markup, /🔁 Restore: move a Pi into this tab/);
    assert.doesNotMatch(f.choosers[0]!.markup, /"callback_data":"reroute:/);
  }
  // Restart: the same pending source reuses its entry and never creates another tab.
  const published = f.choosers.length;
  await f.worker.stop();
  f.harness = f.createHarness();
  f.worker = f.createWorker();
  f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
  assert.equal(f.creations.length, 1, "restart never repeats createForumTopic");
  assert.equal(f.store.listTemporaryThreads().length, 1);
  if (entry?.phase === "created") {
    assert.equal(f.choosers.length, published + 1, "restart republishes the chooser in the same tab");
    assert.deepEqual(f.choosers.at(-1)!.target, { chatId: 7, threadId: 55 });
  } else assert.equal(f.choosers.length, 0);
  assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
}

for (const kind of ["command", "prompt"] as const) {
test(`A known temporary chooser never falls back to unguarded dispatch when its store becomes unavailable (${kind})`, async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("cancel", frame);
    let available = true, attempts = 0;
    f.harness = f.createHarness({ getWorkspaceRestoreStore: () => available ? f.store : undefined,
      async sendStatusMessage() { attempts++; }, async processInbound(files, rawText) {
        attempts++; return { rawText, promptFiles: files, handlerOutputs: [], handledFiles: [] };
      } });
    try {
      await f.start();
      if (kind === "prompt") await f.typeInTab(150, "fresh known member");
      const route = f.routeOf(kind === "prompt" ? 1 : 0), before = readFileSync(frame.path, "utf8");
      available = false;
      await f.click(route, kind === "prompt" ? 502 : 501); await f.click(route, kind === "prompt" ? 502 : 501);
      assert.equal(attempts, 0);
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
      assert.equal(readFileSync(frame.path, "utf8"), before, "unavailable evidence never grants issuance or legacy fallback");
      assert.equal(f.inspectAbandonment(123), undefined);
      assert.deepEqual(f.deletions(), []);
    } finally { await f.stop(); }
  });
});

}

for (const fault of ["command-before-source-write", "command-after-source-write", "prompt-preparation",
  "issue-before", "issue-after", "issue-authority-loss"] as const) {
  test(`Local temporary Forward keeps its one-shot group across local interruption (${fault})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame), selected = fault === "prompt-preparation" ? 150 : 123;
      const group = { journalBindingKey: f.bindingKey, updateIds: [selected] };
      let attempts = 0, issueFault = fault.startsWith("issue-");
      const seen: Threads.TelegramTemporaryThreadEntry[] = [];
      const sourceJournal = { ...f.journal, removeCompleted(ids: readonly number[]) {
        if (!fault.startsWith("command-") || !ids.includes(123)) return f.journal.removeCompleted(ids);
        if (fault === "command-after-source-write") f.journal.removeCompleted(ids);
        throw new Error("source completion acknowledgement unavailable");
      } };
      const store = { ...f.store, recordTemporaryThreadForwardIssued(expected: Threads.TelegramTemporaryThreadEntry,
        input: Threads.TelegramTemporaryThreadInput, authority: Threads.TelegramWorkspaceRestoreAuthority) {
        if (!issueFault) return f.store.recordTemporaryThreadForwardIssued(expected, input, authority);
        issueFault = false;
        return f.open({ onPublicationBoundary(boundary) {
          if (fault === "issue-before" && boundary === "after-write-before-rename") throw new Error("local issuance fault");
          if (boundary === "after-rename") {
            if (fault === "issue-after") throw new Error("local issuance reply lost");
            if (fault === "issue-authority-loss") f.temporaryAuthority = false;
          }
        } }).recordTemporaryThreadForwardIssued(expected, input, authority);
      } };
      f.harness = f.createHarness({ getWorkspaceRestoreStore: () => store,
        async sendStatusMessage() { attempts++; seen.push(f.store.listTemporaryThreads()[0]!); },
        async processInbound() {
          attempts++; seen.push(f.store.listTemporaryThreads()[0]!);
          throw new Error("local prompt preparation failed");
        } });
      f.worker = f.createWorker(false, sourceJournal);
      try {
        await f.start(); await f.typeInTab(150, "independent prompt sibling");
        const route = f.routeOf(selected === 123 ? 0 : 1);
        await f.click(route, selected === 123 ? 501 : 502);
        assert.equal(attempts, fault.startsWith("issue-") ? 0 : 1);
        const issued = f.store.listTemporaryThreads()[0]!;
        assert.equal(issued.forwardProtocol, "one-shot-v1", "creation records coverage of local and follower Forward paths");
        assert.deepEqual(issued.forwardedInputs, fault === "issue-before" ? undefined : [group]);
        if (attempts) assert.deepEqual(seen[0]?.forwardedInputs, [group], "issuance precedes command handling and prompt preparation");
        const original = f.journal.read().entries.find(entry => entry.updateId === selected);
        assert.equal(original?.state, fault === "command-after-source-write" ? undefined : "pending",
          "missing originals after commit never substitute for a source ACK");
        assert.equal(issued.completedInputs, undefined, "an unavailable source ACK cannot fabricate completion");
        assert.equal(f.inspectAbandonment(selected), undefined);
        assert.deepEqual(f.deletions(), []);
        f.temporaryAuthority = true;
        await f.click(route, selected === 123 ? 501 : 502);
        assert.equal(attempts, fault === "issue-before" ? 1 : fault.startsWith("issue-") ? 0 : 1,
          "only an unpublished grant may receive its first attempt; an issued group never re-enters local code");
        const retained = f.store.listTemporaryThreads()[0]!;
        assert.deepEqual(retained.forwardedInputs, [group]);
        if (fault === "issue-before") {
          assert.deepEqual(retained.completedInputs, [group], "a positively completed retry closes only its own group");
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending");
          return;
        }
        const other = selected === 123 ? 150 : 123;
        await f.click(f.cancelOf(other === 123 ? 0 : 1), other === 123 ? 501 : 502);
        assert.ok(f.inspectAbandonment(other), "the unissued sibling remains independently cancellable");
        assert.equal(f.inspectAbandonment(selected), undefined, "unknown issued input is never cancelled");
        await f.worker.stop();
        const coldThreads = Threads.createTelegramTopicTargetStore({ path: frame.path }); await coldThreads.load();
        const coldStore = f.open({ threadStore: coldThreads }), context: TestContext = { cwd: "/repo" };
        f.harness = f.createHarness({ threadStore: coldThreads, getWorkspaceRestoreStore: () => coldStore,
          instanceId: "successor", getSessionGeneration: () => 2, getCurrentLeaderEpoch: () => "successor-epoch",
          isContextActive: ctx => ctx === context, async sendStatusMessage() { assert.fail("cold source cannot replay a local command"); } });
        f.worker = f.createWorker(true, f.resolve()!.journal);
        const bytes = readFileSync(frame.path, "utf8");
        f.worker.start(context); await f.worker.waitForDrain();
        const cold = coldStore.listTemporaryThreads()[0]!;
        assert.deepEqual(cold.forwardedInputs, [group]);
        assert.equal(cold.completedInputs, undefined, "cold absence and held status remain nonterminal");
        assert.equal(readFileSync(frame.path, "utf8"), bytes, "startup and veto never reset/adopt the issued grant");
        assert.equal(f.inspectAbandonment(selected), undefined);
        assert.deepEqual(f.deletions(), []);
        assert.equal(f.creations.length, 1, "no replacement tab is created");
      } finally { await f.stop(); }
    });
  });
}

async function assertForwardScenario(scenario: AllCommandScenario, f: AllCommandFixture): Promise<void> {
  if (scenario === "forward-prompt-then-cancel") {
    await f.typeInTab(150, "independent Forward prompt");
    await f.click(f.routeOf(1), 502);
    assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "queued");
    assert.equal(f.store.listTemporaryThreads()[0]?.completedInputs, undefined, "admission is not Forward completion");
    await f.click(f.cancelOf(0), 501);
    await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.ok(f.inspectAbandonment(123));
    assert.equal(f.store.listTemporaryThreads().length, 1);
    assert.deepEqual(f.deletions(), [], "an independently queued prompt protects the tab despite sibling cancellation");
    await f.handOffQueuedInput(150);
    assert.ok(f.completedHints.includes(150));
    await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.equal(f.deletions().length, 1, "positive ordinary receipt disposition permits delayed all-resolved cleanup");
    assert.deepEqual(f.store.listTemporaryThreads(), []);
    assert.equal(f.inspectAbandonment(150), undefined);
    assert.deepEqual(f.journal.read().entries, []);
    assert.equal(f.harness.events.includes("status-menu"), false, "the cancelled All command never executes");
    return;
  }
  if (scenario.startsWith("forward-sibling-follower")) {
    await f.typeInTab(150, "unforwarded sibling for a follower tab", 30);
    assert.equal(f.choosers.length, 2);
    await f.click(f.routeOf(0), 501);
    if (scenario.includes("-issue-")) {
      const after = scenario.endsWith("-issue-after");
      assert.deepEqual(f.admittedIds, [], "a failed issuance publication sends nothing");
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
      assert.equal(f.store.listTemporaryThreads()[0]?.forwardedInputs?.length ?? 0, after ? 1 : 0, "only a published fact is durable");
      await f.click(f.routeOf(0), 501);
      assert.deepEqual(f.admittedIds, after ? [] : [123], after ? "an ambiguous published issuance is never retried" : "an unpublished issuance may be retried safely");
      assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), after, "only a positive accepted Forward disposes the source");
      return;
    }
    if (f.loseDeliveryReply) {
      if (scenario.endsWith("-restore-other")) {
        const siblingId = f.choosers[1]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1];
        await f.click(`rerouterestore:${siblingId}`, 502);
        await f.click(`reroutenew:${siblingId}:10`, 502);
        assert.deepEqual(f.store.listLiveRebindings(), [], "Restore cannot select another group while its sibling Forward is issued and unknown");
        assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, { chatId: 7, threadId: 10 });
        assert.deepEqual(f.admittedIds, [123]);
        f.assertFollowerExecution();
      }
      await f.assertLostDeliveryProtection();
      if (scenario.endsWith("-retry")) {
        await f.click(f.routeOf(0), 501);
        f.assertFollowerExecution();
        assert.deepEqual(f.admittedIds, [123], "an uncertain Forward never issues a second delivery in the same runtime");
        assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
        assert.ok(f.inspectAbandonment(150));
        assert.ok(f.harness.events.includes("answer:Delivery unconfirmed; not resending"));
        await f.click(f.cancelOf(0), 501);
        await f.click(`rerouterestore:${f.choosers[0]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1]}`, 501);
        assert.equal(f.inspectAbandonment(123), undefined, "uncertain issued work cannot be cancelled or rerouted as an unassigned source");
        assert.deepEqual(f.store.listLiveRebindings(), [], "another Restore cannot borrow the uncertain Forward source");
        assert.deepEqual(f.admittedIds, [123]);
        assert.equal(f.deletions().length, 0);
        assert.equal(f.store.listTemporaryThreads().length, 1);
        if (f.drainRecipient) f.assertFollowerExecution();
      }
      if (scenario.endsWith("-restart")) {
        assert.deepEqual(f.store.listTemporaryThreads()[0]?.forwardedInputs?.flatMap(input => input.updateIds), [123], "issuance is durable before the lost reply");
        await f.worker.stop(); f.harness = f.createHarness(); f.worker = f.createWorker();
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain(); await f.harness.routeRuntime.waitForRestoreSettlement();
        const republished = f.choosers.length;
        assert.ok(republished >= 3, "restart republishes the held source's chooser");
        await f.click(f.routeOf(republished - 1), 503);
        assert.deepEqual(f.admittedIds, [123], "a restarted leader never repeats an issued Forward");
        assert.ok(f.harness.events.includes("answer:Delivery unconfirmed; not resending"), f.harness.events.join("\n"));
        await f.click(`rerouterestore:${f.choosers[republished - 1]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1]}`, 503);
        await f.click(`reroutenew:${f.choosers[republished - 1]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1]}:10`, 503);
        assert.deepEqual(f.store.listLiveRebindings(), [], "Restore cannot borrow the issued Forward source after restart");
        assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
        assert.equal(f.inspectAbandonment(123), undefined);
        assert.deepEqual(f.admittedIds, [123]);
        assert.deepEqual(f.deletions(), []);
        assert.equal(f.store.listTemporaryThreads().length, 1);
        if (f.drainRecipient) f.assertFollowerExecution();
      }
      return;
    }
    assert.deepEqual(f.forwardedIds(), [123], `only the selected input is forwarded to the follower: ${f.diagnose()}`);
    f.assertFollowerExecution();
    if (f.drainRecipient) {
      await f.click(f.routeOf(0), 501);
      f.assertFollowerExecution();
      assert.deepEqual(f.forwardedIds(), [123], "a stale Forward click does not admit another delivery");
    }
    assert.equal(f.harness.events.includes("status-menu"), false, "the leader does not run a follower's command");
    await f.settleUntil(() => f.store.listTemporaryThreads()[0]?.completedInputs?.length === 1);
    assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
    assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending");
    assert.equal(f.store.listTemporaryThreads()[0]?.completedInputs?.length, 1, f.diagnose());
    await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.deepEqual(f.deletions(), [], "an unforwarded sibling keeps the tab");
    await f.click(f.cancelOf(1), 502);
    await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.deepEqual(f.forwardedIds(), [123], "cancellation never forwards");
    f.assertFollowerExecution();
    assert.equal(f.deletions().length, 1, "the last resolution removes the tab once");
    assert.equal(f.deletions()[0]!.body.message_thread_id, 55);
    assert.deepEqual(f.store.listTemporaryThreads(), []);
    assert.ok(f.inspectAbandonment(150));
    return;
  }
  if (scenario === "forward-then-cancel" || scenario === "cancel-then-forward") {
    await f.typeInTab(150, "unforwarded sibling", 30);
    assert.equal(f.choosers.length, 2);
    const forward = f.routeOf(0);
    const cancel = f.cancelOf(1);
    if (scenario === "forward-then-cancel") {
      await f.click(forward, 501);
      assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1, "the command runs once");
      assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false, "only the forwarded input is gone");
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending", "the unforwarded input remains");
      assert.equal(f.store.listTemporaryThreads()[0]?.completedInputs?.length, 1);
      await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.deepEqual(f.deletions(), [], "an unresolved sibling keeps the tab");
      await f.click(cancel, 502);
    } else {
      await f.click(cancel, 502);
      assert.deepEqual(f.deletions(), [], "the Forward-able input still holds the tab");
      await f.click(forward, 501);
      assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1);
    }
    await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.equal(f.deletions().length, 1, "the last resolution removes the tab once");
    assert.equal(f.deletions()[0]!.body.message_thread_id, 55);
    assert.deepEqual(f.store.listTemporaryThreads(), []);
    assert.ok(f.inspectAbandonment(150), "the cancelled input stays privately retained");
    assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
    return;
  }
  if (scenario === "forward-with-prompt" || scenario === "forward-other-tab") return assertSiblingProtection(scenario, f);
  const route = f.routeOf(0);
  if (scenario === "forward-authority-lost") f.temporaryAuthority = false;
  await f.click(route);
  if (scenario === "forward-authority-lost") {
    assert.equal(f.apiCalls.some(call => call.method === "deleteForumTopic"), false, "a lost leader epoch never deletes the tab");
    assert.equal(f.store.listTemporaryThreads().length, 1, "only a current leader retires the entry");
    return;
  }
  if (scenario === "forward-double") await f.click(route);
  assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1, "the command runs once in the selected Pi");
  assert.equal(f.journal.read().entries.some(value => value.updateId === 123), false, "routing completes the All original");
  assert.ok(f.apiCalls.some(call => call.method === "deleteForumTopic" && call.body.message_thread_id === 55),
    "Forward removes the freshly created tab");
  assert.equal(f.creations.length, 1);
  assert.deepEqual(f.store.listTemporaryThreads().length, 0,
    "only current authority retires the entry after durable completion");
  return;
}

async function assertCancelScenario(scenario: AllCommandScenario, f: AllCommandFixture): Promise<void> {
  if (scenario === "cancel-two-prompts" || scenario === "cancel-two-prompts-reverse") {
    await f.typeInTab(150, "second cancellable input", 30);
    const primary = f.cancelOf(0);
    const sibling = f.cancelOf(1);
    const order = scenario === "cancel-two-prompts" ? [[primary, 501, 123], [sibling, 502, 150]] as const : [[sibling, 502, 150], [primary, 501, 123]] as const;
    for (const [index, [action, chooserId, updateId]] of order.entries()) {
      await f.click(action, chooserId);
      assert.ok(f.inspectAbandonment(updateId));
      const removed = f.deletions();
      if (index === 0) {
        const mid = f.store.listTemporaryThreads()[0]!;
        assert.ok(mid.cancelledInputs?.some(input => input.updateIds.includes(updateId)));
        assert.deepEqual(removed, [], "one cancelled input never grants whole-tab deletion while another remains");
        assert.equal(Threads.isTelegramTemporaryThreadFullyResolved(mid), false);
        const cold = Threads.createTelegramTopicTargetStore({ path: f.path }); await cold.load();
        assert.deepEqual(f.open({ threadStore: cold }).listTemporaryThreads()[0]?.cancelledInputs, mid.cancelledInputs);
      } else {
        assert.equal(removed.length, 1, "the last cancelled input removes the tab once after the quiet period");
        assert.equal(removed[0]!.body.message_thread_id, 55);
        assert.deepEqual(f.store.listTemporaryThreads(), [], "confirmed removal retires the whole entry");
      }
    }
    assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
    assert.equal(f.journal.read().operatorDispositions?.filter(item => item.updateId === 123 || item.updateId === 150).length, 2);
    return;
  }
  if (scenario === "cancel-proof-missing" || scenario === "cancel-proof-foreign" || scenario === "cancel-proof-authority-loss" ||
      scenario === "cancel-marker-before" || scenario === "cancel-marker-after" || scenario === "cancel-marker-no-proof") {
    const cancel = f.cancelOf(0);
    await f.click(cancel);
    assert.ok(f.inspectAbandonment(123), "source cancellation remains committed regardless of marker faults");
    assert.equal(f.store.listTemporaryThreads()[0]?.cancelledInputs?.length ?? 0, scenario === "cancel-marker-after" ? 1 : 0);
    assert.equal(f.store.listTemporaryThreads().length, 1);
    assert.deepEqual(f.deletions(), []);
    assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
    const retained = readFileSync(f.inspectAbandonment(123)!.retainedPath, "utf8");
    if (f.cancellationFault) {
      f.cancellationFault = false;
      await f.click(cancel);
      assert.equal(f.deletions().length, 1, "a fresh exact proof retry may reconcile the marker without recancelling the source");
    } else {
      await f.click(cancel);
      assert.deepEqual(f.deletions(), []);
    }
    assert.equal(f.journal.read().operatorDispositions?.filter(item => item.updateId === 123).length, 1);
    assert.equal(readFileSync(f.inspectAbandonment(123)!.retainedPath, "utf8"), retained);
    return;
  }
  if (scenario === "cancel-with-prompt") return assertSiblingProtection(scenario, f);
  if (scenario === "cancel-after-restart") {
    await f.worker.stop(); f.harness = f.createHarness(); f.worker = f.createWorker();
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    assert.equal(f.choosers.length, 2);
    assert.doesNotMatch(f.choosers[1]!.markup, /reroutecancel:/,
      "a source from before restart has no fresh-cancellation evidence, so Cancel is not offered");
    assert.deepEqual(f.deletions(), []);
    assert.equal(f.store.listTemporaryThreads().length, 1);
    return;
  }
  assert.doesNotMatch(f.choosers[0]!.text, /Cancel routing keeps|If no other input remains/);
  const cancel = f.cancelOf(0);
  await f.click(cancel);
  if (scenario === "cancel-double") await f.click(cancel);
  const disposition = f.journal.read().operatorDispositions?.filter(item => item.updateId === 123) ?? [];
  assert.equal(disposition.length, 1, "the original is abandoned exactly once");
  assert.ok(f.inspectAbandonment(123), "the original is retained privately");
  assert.equal(f.harness.events.includes("status-menu"), false, "a cancelled command never runs");
  assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
  const deletes = f.deletions();
  assert.equal(deletes.length, 1, "one removal attempt, never repeated automatically");
  assert.equal(deletes[0]!.body.message_thread_id, 55, "only the source's own tab is removed");
  if (scenario === "cancel-delete-fails") {
    assert.equal(f.store.listTemporaryThreads().length, 1, "an unconfirmed removal keeps the tab protected");
    assert.ok(f.harness.events.includes("delete-message:7:501"), "the chooser is gone even when the tab stays");
  } else {
    assert.deepEqual(f.store.listTemporaryThreads(), [], "confirmed removal retires the entry");
    assert.ok(f.harness.events.includes("answer:Routing cancelled"), f.harness.events.join("\n"));
  }
  return;
}

for (const input of [
  { text: "/start", title: "/start" },
  { text: "/status", title: "/status" },
  { text: "/hidden_parity", title: "/hidden_parity" },
  { text: "/parity_template", title: "/parity_template" },
  { text: "a plain All prompt", title: "prompt" },
] as const) for (const nativeTab of [false, true]) {
  test(`Commands and prompts share the owner routing menu (${input.title}; native=${nativeTab})`, async () => {
    const unregister = Commands.registerTelegramCommand({ name: "hidden_parity", showInMenu: false,
      handler() { assert.fail("No registered command executes before routing selection"); } });
    try {
      await fixture(async frame => {
        const f = await createAllCommandFixture("cancel", frame);
        f.harness = f.createHarness({ getCommands: () => [{ name: "parity_template", source: "prompt", sourceInfo: { path: "/unused/parity.md" } }] });
        f.worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
          journal: f.journal, getJournalBindingKey: () => f.bindingKey, hasAuthority: () => true,
          expireRoutingInput: f.harness.routeRuntime.expireRoutingInput,
          defaultHandle: (update, ctx, execution) => f.harness.routeRuntime.handleUpdate(update, ctx, execution),
        });
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        try {
          f.journal.appendBatch([{ update_id: 123, message: { message_id: 12,
            ...(nativeTab ? { message_thread_id: 55 } : {}), chat: { id: 7, type: "private" },
            from: { id: 7, is_bot: false }, text: input.text } }]);
          f.worker.signal(); await f.worker.waitForDrain();
          assert.equal(f.choosers.length, 1);
          const root = JSON.parse(f.choosers[0]!.markup).inline_keyboard;
          assert.deepEqual(root.map((row: Array<{ text: string }>) => row[0]!.text),
            ["🔀 Reroute: send it to a Pi thread", "🔁 Restore: move a Pi into this tab", "⛔️ Cancel routing"]);
          // Tabs are never named after their first input: prompts can follow into the same tab.
          if (!nativeTab) assert.deepEqual(f.creations, [{ chat_id: 7, name: "🚦 Routing" }], "every temporary routing tab carries the route name");
          else assert.deepEqual(f.creations, [], "A Telegram-provided tab is reused, never duplicated");
          assert.deepEqual(f.apiCalls.filter(call => call.method === "editForumTopic"), [], "a tab keeps Telegram's own name");
          assert.equal(f.harness.events.includes("status-menu"), false);
          assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
          const before = f.journal.read().entries.find(entry => entry.updateId === 123);
          assert.ok(before, "The exact source stays pending until the operator selects a route");
          assert.equal(before.routingInput?.phase, "waiting", "All supported chooser sources share the fixed routing lifetime");
          await f.click(root[2][0].callback_data);
          const retained = f.inspectAbandonment(123);
          assert.ok(retained, "The same Cancel privately retains commands and prompts");
          assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
          if (nativeTab) assert.deepEqual(f.deletions(), [], "A received target is not fabricated temporary deletion authority");
          else assert.equal(f.deletions().length, 1, "A positively created temporary tab keeps its last-Cancel cleanup");
        } finally { await f.stop(); }
      });
    } finally { unregister(); }
  });
}

test("Private /start uses the top-level Thread address, not a nested Reply", async () => {
  for (const [label, addressed, hasReply] of [
    ["addressed plain", true, false],
    ["addressed reply", true, true],
    ["addressless plain", false, false],
    ["nested reply only", false, true],
  ] as const) {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      const menus: Queue.TelegramQueueTarget[] = [];
      f.harness = f.createHarness({
        async sendStatusMessage(chatId, _replyToMessageId, _ctx, threadId) {
          menus.push({ chatId, threadId });
        },
      });
      f.worker = f.createWorker();
      const chat = { id: 7, type: "private" as const };
      const reply: TestMessage = { chat, message_id: 11, message_thread_id: 10, from: { id: 8, is_bot: true } };
      try {
        f.worker.start({ cwd: "/repo" });
        await f.worker.waitForDrain();
        f.journal.appendBatch([{ update_id: 123, message: {
          chat, message_id: 12, from: { id: 7, is_bot: false }, text: "/start",
          entities: [{ type: "bot_command", offset: 0, length: 6 }],
          ...(addressed ? { message_thread_id: 10, is_topic_message: true } : {}),
          ...(hasReply ? { reply_to_message: reply } : {}),
        } }]);
        f.worker.signal();
        await f.worker.waitForDrain();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(menus, addressed ? [{ chatId: 7, threadId: 10 }] : [], label);
        assert.deepEqual(f.creations, addressed ? [] : [{ chat_id: 7, name: "🚦 Routing" }], label);
        assert.equal(f.choosers.length, addressed ? 0 : 1, label);
        const source = f.journal.read().entries.find(entry => entry.updateId === 123);
        assert.equal(source?.state, addressed ? undefined : "pending", label);
        assert.equal(source === undefined, addressed, label);
      } finally { await f.stop(); }
    });
  }
});

for (const text of ["/status", "a plain All prompt"]) {
  test(`Uniform All chooser dispatches only its selected input (${text})`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      try {
        f.journal.appendBatch([{ update_id: 123, message: { message_id: 12, chat: { id: 7, type: "private" },
          from: { id: 7, is_bot: false }, text } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        const root = JSON.parse(f.choosers[0]!.markup).inline_keyboard;
        await f.click(root[0][0].callback_data);
        assert.equal(f.harness.events.includes("status-menu"), false);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        await f.click(f.routeOf(0));
        if (text === "/status") {
          assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1);
          assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
        } else {
          assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 1);
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
        }
        await f.click(f.routeOf(0));
        assert.equal(f.harness.events.filter(event => event === "status-menu").length, text === "/status" ? 1 : 0);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, text === "/status" ? 0 : 1);
      } finally { await f.stop(); }
    });
  });
}

for (const proof of ["implicit", "manual", "string-flag", "foreign-creator", "historical", "context-changed", "generation-changed"] as const) {
  test(`Native New Chat cleanup requires fresh exact implicit creation (${proof})`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      let generation = 1;
      f.harness = f.createHarness({ getSessionGeneration: () => generation });
      const creation = { update_id: 120, message: { message_id: 9, message_thread_id: 55,
        chat: { id: 7, type: "private" as const }, from: { id: proof === "foreign-creator" ? 8 : 7, is_bot: false },
        forum_topic_created: { name: "New Chat", icon_color: 9367192,
          is_name_implicit: proof === "manual" ? false : proof === "string-flag" ? "true" : true } } };
      try {
        if (proof === "historical") f.journal.appendBatch([creation]);
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        if (proof !== "historical") { f.journal.appendBatch([creation]); f.worker.signal(); await f.worker.waitForDrain(); }
        if (proof === "context-changed") {
          await f.worker.stop(); f.worker = f.createWorker(); f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        }
        if (proof === "generation-changed") generation++;
        f.journal.appendBatch([{ update_id: 123, message: { message_id: 12, message_thread_id: 55,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "gibberish native All prompt" } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        assert.equal(f.choosers.length, 1);
        assert.deepEqual(f.creations, [], "Observed native creation never issues another createForumTopic");
        assert.equal(f.store.listTemporaryThreads().length, proof === "implicit" ? 1 : 0);
        await f.click(f.cancelOf(0));
        assert.ok(f.inspectAbandonment(123));
        assert.equal(f.deletions().length, proof === "implicit" ? 1 : 0, "Only a fresh literal implicit creation may enter normal temporary cleanup");
        assert.deepEqual(f.store.listTemporaryThreads(), []);
      } finally { await f.stop(); }
    });
  });
}

// Telegram clients differ when the operator sends from All: Android names a native tab after the input, desktop typed
// text opens a generic "New Chat" tab, desktop menu commands and bots without user topics create none.
for (const variant of [
  { name: "mobile menu command", native: { id: 120, name: "/start" }, text: "/start", adopted: true },
  { name: "mobile typed text", native: { id: 120, name: "deploy the release" }, text: "deploy the release", adopted: true },
  { name: "desktop New Chat before All input", native: { id: 120, name: "New Chat" }, text: "deploy the release", adopted: true },
  { name: "no native tab", native: undefined, text: "/start", adopted: false },
  { name: "stale unrelated native tab", native: { id: 118, name: "New Chat" }, text: "/start", adopted: false },
] as const) {
  test(`All input uses the native tab its client created, or exactly one new routing tab (${variant.name})`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      const now = Math.floor(Date.now() / 1000);
      try {
        if (variant.native) {
          f.journal.appendBatch([{ update_id: variant.native.id, message: { message_id: 9, message_thread_id: 77, date: now,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
            forum_topic_created: { name: variant.native.name, icon_color: 7322096, is_name_implicit: true } } }]);
          f.worker.signal(); await f.worker.waitForDrain();
        }
        const command = variant.text.startsWith("/");
        f.journal.appendBatch([{ update_id: 121, message: { message_id: 10, date: now + 1,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: variant.text,
          ...(command ? { entities: [{ type: "bot_command", offset: 0, length: variant.text.length }] } : {}) } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        assert.equal(f.choosers.length, 1);
        assert.equal(f.creations.length, variant.adopted ? 0 : 1, "One routing tab per All input");
        const [entry] = f.store.listTemporaryThreads();
        assert.equal(entry?.source.updateId, 121);
        assert.equal(entry?.target?.threadId === 77, variant.adopted);
        assert.equal((f.choosers[0]!.target as { threadId?: number }).threadId === 77, variant.adopted);
        assert.deepEqual(f.apiCalls.filter(call => call.method === "editForumTopic").map(call => call.body.message_thread_id),
          variant.adopted ? [77] : [], "The adopted native tab is renamed once to the routing name");
        // Cancel is pressed inside the tab that actually holds the chooser.
        const tab = (f.choosers[0]!.target as { threadId: number }).threadId;
        f.journal.appendBatch([{ update_id: 300, callback_query: { id: "native-cancel", from: { id: 7, is_bot: false }, data: f.cancelOf(0),
          message: { message_id: 501, message_thread_id: tab, chat: { id: 7, type: "private" } } } }]);
        f.worker.signal(); await f.worker.waitForDrain(); await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(f.deletions().some(call => call.body.message_thread_id === 77), variant.adopted,
          "The adopted native tab leaves with the routing lifecycle; an unrelated one is never claimed");
        assert.ok(f.harness.events.includes("delete-message:7:10"), "Cancel discards the input together with its routing tab");
      } finally { await f.stop(); }
    });
  });
}

// The Bot API files a threadless All input in All even when mobile first draws it in its new tab. The routing tab gets a
// forwarded copy, so a restored Thread keeps the input it answers; the original never goes without that copy.
for (const variant of [
  { name: "a native tab", native: true, forwardFails: false },
  { name: "a bot-created tab", native: false, forwardFails: false },
  { name: "a native tab whose forward failed", native: true, forwardFails: true },
] as const) {
  test(`Live Rebind keeps the All input visible in ${variant.name}`, async () => {
    const { native } = variant;
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      f.forwardFails = variant.forwardFails;
      let identity: Parameters<NonNullable<RouteHarnessOptions["setCurrentLeaderIdentity"]>>[0] =
        { target: { chatId: 7, threadId: 10 }, slot: "A", threadName: "Atlas" };
      f.harness = f.createHarness({
        hasWorkspaceLiveRebindAuthority: () => true,
        liveRebindCommandCompletionTimeoutMs: 100,
        setCurrentLeaderIdentity(value) { identity = structuredClone(value); },
        workspaceRestoreRecipient: { getSessionId: () => "session", getCwd: () => "/repo",
          getLeaderIdentity: () => identity, followerRegistry: Bus.createTelegramBusFollowerRegistry() },
      });
      f.worker = f.createWorker();
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      const now = Math.floor(Date.now() / 1000);
      try {
        if (native) {
          f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 77, date: now,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
            forum_topic_created: { name: "/start", icon_color: 7322096, is_name_implicit: true } } }]);
          f.worker.signal(); await f.worker.waitForDrain();
        }
        f.journal.appendBatch([{ update_id: 123, message: { message_id: 12, date: now + 1, chat: { id: 7, type: "private" },
          from: { id: 7, is_bot: false }, text: "/start", entities: [{ type: "bot_command", offset: 0, length: 6 }] } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        assert.equal(f.choosers.length, 1);
        const tab = (f.choosers[0]!.target as { threadId: number }).threadId;
        assert.equal(tab === 77, native, "a native tab is adopted, otherwise the bot creates one");
        assert.deepEqual(f.apiCalls.filter(call => call.method === "forwardMessage").map(call => call.body),
          [{ chat_id: 7, message_thread_id: tab, from_chat_id: 7, message_id: 12, disable_notification: true }],
          "the tab gets one silent copy of the input before its chooser");
        assert.equal(f.choosers[0]!.replyTo, variant.forwardFails ? undefined : 900, "the chooser answers the copy in its tab");
        assert.equal(f.harness.events.includes("delete-message:7:12"), !variant.forwardFails,
          "a confirmed copy moves the original out of All at once; a failed forward leaves it");
        const id = f.choosers[0]!.markup.match(/reroutemenu:([a-z0-9]+)/)![1];
        f.journal.appendBatch([{ update_id: 300, callback_query: { id: "native-restore", from: { id: 7, is_bot: false }, data: `reroutenew:${id}:10`,
          message: { message_id: 501, message_thread_id: tab, chat: { id: 7, type: "private" } } } }]);
        f.worker.signal(); await f.worker.waitForDrain(); await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1, JSON.stringify(f.harness.events));
        assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, { chatId: 7, threadId: tab }, "the tab becomes the thread");
        assert.ok(f.harness.events.includes("delete-message:7:501"), "the one-shot chooser is deleted");
        assert.equal(f.harness.events.includes("delete-message:7:12"), !variant.forwardFails,
          "the All original goes only once the restored tab holds its forwarded copy");
      } finally { await f.stop(); }
    });
  });
}

// Threaded Mode routes every input from All the same way: a voice note or an album opens a routing tab like text does.
test("A voice note sent from All opens a routing tab instead of the threaded-mode notice", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    try {
      f.journal.appendBatch([{ update_id: 121, message: { message_id: 10, date: Math.floor(Date.now() / 1000),
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
        voice: { file_id: "fixture-voice", file_unique_id: "v", duration: 1 } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      assert.equal(f.harness.events.some(event => event.startsWith("reply:This bot is in threaded")), false, "No notice");
      assert.equal(f.choosers.length, 1);
      assert.deepEqual(f.choosers[0]!.target, { chatId: 7, threadId: 55 }, "The bot opened the routing tab");
      assert.deepEqual(f.apiCalls.filter(call => call.method === "forwardMessage").map(call => call.body.message_id), [10],
        "The voice note moves into its routing tab");
      assert.deepEqual(f.store.listTemporaryThreads()[0]?.inputs, [{ journalBindingKey: f.bindingKey, updateIds: [121] }]);
      await f.click(f.cancelOf(0), 501);
      await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.ok(f.inspectAbandonment(121), "Cancel retains the voice note privately");
      assert.equal(f.deletions().length, 1, "and removes its routing tab");
    } finally { await f.stop(); }
  });
});

for (const ack of [
  { name: "one positive copy", copies: [900], count: 1, complete: true },
  { name: "a complete album", copies: [900, 901], count: 2, complete: true },
  { name: "a skipped album member", copies: [900], count: 2, complete: false },
  { name: "duplicate album copy IDs", copies: [900, 900], count: 2, complete: false },
  { name: "an extra album copy", copies: [900, 901, 902], count: 2, complete: false },
  { name: "a zero copy ID", copies: [0], count: 1, complete: false },
  { name: "a negative copy ID", copies: [-900], count: 1, complete: false },
  { name: "an unsafe copy ID", copies: [Number.MAX_SAFE_INTEGER + 1], count: 1, complete: false },
  { name: "a string copy ID", copies: ["900"], count: 1, complete: false },
  { name: "a missing copy ID", copies: [undefined], count: 1, complete: false },
]) {
  test(`All source move requires exact positive copy ACK (${ack.name})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      const forwardOptions: Array<Parameters<NonNullable<RouteHarnessOptions["callApi"]>>[2]> = [];
      f.harness = f.createHarness({ async callApi(method, body, options) {
        f.apiCalls.push({ method, body: body as Record<string, unknown> });
        if (method === "createForumTopic") return { message_thread_id: 55 } as never;
        if (method === "forwardMessage" || method === "forwardMessages") {
          forwardOptions.push(options);
          return (method === "forwardMessage" ? { message_id: ack.copies[0] } :
            ack.copies.map(message_id => ({ message_id }))) as never;
        }
        return true as never;
      } });
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      try {
        const updates = Array.from({ length: ack.count }, (_, index) => ({ update_id: 121 + index,
          message: { message_id: 10 + index, date: Math.floor(Date.now() / 1000),
            chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false },
            ...(ack.count === 1 ? { text: "retain the original prompt" } : { media_group_id: "copy-ack",
              photo: [{ file_id: `p${index}`, file_unique_id: `p${index}`, width: 1, height: 1 }] }) } }));
        f.journal.appendBatch(updates); f.worker.signal(); await f.worker.waitForDrain();
        if (ack.count > 1) { await f.sleep(1250); await f.worker.waitForDrain(); }
        assert.equal(f.choosers.length, 1);
        assert.equal(f.choosers[0]!.replyTo, ack.complete ? 900 : undefined);
        for (const { update_id, message } of updates) {
          assert.equal(f.harness.events.includes(`delete-message:7:${message.message_id}`), ack.complete,
            "Only a complete set of distinct positive copy IDs permits removal of the All originals");
          assert.deepEqual(f.journal.read().entries.find(entry => entry.updateId === update_id)?.update.message, message,
            "Copy acknowledgements never rewrite the exact journal originals");
        }
        assert.equal(forwardOptions.length, 1, "One source move, including skipped or malformed acknowledgements");
        assert.equal(forwardOptions[0]?.maxAttempts, 1);
        assert.equal(forwardOptions[0]?.retrySafety, "non-idempotent");
        assert.equal(typeof forwardOptions[0]?.assertAuthority, "function");
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      } finally { await f.stop(); }
    });
  });
}

for (const boundary of ["issuance", "acknowledgement"] as const) {
  test(`All source move refuses stale generation at ${boundary}`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      let generation = 1, issued = 0;
      f.harness = f.createHarness({ getSessionGeneration: () => generation,
        async callApi(method, _body, options) {
          if (method === "createForumTopic") return { message_thread_id: 55 } as never;
          if (method === "forwardMessage") {
            if (boundary === "issuance") generation++;
            options?.assertAuthority?.();
            issued++;
            if (boundary === "acknowledgement") generation++;
            return { message_id: 900 } as never;
          }
          return true as never;
        } });
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      try {
        f.journal.appendBatch([{ update_id: 121, message: { message_id: 10, date: Math.floor(Date.now() / 1000),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "old source lifetime" } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        assert.equal(issued, boundary === "issuance" ? 0 : 1,
          "Ended authority cannot issue a new forward, but cannot unsend an already issued request");
        assert.equal(f.harness.events.includes("delete-message:7:10"), false);
        assert.equal(f.choosers.length, 0, "A stale response cannot publish a chooser for the ended source lifetime");
        assert.ok(f.journal.read().entries.some(entry => entry.updateId === 121));
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      } finally { await f.stop(); }
    });
  });
}

test("All source move stops remaining original deletions after generation loss", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("cancel", frame);
    let generation = 1;
    const deleted: number[] = [];
    f.harness = f.createHarness({ getSessionGeneration: () => generation,
      async deleteMessage(_chat, messageId) { deleted.push(messageId); generation++; } });
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    try {
      f.journal.appendBatch([121, 122].map((update_id, index) => ({ update_id, message: { message_id: 10 + index,
        date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false },
        media_group_id: "stopped-original-removal",
        photo: [{ file_id: `p${index}`, file_unique_id: `p${index}`, width: 1, height: 1 }] } })));
      f.worker.signal(); await f.worker.waitForDrain(); await f.sleep(1250); await f.worker.waitForDrain();
      assert.deepEqual(deleted, [10], "An already issued deletion is not undone; the next original is not delegated");
      assert.equal(f.choosers.length, 0);
      assert.deepEqual(f.journal.read().entries.map(entry => entry.updateId), [121, 122]);
      assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
    } finally { await f.stop(); }
  });
});

for (const outcome of ["http-500", "http-429", "network", "late-success"] as const) {
  test(`All source move keeps one native HTTP attempt (${outcome})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame);
      const originalFetch = globalThis.fetch;
      const requests: Record<string, unknown>[] = [];
      let generation = 1;
      globalThis.fetch = async (url, init) => {
        assert.ok(String(url).endsWith("/forwardMessage"), "No live or unrelated Bot API operation");
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (outcome === "network") throw Object.assign(new Error("fixture socket reset"), { code: "ECONNRESET" });
        if (outcome === "late-success") {
          generation++;
          return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), { status: 200 });
        }
        const status = outcome === "http-429" ? 429 : 500;
        return new Response(JSON.stringify({ ok: false, error_code: status, description: "fixture HTTP failure",
          ...(status === 429 ? { parameters: { retry_after: 0 } } : {}) }), { status });
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture",
        isThreadedMode: () => true, recordRuntimeEvent() {} });
      f.harness = f.createHarness({ getSessionGeneration: () => generation,
        async callApi(method, body, options) {
          if (method === "createForumTopic") return { message_thread_id: 55 } as never;
          assert.equal(method, "forwardMessage");
          return api.call(method, body, options);
        } });
      try {
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        f.journal.appendBatch([{ update_id: 121, message: { message_id: 10, date: Math.floor(Date.now() / 1000),
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "native source move" } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        assert.deepEqual(requests, [{ chat_id: 7, message_thread_id: 55, from_chat_id: 7,
          disable_notification: true, message_id: 10 }], "The guard stays local; failure never grants HTTP/family replay");
        assert.equal(f.harness.events.includes("delete-message:7:10"), false);
        assert.equal(f.choosers.length, outcome === "late-success" ? 0 : 1);
        assert.ok(f.journal.read().entries.some(entry => entry.updateId === 121));
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      } finally { globalThis.fetch = originalFetch; await f.stop(); }
    });
  });
}

test("An album sent from All opens one routing tab holding the whole album", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    try {
      const now = Math.floor(Date.now() / 1000);
      f.journal.appendBatch([121, 122].map((update_id, index) => ({ update_id, message: { message_id: 10 + index, date: now,
        chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false }, media_group_id: "from-all",
        photo: [{ file_id: `p${index}`, file_unique_id: `p${index}`, width: 1, height: 1 }] } })));
      f.worker.signal(); await f.worker.waitForDrain(); await f.sleep(1250); await f.worker.waitForDrain();
      assert.equal(f.harness.events.some(event => event.startsWith("reply:This bot is in threaded")), false, "No notice");
      assert.equal(f.choosers.length, 1, "One album, one routing tab");
      assert.equal(f.creations.length, 1);
      assert.deepEqual(f.apiCalls.filter(call => call.method === "forwardMessages").map(call => call.body.message_ids), [[10, 11]],
        "The album moves into its tab as one album");
      assert.deepEqual(f.store.listTemporaryThreads()[0]?.inputs, [{ journalBindingKey: f.bindingKey, updateIds: [121, 122] }],
        "The tab owns the album as one creating input");
      await f.click(f.cancelOf(0), 501);
      await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.ok(f.inspectAbandonment(121) && f.inspectAbandonment(122), "Cancel retains both photos");
      assert.equal(f.deletions().length, 1, "and removes the one routing tab");
    } finally { await f.stop(); }
  });
});

for (const text of ["/status", "native prompt Forward"]) {
  test(`Implicit native tab retains normal one-shot Forward settlement (${text})`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      try {
        f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
          chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        await f.typeInTab(123, text, 12);
        await f.click(f.routeOf(0));
        if (text === "/status") {
          assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1);
          assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false, "Command completion settles the observed native source");
        } else {
          assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 1);
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
          assert.deepEqual(f.deletions(), [], "Queue admission is not completion or tab deletion");
        }
        await f.click(f.routeOf(0));
        assert.equal(f.harness.events.filter(event => event === "status-menu").length, text === "/status" ? 1 : 0);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, text === "/status" ? 0 : 1);
      } finally { await f.stop(); }
    });
  });
}

test("Implicit native tab cancels only after its final input and the same quiet period", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    f.harness = f.createHarness({ temporaryThreadCleanupDelayMs: 200 });
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    try {
      f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      await f.typeInTab(123, "first native prompt", 12);
      await f.typeInTab(150, "second native prompt", 30);
      assert.equal(f.store.listTemporaryThreads()[0]?.inputs?.length, 2);
      await f.click(f.cancelOf(0), 501);
      assert.deepEqual(f.deletions(), [], "The first cancellation keeps the tab and sibling");
      assert.ok(f.journal.read().entries.some(entry => entry.updateId === 150));
      const finalCancellation = f.click(f.cancelOf(1), 502);
      await f.sleep(50);
      assert.deepEqual(f.deletions(), [], "Last Cancel does not bypass the quiet period");
      await f.typeInTab(160, "new input during the grace period", 40);
      await finalCancellation;
      assert.deepEqual(f.deletions(), [], "A new input cancels the old cleanup timer");
      await f.click(f.cancelOf(2), 503);
      assert.equal(f.deletions().length, 1);
      assert.deepEqual(f.store.listTemporaryThreads(), []);
    } finally { await f.stop(); }
  });
});

test("Implicit native tab opened by a voice note offers Cancel and removes itself after the quiet period", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    f.harness = f.createHarness({ temporaryThreadCleanupDelayMs: 50 });
    f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
    try {
      f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      await f.typeInTab(123, { voice: { file_id: "fixture-voice", file_unique_id: "voice", duration: 1, mime_type: "audio/ogg" } }, 12);
      assert.match(f.choosers[0]!.markup, /"text":"⛔️ Cancel routing"/);
      await f.click(f.cancelOf(0), 501);
      await f.sleep(120);
      assert.equal(f.deletions().length, 1);
      assert.deepEqual(f.store.listTemporaryThreads(), []);
      assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
    } finally { await f.stop(); }
  });
});

// Every input from the All tab ends in the same temporary-tab lifecycle: chooser, Cancel deletes it, then one tab deletion after the quiet period.
for (const input of ["text", "voice", "sticker", "album", "typed-command", "menu-command"] as const) {
  test(`All-tab ${input} cancel deletes its chooser, then removes its temporary tab after the quiet period`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      const quietMs = 300;
      const removedFromAll: Array<[number, number]> = [];
      const timeline: Array<{ event: "chooser" | "delete"; at: number }> = [];
      f.harness = f.createHarness({ temporaryThreadCleanupDelayMs: quietMs,
        async deleteMessage(chatId: number, messageId: number) {
          if (messageId === 501) timeline.push({ event: "chooser", at: Date.now() });
          removedFromAll.push([chatId, messageId]);
        } });
      const sources = input === "album" ? [123, 124] : [123];
      try {
        if (input === "menu-command") await f.start();
        else {
          f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
          f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55, chat: { id: 7, type: "private" },
            from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
          f.worker.signal(); await f.worker.waitForDrain();
          if (input === "album") {
            f.journal.appendBatch(sources.map((update_id, index) => ({ update_id, message: { message_id: 12 + index, message_thread_id: 55,
              date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false },
              media_group_id: "album", photo: [{ file_id: `p${index}`, file_unique_id: `p${index}`, width: 1, height: 1 }] } })));
            f.worker.signal(); await f.worker.waitForDrain(); await f.sleep(1250); await f.worker.waitForDrain();
          } else await f.typeInTab(123, input === "text" ? { text: "hello" } : input === "typed-command" ? { text: "/status" }
            : input === "voice" ? { voice: { file_id: "v", file_unique_id: "v", duration: 1 } }
            : { sticker: { file_id: "s", file_unique_id: "s", width: 1, height: 1 } }, 12);
        }
        assert.equal(f.choosers.length, 1, JSON.stringify(f.harness.events));
        assert.deepEqual(f.choosers[0]!.target, { chatId: 7, threadId: 55 }, "the chooser lives in the temporary tab");
        assert.match(f.choosers[0]!.markup, /"text":"⛔️ Cancel routing"/);
        const pushCall = f.apiCalls.push.bind(f.apiCalls);
        f.apiCalls.push = (...calls) => {
          if (calls.some(call => call.method === "deleteForumTopic")) timeline.push({ event: "delete", at: Date.now() });
          return pushCall(...calls);
        };
        await f.click(f.cancelOf(0), 501);
        await f.sleep(quietMs + 200);
        assert.deepEqual(timeline.map(entry => entry.event), ["chooser", "delete"], "the chooser goes first, then the tab is deleted exactly once");
        assert.ok(timeline[1]!.at - timeline[0]!.at >= quietMs - 20, "deletion waits for the quiet period after the chooser");
        assert.equal(f.edits.some(text => text.includes("Routing cancelled")), false, "no notice replaces the deleted chooser");
        assert.equal(f.deletions().length, 1);
        assert.equal(f.deletions()[0]!.body.message_thread_id, 55);
        assert.deepEqual(f.store.listTemporaryThreads(), []);
        for (const id of sources) {
          assert.equal(f.journal.read().entries.some(entry => entry.updateId === id), false);
          assert.ok(f.inspectAbandonment(id), `source ${id} is retained privately, never sent to Pi`);
        }
        assert.equal(f.harness.events.includes("status-menu"), false);
        // Only a menu-picked command arrives in All; it moved into the tab when the tab opened. Typed inputs live in the tab.
        assert.deepEqual(removedFromAll, input === "menu-command" ? [[7, 12], [7, 501]] : [[7, 501]],
          "the moved All original and the chooser are deleted, nothing else is");
      } finally { await f.stop(); }
    });
  });
}

test("By default Cancel deletes its temporary tab right after the chooser, with no grace delay", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("cancel", frame);
    const order: string[] = [];
    const at: Record<string, number> = {};
    f.harness = f.createHarness({ temporaryThreadCleanupDelayMs: undefined,
      async deleteMessage(_chatId: number, messageId: number) {
        if (messageId === 501) { order.push("chooser"); at.chooser = Date.now(); return; }
        order.push(`all:${messageId}`);
      } });
    try {
      await f.start();
      assert.deepEqual(order, ["all:12"], "the All original left as soon as the tab held its copy");
      order.length = 0;
      const pushCall = f.apiCalls.push.bind(f.apiCalls);
      f.apiCalls.push = (...calls) => { if (calls.some(call => call.method === "deleteForumTopic")) { order.push("delete"); at.delete = Date.now(); } return pushCall(...calls); };
      await f.click(f.cancelOf(0), 501);
      await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.deepEqual(order, ["chooser", "delete"], "the chooser goes first, and nothing is left in All to delete");
      // The old default was a 1 s timer between the chooser and the deletion; only scheduling latency may remain.
      assert.ok(at.delete! - at.chooser! < 900, `no grace timer separates the chooser from the deletion (${at.delete! - at.chooser!} ms)`);
      assert.deepEqual(f.store.listTemporaryThreads(), []);
    } finally { await f.stop(); }
  });
});

// A menu-picked command arrives threadless in All; it moves into its routing tab at once, whatever happens next.
for (const consumed of ["forward", "expiry"] as const) {
  test(`A menu-picked All command moves into its tab, then ${consumed === "expiry" ? "its choice expires" : "it is sent"}`,
    async () => {
    await fixture(async frame => {
      let now = Date.now();
      const f = consumed !== "expiry" ? createAllCommandFixture(consumed, frame)
        : createAllCommandFixture("cancel", frame, undefined, () => Math.max(now, Date.now()));
      const removedFromAll: Array<[number, number]> = [];
      f.harness = f.createHarness({ temporaryThreadCleanupDelayMs: 100,
        async deleteMessage(chatId: number, messageId: number) { removedFromAll.push([chatId, messageId]); } });
      try {
        await f.start();
        assert.deepEqual(removedFromAll, [[7, 12]], "a waiting command already moved into its tab");
        if (consumed === "forward") await f.click(f.routeOf(0), 501);
        else {
          now = f.journal.read().entries.find(entry => entry.updateId === 123)!.routingInput!.expiresAtMs;
          f.worker.signal(); await f.worker.waitForDrain();
          await f.harness.routeRuntime.waitForRestoreSettlement();
        }
        assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false, JSON.stringify(f.harness.events));
        // The original left All when the tab opened; Forward deletes only its chooser. Each goes once.
        assert.deepEqual(removedFromAll, consumed === "expiry" ? [[7, 12]] : [[7, 12], [7, 501]], JSON.stringify(f.harness.events));
      } finally { await f.stop(); }
    });
  });
}

test("Menu-created and natively opened temporary tabs are both named for routing", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    try {
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      f.journal.appendBatch([{ update_id: 110, message: { message_id: 8, message_thread_id: 54, chat: { id: 7, type: "private" },
        from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      f.journal.appendBatch([{ update_id: 111, message: { message_id: 9, message_thread_id: 54, date: Math.floor(Date.now() / 1000),
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "a prompt typed in All" } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      assert.deepEqual(f.apiCalls.filter(call => call.method === "editForumTopic"),
        [{ method: "editForumTopic", body: { chat_id: 7, message_thread_id: 54, name: "🚦 Routing" } }], "an adopted native tab is renamed once");
      f.journal.appendBatch([{ update_id: 112, message: { message_id: 10, message_thread_id: 54, date: Math.floor(Date.now() / 1000),
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "a second prompt in the same tab" } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      assert.equal(f.apiCalls.filter(call => call.method === "editForumTopic").length, 1, "later inputs never rename it again");
      await f.start();
      assert.deepEqual(f.creations, [{ chat_id: 7, name: "🚦 Routing" }], "a menu command's tab is created with the same name");
    } finally { await f.stop(); }
  });
});

for (const proof of [
  { name: "warm routing copies", native: false, restart: false, failedMove: false, allowed: true },
  { name: "warm retained All originals", native: false, restart: false, failedMove: true, allowed: true },
  { name: "cold All after a successful move", native: false, restart: true, failedMove: false, allowed: false },
  { name: "cold All after an unconfirmed move", native: false, restart: true, failedMove: true, allowed: false },
  { name: "cold All with a warm target projection", native: false, restart: true, failedMove: false, allowed: false, fault: "warm-target" },
  { name: "warm native originals", native: true, restart: false, failedMove: false, allowed: true },
  { name: "cold native originals", native: true, restart: true, failedMove: false, allowed: true },
  { name: "unavailable source reader", native: false, restart: false, failedMove: false, allowed: false, fault: "missing" },
  { name: "changed source message ID", native: false, restart: false, failedMove: false, allowed: false, fault: "id" },
  { name: "synthetic zero native message ID", native: true, restart: false, failedMove: false, allowed: false, fault: "zero" },
  { name: "foreign source chat", native: false, restart: false, failedMove: false, allowed: false, fault: "chat" },
  { name: "foreign source binding", native: false, restart: false, failedMove: false, allowed: false, fault: "binding" },
  { name: "foreign source sender", native: false, restart: false, failedMove: false, allowed: false, fault: "sender" },
  { name: "compound source namespace", native: false, restart: false, failedMove: false, allowed: false, fault: "compound" },
] as const) {
  test(`Temporary Reroute requires proven forward sources (${proof.name})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("cancel", frame, undefined, () => Date.now());
      const revived: Array<{ id: number; markup: string }> = [];
      const createHarness = () => f.createHarness({ async editInteractiveMessage(_chat, id, _text, _mode, markup) {
        revived.push({ id, markup: JSON.stringify(markup) });
      } });
      f.harness = createHarness(); f.forwardFails = proof.failedMove;
      try {
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        if (proof.native) {
          f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
            forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
          f.worker.signal(); await f.worker.waitForDrain();
          await f.typeInTab(123, "/status", 12);
        } else {
          f.journal.appendBatch([{ update_id: 123, message: { message_id: 12, date: Math.floor(Date.now() / 1000),
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/status" } }]);
          f.worker.signal(); await f.worker.waitForDrain();
        }
        assert.equal(f.choosers.length, 1);
        assert.equal(f.harness.events.includes("delete-message:7:12"), !proof.native && !proof.failedMove);
        if (proof.restart) {
          await f.worker.stop();
          f.harness = createHarness(); f.worker = f.createWorker(true);
          if ("fault" in proof && proof.fault === "warm-target") {
            const handle = f.harness.routeRuntime.handleUpdate;
            f.harness.routeRuntime.handleUpdate = (update, ctx, execution) => handle(update.message ? {
              ...update, message: Updates.carryTelegramUpdateExecutionFence(update.message,
                { ...update.message, message_id: 0, message_thread_id: 55 }),
            } : update, ctx, execution);
          }
          f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
          assert.ok(revived.some(view => view.id === 501 && view.markup.includes("reroutemenu:")),
            "Cold provenance refusal is not permission to discard the waiting chooser");
        }
        if ("fault" in proof && proof.fault !== "warm-target") {
          const inspect = f.worker.inspectDeferredSourceSnapshot!;
          f.worker.inspectDeferredSourceSnapshot = input => {
            const snapshot = inspect(input);
            if (!snapshot || proof.fault === "missing") return undefined;
            if (proof.fault === "binding")
              return { ...snapshot, source: { ...snapshot.source, journalBindingKey: "foreign" } };
            if (proof.fault === "compound")
              return { ...snapshot, update: { ...snapshot.update, edited_message: snapshot.update.message } };
            const message = snapshot.update.message as Record<string, unknown>;
            return { ...snapshot, update: { ...snapshot.update, message: { ...message,
              ...(proof.fault === "id" || proof.fault === "zero" ? { message_id: proof.fault === "zero" ? 0 : 999 } : proof.fault === "chat" ?
                { chat: { id: 8, type: "private" } } : { from: { id: 8, is_bot: false } }) } } };
          };
        }
        const apiBefore = f.apiCalls.length;
        await f.click(f.routeOf(0));
        assert.equal(f.harness.events.filter(event => event === "status-menu").length, proof.allowed ? 1 : 0);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        if (!proof.allowed) {
          assert.equal(f.apiCalls.length, apiBefore, "Unknown copy provenance issues neither forward nor delete");
          assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.routingInput?.phase, "waiting",
            "Refusal precedes selection, so the exact unclaimed source remains cancellable");
          assert.equal(f.store.listTemporaryThreads()[0]?.forwardedInputs?.length ?? 0, 0);
          assert.ok(f.harness.events.includes("answer:Source copy unavailable; not routing"), JSON.stringify(f.harness.events));
          await f.click(f.cancelOf(0));
          assert.ok(f.inspectAbandonment(123), "Fail-closed Reroute keeps the existing exact Cancel capability");
        }
      } finally { await f.stop(); }
    });
  });
}

test("Temporary Reroute refuses an album with one unavailable original source", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("cancel", frame, undefined, () => Date.now());
    try {
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
        forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
      f.journal.appendBatch([121, 122].map((update_id, index) => ({ update_id, message: { message_id: 10 + index,
        message_thread_id: 55, date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" as const },
        from: { id: 7, is_bot: false }, media_group_id: "missing-original",
        photo: [{ file_id: `p${index}`, file_unique_id: `p${index}`, width: 1, height: 1 }] } })));
      f.worker.signal(); await f.worker.waitForDrain(); await f.sleep(1250); await f.worker.waitForDrain();
      assert.equal(f.choosers.length, 1);
      const inspect = f.worker.inspectDeferredSourceSnapshot!;
      f.worker.inspectDeferredSourceSnapshot = input => input.updateId === 122 ? undefined : inspect(input);
      const apiBefore = f.apiCalls.length;
      await f.click(f.routeOf(0));
      assert.equal(f.apiCalls.length, apiBefore);
      assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      assert.equal(f.store.listTemporaryThreads()[0]?.forwardedInputs?.length ?? 0, 0);
      assert.deepEqual(f.journal.read().entries.filter(entry => entry.updateId < 200)
        .map(entry => [entry.updateId, entry.routingInput?.phase]), [[121, "waiting"], [122, "waiting"]]);
      await f.click(f.cancelOf(0));
      assert.ok(f.inspectAbandonment(121) && f.inspectAbandonment(122));
    } finally { await f.stop(); }
  });
});

function visibilityUpdates(kind: "text" | "voice" | "file" | "album"): Array<TestUpdate & Journal.TelegramJournaledUpdate> {
  return Array.from({ length: kind === "album" ? 2 : 1 }, (_, index) => ({ update_id: 123 + index,
    message: { message_id: 12 + index, date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" as const },
      from: { id: 7, is_bot: false }, ...(kind === "text" ? { text: "a visible rerouted prompt" } :
        kind === "voice" ? { voice: { file_id: "visibility-voice", file_unique_id: "voice", duration: 1 } } :
        kind === "file" ? { document: { file_id: "visibility-file", file_unique_id: "file", file_name: "input.txt", mime_type: "text/plain" } } :
        { media_group_id: "visibility-album", photo: [{ file_id: `visibility-photo-${index}`, file_unique_id: `photo-${index}`, width: 1, height: 1 }] }) } }));
}

for (const role of ["local", "follower"] as const) for (const kind of ["text", "voice", "file", "album"] as const) {
  test(`Temporary Reroute publishes native ${kind} before ${role} admission`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture(role === "local" ? "visibility-local" : "visibility-follower-ipc-worker", frame);
      const source = visibilityUpdates(kind);
      const downloads: string[] = [];
      if (role === "local") f.harness = f.createHarness({ async downloadFile(fileId, fileName) {
        downloads.push(fileId);
        const path = `${frame.path}.${fileName}${kind === "album" ? ".png" : ""}`;
        await writeFile(path, kind === "album" ? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64") : "fixture content");
        return path;
      } });
      try {
        await f.start(source);
        if (kind === "album") { await f.sleep(1250); await f.worker.waitForDrain(); }
        assert.equal(f.choosers.length, 1);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        await f.click(f.routeOf(0));
        const publication = f.apiCalls.filter(call => ["forwardMessage", "forwardMessages"].includes(call.method) && call.body.message_thread_id === 10);
        assert.deepEqual(publication, [{ method: kind === "album" ? "forwardMessages" : "forwardMessage", body: {
          chat_id: 7, message_thread_id: 10, from_chat_id: 7, disable_notification: true,
          ...(kind === "album" ? { message_ids: [900, 901] } : { message_id: 900 }) } }]);
        const queue = role === "local" ? f.harness.telegramQueueStore : f.followerHarness!.telegramQueueStore;
        await f.settleUntil(() => queue.getQueuedItems().length === 1);
        const turn = queue.getQueuedItems()[0];
        assert.ok(turn, f.diagnose());
        assert.equal(turn.kind, "prompt");
        assert.ok(turn.kind === "prompt");
        assert.deepEqual(turn.target, { chatId: 7, threadId: 10 });
        assert.equal(turn.replyToMessageId, 1000, "The answer quotes the confirmed destination copy, never the former tab");
        assert.deepEqual(turn.sourceMessageIds, kind === "album" ? [1000, 1001] : [1000]);
        assert.deepEqual(turn.admissionReceipts?.flatMap(receipt => receipt.sourceUpdateIds), source.map(update => update.update_id));
        if (role === "local") assert.deepEqual(f.deletions(), [], "Local queued custody still owns the donor originals");
        else if (f.deletions().length) {
          assert.equal(f.journal.read().entries.some(entry => source.some(update => update.update_id === entry.updateId)), false,
            "Follower cleanup follows exact whole-group donor removal ACK, never merely visible copies");
          const publicationIndex = f.apiCalls.indexOf(publication[0]!);
          assert.ok(f.apiCalls.indexOf(f.deletions()[0]!) > publicationIndex);
        }
        for (const update of source) {
          const retained = role === "local" ? f.journal.read().entries.find(entry => entry.updateId === update.update_id) :
            f.recipientJournal.read().entries.find(entry => entry.updateId === update.update_id);
          assert.equal(retained?.state, "queued");
          if (role === "local") assert.deepEqual(retained?.update, update, "Bot copies never rewrite donor journal originals");
          else {
            const message = retained?.update.message as TestMessage;
            assert.equal(message.message_id, 1000 + source.indexOf(update));
            assert.equal(message.message_thread_id, 10);
            assert.equal(message.voice?.file_id, update.message?.voice?.file_id);
            assert.equal(message.document?.file_id, update.message?.document?.file_id);
            assert.deepEqual(message.photo, update.message?.photo);
          }
        }
        if (role === "local" && kind !== "text") assert.equal(downloads.length, source.length);
        const ownerHarness = role === "local" ? f.harness : f.followerHarness!;
        const ownerWorker = role === "local" ? f.worker : f.followerWorker!;
        const ownerJournal = role === "local" ? f.journal : f.recipientJournal;
        const retainedBeforeLaneChange = ownerJournal.read();
        const receipts = turn.admissionReceipts, content = turn.content, attachments = turn.queuedAttachments;
        assert.equal(ownerHarness.routingDeps.queueMutationRuntime.applyReactionByMessageId(1000,
          { kind: "reaction-transition", promptLane: "steer", priorityEmoji: "🔥" }, { cwd: "/repo" },
          { chatId: 7, threadId: 10 }), true);
        const steer = queue.getQueuedItems()[0]!;
        assert.ok(steer.kind === "prompt");
        assert.equal(steer.queueLane, "steer");
        assert.equal(steer.queueOrder, turn.queueOrder);
        assert.equal(steer.admissionReceipts, receipts, "Lane selection retains the exact grouped receipt objects");
        assert.equal(steer.content, content); assert.equal(steer.queuedAttachments, attachments);
        const packet = Queue.planTelegramSteerPacket(queue.getQueuedItems(), { blocked: false,
          isItemReady: item => item.admissionReceipts!.every(receipt => ownerWorker.isQueueReceiptCommitted(receipt)),
          canAppend: (_prefix, item) => Queue.isTelegramSteerItemWithinIdleCapacity(item) });
        assert.equal(packet.kind, "packet");
        if (packet.kind === "packet") {
          assert.equal(packet.items.length, 1, "A media group is one indivisible Queue item");
          assert.equal(packet.items[0], steer);
          assert.deepEqual(packet.items[0]!.target, { chatId: 7, threadId: 10 }, "No All output or former-tab anchor is manufactured");
          assert.equal(packet.items[0]!.replyToMessageId, 1000);
        }
        assert.deepEqual(ownerJournal.read(), retainedBeforeLaneChange, "Planning is not custody settlement or model-use proof");
        await f.click(f.routeOf(0));
        assert.equal(queue.getQueuedItems().length, 1);
        assert.equal(f.apiCalls.filter(call => ["forwardMessage", "forwardMessages"].includes(call.method) && call.body.message_thread_id === 10).length, 1);
        if (role === "local") await f.handOffQueuedInput(123);
      } finally { await f.stop(); }
    }, role === "follower" ? "follower" : "leader");
  });
}

for (const archive of ["committed", "earlier-other-tab", "addressed-other-tab", "later-other-tab", "same-tab", "unknown-address", "active-counterpart", "foreign-binding", "selected", "another-own-group", "missing-forward-issuance", "late-admission-before-http", "late-admission-veto", "native-http-clear"] as const) {
  test(`Voice Forward cleanup after journal reset (${archive})`, async () => {
    await fixture(async frame => {
      const agentDir = join(await realpath(dirname(frame.path)), "reset-agent");
      const directory = Paths.resolveTelegramTempDir(agentDir);
      const pollingPath = Paths.resolveTelegramSessionPollingJournalPath("leader", agentDir);
      const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:all" });
      const key = (path: string) => Journal.createTelegramUpdateJournalBindingKey({ path, botIdentity });
      const archiveTime = archive === "later-other-tab" ? 1500 : 500;
      const archivePath = archive === "foreign-binding"
        ? Paths.resolveTelegramSessionPollingJournalPath("former-leader", agentDir) : pollingPath;
      const archiveBindingKey = key(archivePath);
      const archiveJournal = Journal.createTelegramUpdateJournalStore({ path: archivePath, botIdentity, getNowMs: () => archiveTime });
      const journal = archivePath === pollingPath ? archiveJournal : Journal.createTelegramUpdateJournalStore({ path: pollingPath, botIdentity });
      await mkdir(dirname(archivePath), { recursive: true });
      const tab = archive === "same-tab" ? 55 : 30;
      archiveJournal.appendBatch([{ update_id: 1, message: { message_id: 1, text: "fixture old input",
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
        ...(archive === "addressed-other-tab" ? { message_thread_id: tab, is_topic_message: true,
          reply_to_message: { message_id: 30, message_thread_id: tab, chat: { id: 7, type: "private" } } } : {}) } }], 1);
      const authority = { journalBindingKey: archiveBindingKey, operatorUserId: 7, isCurrent: () => true };
      let entry = archive === "unknown-address" ? archiveJournal.read().entries[0]! : archiveJournal.routingInputs!.arm({
        ...authority, entries: archiveJournal.read().entries,
        publishedAtMs: archiveTime, chooser: { chatId: 7, threadId: tab, messageId: 2 },
      })[0]!;
      if (archive === "selected") {
        const selected = archiveJournal.routingInputs!.select({ ...authority, entries: [entry] });
        assert.equal(selected.issued, true);
        entry = selected.entries[0]!;
        assert.equal(entry.routingInput?.phase, "selected");
      }
      const old = archiveJournal.abandonPending({ entry, journalBindingKey: archiveBindingKey,
        operatorAuthorityId: "telegram-owner:7", isCurrent: () => true });
      const copy = await readFile(old.retainedPath);
      const segments = `${archivePath}.segments`;
      const discard = fs.readdirSync(segments).sort().at(-1)!;
      archiveJournal.appendBatch([{ update_id: 2 }], 2);
      const final = fs.readdirSync(segments).sort().at(-1)!;
      await writeFile(join(segments, archive === "committed" ? final : discard), "{");
      const reset = archiveJournal.read();
      assert.deepEqual(reset.entries, [], "Use actual recovery before starting the routing worker");
      assert.deepEqual(reset.operatorDispositions, archive === "committed" ? [old.disposition] : undefined);
      if (archive === "foreign-binding" || archive === "selected" || archive === "another-own-group") {
        const { retainedInputs } = Journal.inspectTelegramUpdateJournalRetention({ directory, path: archivePath,
          profile: "default", botIdentity, limits: { maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } });
        assert.equal(retainedInputs.length, 1);
        assert.equal(retainedInputs[0]?.journalBindingKey, archiveBindingKey);
        assert.equal(retainedInputs[0]?.state, "uncommitted");
        assert.deepEqual(retainedInputs[0]?.waitingTextAddress, archive === "selected" ? undefined : { chatId: 7, threadId: 30, authorizedAtMs: archiveTime });
      }
      if (archive === "active-counterpart") {
        const shared = Paths.resolveTelegramSessionJournalPath("other", "manual:shared", agentDir);
        Journal.createTelegramUpdateJournalStore({ path: shared, botIdentity }).appendBatch([
          { update_id: 1, message: { message_thread_id: 30, chat: { id: 7, type: "private" } } },
        ]);
      }

      const f = createAllCommandFixture("visibility-local", frame, pollingPath);
      const references = Journal.createTelegramUpdateJournalReferenceRegistry();
      const serialize = Journal.createTelegramJournalSourceSerialization(() => join(dirname(frame.path), "journals.transaction"));
      let censusInvoked = false, enteredDelete = false, httpRequests = 0;
      const lateAdmission = archive === "late-admission-before-http" || archive === "late-admission-veto";
      const nativeHttp = lateAdmission || archive === "native-http-clear";
      const originalApi = f.harness.routingDeps.callApi!;
      const originalFetch = globalThis.fetch;
      const networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      const appendLate = (threadId: number) => serialize(() => journal.appendBatch([{ update_id: 900,
        message: { message_id: 901, message_thread_id: threadId, chat: { id: 7, type: "private" },
          from: { id: 7, is_bot: false }, text: "fresh source" } }]));
      const clear = (requiredJournalBindingKeys: readonly string[], cleanup: NonNullable<Parameters<typeof Journal.isTelegramThreadCleanupJournalNamespaceClear>[0]["cleanup"]>) =>
        Journal.isTelegramThreadCleanupJournalNamespaceClear({ directory, profile: "default", botIdentity, pollingPath, requiredJournalBindingKeys, cleanup,
          limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 },
          withSourceReference(path, read) {
            return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key(path) }, read);
          },
        });
      if (nativeHttp) {
        process.env.PI_TELEGRAM_NETWORK_FAMILY = "auto";
        globalThis.fetch = async input => {
          assert.ok(String(input).endsWith("/deleteForumTopic"));
          httpRequests++;
          // The transport has been issued but not acknowledged; another source writer must be able to enter.
          await Promise.resolve();
          if (archive === "native-http-clear") appendLate(77);
          return Response.json({ ok: true, result: true });
        };
      }
      f.harness = f.createHarness({
        async downloadFile() { return frame.path; },
        async callApi<T>(method: string, body: Record<string, unknown>, options?: Parameters<typeof originalApi>[2]) {
          if (!nativeHttp || method !== "deleteForumTopic") return originalApi<T>(method, body, options);
          assert.equal(enteredDelete, false);
          enteredDelete = true;
          await Promise.resolve();
          if (lateAdmission) appendLate(55);
          return TelegramApi.callTelegram<T>("123:synthetic", method, body, options);
        },
        inspectTemporaryThreadSources(target, requiredJournalBindingKeys, ownInputs, forwardedTab) {
          assert.ok(target.threadId !== undefined && ownInputs);
          if (archive === "foreign-binding" || archive === "selected" || archive === "another-own-group") {
            assert.equal(forwardedTab?.journalBindingKey, key(pollingPath), "The settled Forward qualifies for the scoped check");
            assert.equal(ownInputs.some(group => group.updateIds.includes(1)), archive === "another-own-group");
          }
          censusInvoked = true;
          return serialize(() => clear(requiredJournalBindingKeys, { target: { chatId: target.chatId, threadId: target.threadId! }, ownInputs, forwardedTab }) ? [] : undefined);
        },
        withTemporaryThreadSourceClearance(scope, issue) {
          return serialize(() => {
            if (clear(scope.required, scope)) return issue();
            if (archive === "late-admission-veto") return "blocked";
            throw new TelegramApi.TelegramApiAuthorityError(false);
          });
        },
      });
      try {
        if (archive === "missing-forward-issuance") {
          // The Workspace codec can retain a completed group without an issuance marker.
          const auth = { ...frame.auth, executor: { ...frame.auth.executor, instanceId: "old" } };
          const group = { journalBindingKey: f.bindingKey, updateIds: [123] };
          const reserved = f.store.reserveTemporaryThread({ journalBindingKey: f.bindingKey, updateId: 123 }, "d".repeat(32), auth)!.entry;
          const claimed = f.store.acknowledgeTemporaryThread(reserved, { chatId: 7, threadId: 55 }, auth)!;
          const completed = f.store.recordTemporaryThreadInputCompletion(claimed, group, auth)!;
          assert.deepEqual(completed.completedInputs, [group]);
          assert.equal(completed.forwardedInputs, undefined);
          f.harness.routeRuntime.onDeliverySettled({ cwd: "/repo" });
          await f.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(censusInvoked, true, "The unissued frame reaches exact-target protection inspection");
          assert.deepEqual(f.deletions(), [], "Completion without exact issuance cannot clear an unconfirmed archive");
          assert.deepEqual(f.store.listTemporaryThreads(), [completed]);
          return;
        }
        await f.start(visibilityUpdates("voice"));
        const route = f.routeOf(0);
        await f.click(route);
        const target = f.store.listTemporaryThreads()[0]!.target;
        assert.equal(target?.threadId, 55);
        assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
        assert.deepEqual(f.deletions(), [], "A visible Forward and queued input are not cleanup authority");
        if (archive === "another-own-group") {
          // Model a second, previously completed group on this same tab whose archive has since lost its discard proof.
          const current = f.store.listTemporaryThreads()[0]!;
          const group = { journalBindingKey: archiveBindingKey, updateIds: [1] };
          const frameAuthority = { executor: current.executor, operatorUserId: current.operatorUserId, isCurrent: () => true };
          const grouped = f.store.recordTemporaryThreadInput(current, group, frameAuthority);
          assert.ok(grouped);
          const issued = f.store.recordTemporaryThreadForwardIssued(grouped, group, frameAuthority);
          assert.ok(issued);
          assert.ok(f.store.recordTemporaryThreadInputCompletion(issued, group, frameAuthority));
        }
        await f.handOffQueuedInput(123);
        await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(censusInvoked, true, "The created frame reaches strict source protection inspection");
        if (nativeHttp) {
          assert.equal(enteredDelete, true, "The native client runs after Routing's last pre-transport check");
          assert.equal(journal.read().entries.some(entry => entry.updateId === 900), true);
        }
        const clears = archive === "committed" || archive === "earlier-other-tab" || archive === "addressed-other-tab" || archive === "native-http-clear";
        const deletionCount = () => nativeHttp ? httpRequests : f.deletions().length;
        assert.equal(deletionCount(), clears ? 1 : 0, f.diagnose());
        if (clears && !nativeHttp) assert.equal(f.deletions()[0]!.body.message_thread_id, target.threadId);
        assert.equal(f.store.listTemporaryThreads().length, clears ? 0 : 1);
        if (archive === "late-admission-before-http") assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, true, "A generic pre-issue error cannot withdraw a grant");
        if (archive === "late-admission-veto") {
          assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, undefined, "The exact native census veto withdraws the unsent grant");
          f.harness.routeRuntime.onDeliverySettled({ cwd: "/repo" });
          await f.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(deletionCount(), 0, "The new same-tab input still prevents deletion on a fresh check");
        }
        await f.click(route);
        assert.equal(deletionCount(), clears ? 1 : 0, "The old chooser cannot issue a second delete");
        assert.deepEqual(await readFile(old.retainedPath), copy, "Cleanup does not erase the archive");
        if (archive !== "committed") assert.equal(createTestSourceAbandonmentInspector(Journal, { path: archivePath, botToken: "fixture:all" })(1), undefined, "A different tab's cleanup does not certify cancellation");
      } finally {
        try { await f.stop(); }
        finally {
          if (nativeHttp) {
            globalThis.fetch = originalFetch;
            if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
            else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
          }
        }
      }
    });
  });
}

for (const outcome of ["drained", "drain-wakeup", "replacement-drain", "album", "authority-lost", "live-target-added", "new-input", "uncertain-delete", "unverifiable"] as const) {
  test(`Temporary follower cleanup reobserves recipient protection after source ACK (${outcome})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("visibility-follower-ipc-worker", frame);
      let censusReads = 0, unverifiable = false, generation = 1;
      const base = f.harness.routingDeps;
      const createHarness = () => f.createHarness({ getSessionGeneration: () => generation, inspectTemporaryThreadSources(...args) {
        censusReads++;
        if (unverifiable) return undefined;
        const recipient = f.recipientJournal.read().entries;
        return recipient.length ? recipient.map(entry => entry.updateId) : base.inspectTemporaryThreadSources!(...args);
      }, async callApi(method, body, options) {
        const result = await base.callApi!(method, body, options);
        return (method === "deleteForumTopic" && outcome === "uncertain-delete" ? false : result) as never;
      } });
      f.harness = createHarness();
      try {
        await f.start(visibilityUpdates(outcome === "album" ? "album" : "voice"));
        if (outcome === "album") { await f.sleep(1250); await f.worker.waitForDrain(); }
        await f.click(f.routeOf(0));
        await f.settleUntil(() => censusReads > 0 && f.store.listTemporaryThreads()[0]?.completedInputs?.length === 1);
        assert.deepEqual(f.journal.read().entries, [], "Whole donor source ACK precedes recipient receipt disposal");
        await f.settleUntil(() => f.recipientJournal.read().entries.every(entry => entry.state === "queued") &&
          f.followerHarness!.telegramQueueStore.getQueuedItems().length === 1);
        assert.deepEqual(f.deletions(), [], "The first protected check issues no destructive grant");
        assert.notEqual(f.store.listTemporaryThreads()[0]?.cleanupIssued, true);
        if (outcome === "authority-lost") f.temporaryAuthority = false;
        if (outcome === "live-target-added") f.liveTargets.push({ chatId: 7, threadId: 55 });
        if (outcome === "new-input") await f.typeInTab(150, "/status");
        if (outcome === "unverifiable") unverifiable = true;
        await f.handOffFollowerQueuedInput();
        assert.deepEqual(f.recipientJournal.read().entries, []);
        const clean = ["drained", "drain-wakeup", "replacement-drain", "album"].includes(outcome);
        const deletes = clean || outcome === "uncertain-delete";
        if (outcome === "drain-wakeup" || outcome === "replacement-drain") {
          if (outcome === "replacement-drain") { generation++; f.harness = createHarness(); }
          f.harness.routeRuntime.onDeliverySettled({ cwd: "/repo" });
          await f.harness.routeRuntime.waitForRestoreSettlement();
          assert.equal(f.deletions().length, 1, "The existing drain wake repairs retained metadata without source-body replay");
        }
        if (deletes) await f.settleUntil(() => f.deletions().length === 1);
        else await f.sleep(1250);
        await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(f.deletions().length, deletes ? 1 : 0, f.diagnose());
        assert.equal(f.store.listTemporaryThreads().length, clean ? 0 : 1);
        if (outcome === "uncertain-delete") {
          assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, true);
          await f.sleep(1250);
          assert.equal(f.deletions().length, 1, "An issued/unknown deletion never becomes a retry grant");
        }
        assert.equal(f.apiCalls.filter(call => ["forwardMessage", "forwardMessages"].includes(call.method) && call.body.message_thread_id === 10).length, 1);
        assert.equal(f.admittedIds.length, outcome === "album" ? 2 : 1);
        if (outcome === "new-input") assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending");
      } finally { await f.stop(); }
    }, "follower");
  });
}

test("Temporary Reroute waits for destination publication before local queue admission", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("visibility-local", frame);
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    f.harness = f.createHarness({ async callApi(method, body, options) {
      f.apiCalls.push({ method, body: body as Record<string, unknown> });
      if (method === "createForumTopic") return { message_thread_id: 55 } as never;
      if (method === "forwardMessage") {
        if (body.message_thread_id === 55) return { message_id: 900 } as never;
        assert.deepEqual(f.store.listTemporaryThreads()[0]?.forwardedInputs,
          [{ journalBindingKey: f.bindingKey, updateIds: [123] }], "Durable one-shot authority precedes physical publication");
        assert.equal(options?.maxAttempts, 1); assert.equal(options?.retrySafety, "non-idempotent");
        entered.resolve(); await finish.promise; options?.assertAuthority?.();
        return { message_id: 1000 } as never;
      }
      return true as never;
    } });
    try {
      f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
      f.journal.appendBatch(visibilityUpdates("text")); f.worker.signal(); await f.worker.waitForDrain();
      const routing = f.click(f.routeOf(0)); await entered.promise;
      assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
      assert.deepEqual(f.deletions(), []);
      finish.resolve(); await routing;
      assert.equal(f.harness.telegramQueueStore.getQueuedItems()[0]?.replyToMessageId, 1000);
    } finally { finish.resolve(); await f.stop(); }
  });
});

for (const fault of ["missing-id", "zero-id", "partial-album", "duplicate-album", "error", "generation-before-issue",
  "generation-after-issue", "binding-change", "recipient-change"] as const) {
  test(`Temporary Reroute never admits or replays an uncertain destination publication (${fault})`, async () => {
    await fixture(async frame => {
      const remote = fault === "recipient-change";
      const f = createAllCommandFixture(remote ? "visibility-follower-ipc-worker" : "visibility-local", frame);
      let generation = 1, issued = 0;
      const album = fault === "partial-album" || fault === "duplicate-album";
      f.harness = f.createHarness({ getSessionGeneration: () => generation,
        async callApi(method, body, options) {
          f.apiCalls.push({ method, body: body as Record<string, unknown> });
          if (method === "createForumTopic") return { message_thread_id: 55 } as never;
          if (method === "forwardMessage" || method === "forwardMessages") {
            if (body.message_thread_id === 55) return (method === "forwardMessage" ? { message_id: 900 } :
              (body.message_ids as number[]).map((_, index) => ({ message_id: 900 + index }))) as never;
            if (fault === "generation-before-issue") generation++;
            options?.assertAuthority?.(); issued++;
            if (fault === "generation-after-issue") generation++;
            if (fault === "binding-change") f.threads.upsertWorkspaceBinding({ ...f.threads.listWorkspaceBindings()[0]!,
              target: { chatId: 7, threadId: 11 } });
            if (fault === "recipient-change") f.followerRegistry.register({ ...f.followerRegistry.get("old")!, registrationGeneration: "next" });
            if (fault === "error") throw new Error("fixture destination outcome unknown");
            return (fault === "missing-id" ? {} : fault === "zero-id" ? { message_id: 0 } :
              fault === "partial-album" ? [{ message_id: 1000 }] : fault === "duplicate-album" ?
                [{ message_id: 1000 }, { message_id: 1000 }] : { message_id: 1000 }) as never;
          }
          return true as never;
        } });
      try {
        const source = visibilityUpdates(album ? "album" : "text");
        await f.start(source);
        if (album) { await f.sleep(1250); await f.worker.waitForDrain(); }
        await f.click(f.routeOf(0));
        assert.equal(issued, fault === "generation-before-issue" ? 0 : 1);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.equal(f.followerHarness?.telegramQueueStore.getQueuedItems().length ?? 0, 0);
        assert.deepEqual(f.admittedIds, []);
        assert.deepEqual(f.deletions(), []);
        assert.deepEqual(f.store.listTemporaryThreads()[0]?.forwardedInputs,
          [{ journalBindingKey: f.bindingKey, updateIds: source.map(update => update.update_id) }]);
        for (const update of source) assert.deepEqual(f.journal.read().entries.find(entry => entry.updateId === update.update_id)?.update, update);
        await f.click(f.routeOf(0));
        assert.equal(issued, fault === "generation-before-issue" ? 0 : 1, "A lost/partial response never permits another publication");
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.deepEqual(f.admittedIds, []);
        if (fault === "error") {
          await f.worker.stop(); f.harness = f.createHarness(); f.worker = f.createWorker(true);
          f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
          const count = f.apiCalls.length;
          await f.click(f.routeOf(0));
          assert.equal(f.apiCalls.length, count, "Cold selected sources cannot recreate the publication grant");
          assert.ok(f.journal.read().entries.some(entry => entry.updateId === 123));
        }
      } finally { await f.stop(); }
    }, fault === "recipient-change" ? "follower" : "leader");
  });
}

test("Temporary Reroute associates destination album IDs by original source UID", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("visibility-local", frame);
    f.harness = f.createHarness({ async downloadFile(_fileId, fileName) {
      const target = `${frame.path}.${fileName}.png`;
      await writeFile(target, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64"));
      return target;
    }, async callApi(method, body) {
      f.apiCalls.push({ method, body: body as Record<string, unknown> });
      if (method === "createForumTopic") return { message_thread_id: 55 } as never;
      if (method === "forwardMessages") return (body.message_thread_id === 55 ?
        [{ message_id: 901 }, { message_id: 900 }] : [{ message_id: 1000 }, { message_id: 1001 }]) as never;
      return true as never;
    } });
    try {
      await f.start(visibilityUpdates("album")); await f.sleep(1250); await f.worker.waitForDrain();
      await f.click(f.routeOf(0));
      const turn = f.harness.telegramQueueStore.getQueuedItems()[0]!;
      assert.equal(turn.replyToMessageId, 1001, "The first original is not confused with the first sorted routing copy");
      assert.ok(turn.kind === "prompt");
      assert.deepEqual(turn.sourceMessageIds, [1001, 1000]);
      assert.deepEqual(f.apiCalls.filter(call => call.method === "forwardMessages").map(call => call.body.message_ids),
        [[12, 13], [900, 901]], "Every Bot API group is sorted while source-to-copy identity remains exact");
    } finally { await f.stop(); }
  });
});

test("Temporary Reroute uses immutable native source IDs and replaces old reply suppression", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("visibility-local", frame);
    const handle = f.harness.routeRuntime.handleUpdate;
    f.harness.routeRuntime.handleUpdate = (update, ctx, execution) => handle(update.message && update.update_id === 123 ? {
      ...update, message: Updates.carryTelegramUpdateExecutionFence(update.message,
        Turns.withoutTelegramTurnReplyAnchor({ ...update.message, message_id: 0 })),
    } : update, ctx, execution);
    try {
      await f.start([]);
      f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
      f.worker.signal(); await f.worker.waitForDrain(); await f.typeInTab(123, "native projected input", 12);
      await f.click(f.routeOf(0));
      assert.deepEqual(f.apiCalls.filter(call => call.method === "forwardMessage").map(call => call.body),
        [{ chat_id: 7, message_thread_id: 10, from_chat_id: 7, disable_notification: true, message_id: 12 }]);
      assert.equal(f.harness.telegramQueueStore.getQueuedItems()[0]?.replyToMessageId, 1000);
      assert.equal((f.journal.read().entries.find(entry => entry.updateId === 123)?.update.message as TestMessage).message_id, 12);
    } finally { await f.stop(); }
  });
});

test("Temporary Reroute retains visible copies and donor authority after a lost native IPC ACK", async () => {
  await fixture(async frame => {
    const f = createAllCommandFixture("visibility-follower-ipc-worker-lost-reply", frame);
    try {
      await f.start(visibilityUpdates("text")); await f.click(f.routeOf(0));
      await f.settleUntil(() => f.followerHarness!.telegramQueueStore.getQueuedItems().length === 1);
      assert.equal(f.followerHarness!.telegramQueueStore.getQueuedItems()[0]?.replyToMessageId, 1000);
      assert.deepEqual(f.admittedIds, [123]);
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
      assert.deepEqual(f.deletions(), []);
      await f.click(f.routeOf(0));
      assert.equal(f.apiCalls.filter(call => call.method === "forwardMessage" && call.body.message_thread_id === 10).length, 1);
      assert.deepEqual(f.admittedIds, [123]);
      assert.equal(f.followerHarness!.telegramQueueStore.getQueuedItems().length, 1);
    } finally { await f.stop(); }
  }, "follower");
});

for (const outcome of ["http-500", "http-429", "network", "late-success"] as const) {
  test(`Temporary Reroute destination uses one native HTTP attempt (${outcome})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("visibility-local", frame);
      const originalFetch = globalThis.fetch;
      const requests: Record<string, unknown>[] = [];
      let generation = 1;
      globalThis.fetch = async (url, init) => {
        assert.ok(String(url).endsWith("/forwardMessage"));
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (outcome === "network") throw Object.assign(new Error("fixture socket reset"), { code: "ECONNRESET" });
        if (outcome === "late-success") {
          generation++;
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 } }), { status: 200 });
        }
        const status = outcome === "http-429" ? 429 : 500;
        return new Response(JSON.stringify({ ok: false, error_code: status, description: "fixture refusal",
          ...(status === 429 ? { parameters: { retry_after: 0 } } : {}) }), { status });
      };
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", isThreadedMode: () => true,
        recordRuntimeEvent() {} });
      f.harness = f.createHarness({ getSessionGeneration: () => generation, async callApi(method, body, options) {
        if (method === "createForumTopic") return { message_thread_id: 55 } as never;
        if (method === "forwardMessage" && body.message_thread_id === 55) return { message_id: 900 } as never;
        assert.equal(method, "forwardMessage");
        return api.call(method, body, options);
      } });
      try {
        await f.start(visibilityUpdates("text")); await f.click(f.routeOf(0));
        assert.deepEqual(requests, [{ chat_id: 7, message_thread_id: 10, from_chat_id: 7, disable_notification: true, message_id: 900 }]);
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
        assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
        await f.click(f.routeOf(0));
        assert.equal(requests.length, 1, "No API retry, fallback, UI resend or native admission follows uncertainty");
        assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
      } finally { globalThis.fetch = originalFetch; await f.stop(); }
    });
  });
}

for (const loss of ["source-before-connect", "recipient-before-connect", "source-after-write", "recipient-after-write"] as const) {
  test(`Temporary Reroute carries its authority into native IPC (${loss})`, async () => {
    await fixture(async frame => {
      const f = createAllCommandFixture("visibility-follower-ipc-worker", frame);
      let generation = 1;
      const forwarding = f.harness.routingDeps.foreignOwnedUpdateForwarder!;
      const invalidate = () => {
        if (loss.startsWith("source")) generation++;
        else f.followerRegistry.register({ ...f.followerRegistry.get("old")!, registrationGeneration: "next" });
      };
      const afterWrite = loss.endsWith("after-write");
      if (afterWrite) f.onFollowerAdmitted = invalidate;
      f.harness = f.createHarness({ getSessionGeneration: () => generation,
        foreignOwnedUpdateForwarder: { ...forwarding, forwardMessage(input) {
          assert.equal(typeof input.assertAuthority, "function", "Reroute supplies a local guard, not just an after-ACK check");
          const pending = forwarding.forwardMessage!(input);
          if (!afterWrite) queueMicrotask(invalidate);
          return pending;
        } } });
      try {
        await f.start(visibilityUpdates("text")); await f.click(f.routeOf(0));
        assert.deepEqual(f.admittedIds, afterWrite ? [123] : [],
          "No envelope is issued after pre-connect loss; already accepted recipient custody is not undone");
        if (afterWrite) {
          await f.settleUntil(() => f.followerHarness!.telegramQueueStore.getQueuedItems().length === 1);
          assert.equal(f.followerHarness!.telegramQueueStore.getQueuedItems()[0]?.replyToMessageId, 1000);
          assert.equal(f.recipientJournal.read().entries.find(entry => entry.updateId === 123)?.state, "queued");
        } else assert.equal(f.followerHarness!.telegramQueueStore.getQueuedItems().length, 0);
        assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending",
          "A stale ACK never supplies donor removal authority");
        assert.deepEqual(f.deletions(), []);
        assert.equal(f.apiCalls.filter(call => call.method === "forwardMessage" && call.body.message_thread_id === 10).length, 1);
        await f.click(f.routeOf(0));
        assert.deepEqual(f.admittedIds, afterWrite ? [123] : []);
        assert.equal(f.apiCalls.filter(call => call.method === "forwardMessage" && call.body.message_thread_id === 10).length, 1);
      } finally { await f.stop(); }
    }, "follower");
  });
}

// A restart keeps the saved deadline: a still-waiting chooser comes back to life in place; anything else stays held.
for (const restart of ["revive", "expired"] as const) {
  test(`A restarted owner ${restart === "revive" ? "revives a waiting chooser in place" : `keeps a ${restart} chooser held`}`, async () => {
    let skewMs = 0;
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame, undefined, () => Date.now() + skewMs);
      const revived: Array<{ id: number; text: string; markup: string }> = [];
      const quietMs = 200;
      const restartHarness = () => f.createHarness({ temporaryThreadCleanupDelayMs: quietMs,
        async editInteractiveMessage(_chat, id, text, _mode, markup) { f.edits.push(text); revived.push({ id, text, markup: JSON.stringify(markup) }); } });
      f.harness = restartHarness();
      try {
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        f.journal.appendBatch([{ update_id: 120, message: { message_id: 9, message_thread_id: 55, chat: { id: 7, type: "private" },
          from: { id: 7, is_bot: false }, forum_topic_created: { name: "New Chat", is_name_implicit: true } } }]);
        f.worker.signal(); await f.worker.waitForDrain();
        await f.typeInTab(123, "route me after a restart", 12);
        assert.equal(f.choosers.length, 1);
        assert.deepEqual(f.journal.read().entries.find(entry => entry.updateId === 123)?.routingInput?.chooser,
          { chatId: 7, threadId: 55, messageId: 501 }, "the clock records where its chooser lives");
        await f.worker.stop();
        revived.length = 0;
        if (restart === "expired") skewMs = 61 * 60_000;
        f.harness = restartHarness();
        f.worker = f.createWorker(true);
        f.worker.start({ cwd: "/repo" }); await f.worker.waitForDrain();
        if (restart !== "revive") {
          assert.deepEqual(revived.filter(edit => edit.markup.includes("reroutecancel:")), [], "no chooser comes back");
          assert.equal(f.harness.events.includes("status-menu"), false);
          return;
        }
        const chooser = revived.at(-1)!;
        assert.equal(chooser.id, 501, "the same chooser message is edited back to life");
        assert.match(chooser.text, /🚦 Route this message:/);
        assert.equal(f.choosers.length, 1, "no second chooser is posted");
        assert.equal(f.harness.events.includes("status-menu"), false, "nothing is sent to Pi on revival");
        assert.deepEqual(f.journal.read().entries.find(entry => entry.updateId === 123)?.routingInput?.chooser,
          { chatId: 7, threadId: 55, messageId: 501 }, "the original deadline and chooser are kept");
        await f.click(chooser.markup.match(/reroutecancel:[a-z0-9]+/)![0], 501);
        await f.sleep(quietMs + 200);
        assert.ok(f.harness.events.includes("delete-message:7:501"), "Cancel deletes the revived chooser");
        assert.ok(f.inspectAbandonment(123), "the revived source is retained privately");
        assert.equal(f.deletions().length, 1, "and its temporary tab is removed after the quiet period");
      } finally { await f.stop(); }
    });
  });
}

test("Temporary routing offers separate Reroute and Restore submenus without executing the input", async () => {
  await fixture(async frame => {
    const f = await createAllCommandFixture("cancel", frame);
    const menus: Array<{ text: string; markup: string }> = [];
    f.harness = f.createHarness({ async editInteractiveMessage(_chat, _id, text, _mode, markup) {
      menus.push({ text, markup: JSON.stringify(markup) });
    } });
    try {
      await f.start();
      assert.equal(f.choosers[0]!.text, "<b>🚦 Route <code>/start</code>:</b>\n\n<i>The choice expires in 60 minutes.</i>");
      const root = JSON.parse(f.choosers[0]!.markup).inline_keyboard;
      assert.deepEqual(root.map((row: Array<{ text: string }>) => row[0]!.text), ["🔀 Reroute: send it to a Pi thread", "🔁 Restore: move a Pi into this tab", "⛔️ Cancel routing"]);
      await f.click(root[0][0].callback_data);
      assert.equal(menus[0]!.text, "<b>🔀 Reroute <code>/start</code> to:</b>");
      assert.match(menus[0]!.markup, /reroute:[a-z0-9]+:10/);
      assert.doesNotMatch(menus[0]!.markup, /reroutenew:/);
      const rerouteMenu = JSON.parse(menus[0]!.markup).inline_keyboard;
      assert.equal(rerouteMenu[0][0].text, "⬆️ Back");
      assert.ok(rerouteMenu.slice(1).every((row: Array<{ text: string }>) => row[0]!.text.startsWith("🧵 ")), "thread targets carry the thread marker");
      assert.doesNotMatch(menus[0]!.markup, /reroutecancel:/);
      await f.click(rerouteMenu[0][0].callback_data);
      assert.deepEqual(JSON.parse(menus[1]!.markup).inline_keyboard, root, "Back restores the mode chooser including Cancel");
      assert.equal(menus[1]!.text, f.choosers[0]!.text, "Reroute Back restores the exact original description");
      await f.click(root[1][0].callback_data);
      assert.match(menus[2]!.markup, /reroutenew:[a-z0-9]+:10/);
      assert.doesNotMatch(menus[2]!.markup, /"callback_data":"reroute:|reroutecancel:/);
      const restoreMenu = JSON.parse(menus[2]!.markup).inline_keyboard;
      assert.equal(menus[2]!.text, "<b>🔁 Restore a Pi into this tab for <code>/start</code>:</b>");
      assert.equal(restoreMenu[0][0].text, "⬆️ Back");
      assert.ok(restoreMenu.slice(1).every((row: Array<{ text: string }>) => row[0]!.text.startsWith("🧵 ")), "thread targets carry the thread marker");
      await f.click(restoreMenu[0][0].callback_data);
      assert.deepEqual(JSON.parse(menus[3]!.markup).inline_keyboard, root);
      assert.equal(menus[3]!.text, f.choosers[0]!.text, "Restore Back restores the exact original description");
      await f.typeInTab(150, "another input in this temporary tab");
      const promptRoot = JSON.parse(f.choosers[1]!.markup).inline_keyboard;
      await f.click(promptRoot[0][0].callback_data, 502);
      assert.equal(menus.at(-1)!.text, "<b>🔀 Reroute this message to:</b>");
      const promptMenu = JSON.parse(menus.at(-1)!.markup).inline_keyboard;
      await f.click(promptMenu[0][0].callback_data, 502);
      assert.equal(menus.at(-1)!.text, f.choosers[1]!.text, "Prompt Back restores its own description, not the command description");
      assert.deepEqual(f.harness.events.filter(event => event.startsWith("answer:")), [],
        "navigation answers silently, like the main menu: the edited chooser is the feedback");
      assert.equal(f.harness.events.includes("status-menu"), false);
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 123)?.state, "pending");
    } finally { await f.stop(); }
  });
});

for (const fault of ["lost-delete-reply", "negative-delete-reply", "input-during-delete", "authority-during-delete", "unrelated-provision"] as const) {
  test(`Temporary cleanup spends its durable grant before transport and retains uncertainty (${fault})`, async () => {
    await fixture(async frame => {
      const f = await createAllCommandFixture("cancel", frame);
      const calls: string[] = [];
      f.harness = f.createHarness({ async callApi(method, body, options) {
        calls.push(method);
        assert.notEqual(body.message_thread_id, 77, "a temporary grant never cleans an unrelated planner target");
        if (method === "createForumTopic") return { message_thread_id: 55 } as never;
        if (method === "closeForumTopic" || method === "deleteForumTopic") {
          assert.equal(f.store.listTemporaryThreads()[0]?.cleanupIssued, true);
          assert.equal(options?.maxAttempts, 1);
          assert.equal(options?.retrySafety, "non-idempotent");
          assert.equal(typeof options?.assertAuthority, "function"); options?.assertAuthority?.();
          if (method === "deleteForumTopic") assert.equal(typeof options?.withRequestIssuance, "function");
        }
        if (method === "deleteForumTopic" && fault === "input-during-delete") {
          f.journal.appendBatch([{ update_id: 151, message: { message_id: 31, message_thread_id: 55, date: 1,
            chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "new input after issuance" } }]);
        }
        if (method === "deleteForumTopic" && fault === "authority-during-delete") f.temporaryAuthority = false;
        if (method === "deleteForumTopic" && (fault === "lost-delete-reply" || fault === "unrelated-provision")) throw new Error("delete reply lost");
        if (method === "deleteForumTopic" && fault === "negative-delete-reply") return false as never;
        return true as never;
      } });
      try {
        await f.start();
        if (fault === "unrelated-provision") {
          f.threads.upsertPendingProvision({ id: "unrelated", instanceId: "other", owner: "manual-follower",
            target: { chatId: 7, threadId: 77 }, startedAtMs: 1, expiresAtMs: Date.now() - 1 });
          await f.threads.persist();
          assert.ok(ThreadReconciler.planThreadReconciliation({ nowMs: Date.now(), records: f.threads.list(),
            pendingProvisions: f.threads.listPendingProvisions() }).actions.some(action =>
              action.kind === "close-delete-expired-pending-provision-topic" && action.target.threadId === 77),
            "the general planner really contains an unrelated destructive action");
        }
        await f.click(f.cancelOf(0));
        if (fault === "unrelated-provision") assert.ok(f.threads.listPendingProvisions().some(value => value.id === "unrelated"));
        assert.equal(calls.filter(method => method === "createForumTopic").length, 1);
        assert.equal(calls.filter(method => method === "closeForumTopic").length, 0, "private tabs never call the unsupported close method");
        assert.equal(calls.filter(method => method === "deleteForumTopic").length, 1);
        const retained = f.store.listTemporaryThreads()[0]!;
        assert.equal(retained.cleanupIssued, true, "skip/negative/lost result never withdraws an issued grant");
        assert.ok(f.inspectAbandonment(123), "private source disposition survives cleanup uncertainty");
        assert.equal(f.harness.events.includes("status-menu"), false, "abandonment does not execute the command");
        if (fault === "input-during-delete") assert.equal(f.journal.read().entries.find(entry => entry.updateId === 151)?.state, "pending");
        const cold = Threads.createTelegramTopicTargetStore({ path: frame.path }); await cold.load();
        const successor = cold.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000 });
        assert.equal(successor.listTemporaryThreads()[0]?.cleanupIssued, true);
        assert.equal(successor.issueTemporaryThreadCleanup(successor.listTemporaryThreads()[0]!, frame.auth), undefined);
        f.temporaryAuthority = true;
        await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(calls.filter(method => method === "closeForumTopic").length, 0, "restored authority/time cannot repeat physical cleanup");
        assert.equal(calls.filter(method => method === "deleteForumTopic").length, 1);
      } finally { await f.stop(); }
    });
  });
}

async function assertCleanupAndMembershipScenario(scenario: AllCommandScenario, f: AllCommandFixture): Promise<void> {
  if (scenario.startsWith("cleanup-")) {
    const quickClick = async (data: string, messageId: number) => {
      f.journal.appendBatch([{ update_id: f.callbackId++, callback_query: { id: `tab-${f.callbackId}`, from: { id: 7, is_bot: false }, data,
        message: { message_id: messageId, message_thread_id: 55, chat: { id: 7, type: "private" } } } }]);
      f.worker.signal(); await f.worker.waitForDrain();
    };
    const appendSibling = () => f.journal.appendBatch([{ update_id: 150, message: { message_id: 30, message_thread_id: 55,
      date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "late sibling input" } }]);
    const primary = f.cancelOf(0);
    if (scenario === "cleanup-new-input" || scenario === "cleanup-delete-fails") {
      appendSibling(); f.worker.signal(); await f.worker.waitForDrain();
      assert.equal(f.choosers.length, 2);
      const sibling = f.cancelOf(1);
      if (scenario === "cleanup-delete-fails") {
        await f.click(primary, 501); await f.click(sibling, 502);
        assert.equal(f.deletions().length, 1, "the final cancellation issues one deletion attempt");
        assert.equal(f.store.listTemporaryThreads().length, 1, "an unconfirmed deletion keeps the whole tab protected");
        const retained = f.store.listTemporaryThreads()[0]!;
        assert.deepEqual(retained.cancelledInputs, Threads.getTelegramTemporaryThreadInputs(retained));
        await f.sleep(150); await f.harness.routeRuntime.waitForRestoreSettlement();
        assert.equal(f.deletions().length, 1, "an unknown or failed deletion is never retried automatically");
        return;
      }
      // Both are cancelled but the first quiet period is pending; a third input must cancel it.
      await quickClick(sibling, 502); await quickClick(primary, 501);
      assert.deepEqual(f.deletions(), [], "the quiet period has not elapsed");
      await f.typeInTab(151, "input during grace", 31);
      assert.equal(f.choosers.length, 3, "new input receives its own routing chooser");
      await f.sleep(550); await f.harness.routeRuntime.waitForRestoreSettlement();
      assert.deepEqual(f.deletions(), [], "a fresh input cancels the pending cleanup and protects the tab");
      assert.equal(f.store.listTemporaryThreads().length, 1);
      assert.equal(f.journal.read().entries.find(entry => entry.updateId === 151)?.state, "pending");
      await f.click(f.cancelOf(2), 503);
      assert.equal(f.deletions().length, 1, "the new last cancellation starts a new quiet period");
      assert.deepEqual(f.store.listTemporaryThreads(), []);
      return;
    }
    await quickClick(primary, 501);
    const cancelled = f.store.listTemporaryThreads()[0]!;
    assert.deepEqual(cancelled.cancelledInputs, Threads.getTelegramTemporaryThreadInputs(cancelled));
    if (scenario === "cleanup-census-blocks") appendSibling();
    if (scenario === "cleanup-authority-loss") f.temporaryAuthority = false;
    if (scenario === "cleanup-proof-lost") f.proofLost = true;
    await f.sleep(scenario === "cleanup-census-unavailable" ? 100 : 300); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.deepEqual(f.deletions(), [], "stale census, authority or proof is never deletion authority");
    assert.equal(f.store.listTemporaryThreads().length, 1);
    assert.ok(f.inspectAbandonment(123), "the retained original survives every refused cleanup");
    if (scenario === "cleanup-census-blocks") assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending");
    f.temporaryAuthority = true; f.proofLost = false;
    await f.sleep(300); await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.deepEqual(f.deletions(), [], "a spent quiet period is not rescheduled by time or restored authority");
    return;
  }
  if (scenario === "membership-media-group" || scenario === "membership-text-real-gate") {
    // These run through the real, non-reentrant Workspace gate: membership publication must never wait on itself.
    const group = scenario === "membership-media-group";
    const arrivals = group
      ? [150, 151].map(id => ({ update_id: id, message: { message_id: id - 120, message_thread_id: 55, media_group_id: "album",
        date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
        photo: [{ file_id: `p${id}`, file_unique_id: `p${id}`, width: 1, height: 1 }] } }))
      : [{ update_id: 150, message: { message_id: 30, message_thread_id: 55, date: Math.floor(Date.now() / 1000),
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "sibling under the real gate" } }];
    f.journal.appendBatch(arrivals as never);
    f.worker.signal(); await f.worker.waitForDrain();
    if (group) { await f.sleep(1500); await f.harness.routeRuntime.waitForRestoreSettlement(); }
    assert.equal(f.choosers.length, 2, "the sibling input receives its own chooser");
    assert.deepEqual(f.store.listTemporaryThreads()[0]?.inputs, [{ journalBindingKey: f.bindingKey, updateIds: [123] },
      { journalBindingKey: f.bindingKey, updateIds: group ? [150, 151] : [150] }], "one durable group per presented input set");
    assert.deepEqual(f.deletions(), []);
    assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
    return;
  }
  await f.typeInTab(150, "durable sibling", 30);
  if (f.membershipFault) {
    assert.equal(f.choosers.length, 1, "unacknowledged membership cannot publish a routing chooser");
    assert.equal(f.store.listTemporaryThreads()[0]?.inputs?.length, scenario === "membership-after" ? 2 : 1);
    assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "retry-wait");
    assert.deepEqual(f.deletions(), []);
    f.membershipFault = false;
    f.worker.signal(); await f.sleep(1100); await f.worker.waitForDrain();
  }
  assert.equal(f.choosers.length, 2);
  const membership = [{ journalBindingKey: f.bindingKey, updateIds: [123] }, { journalBindingKey: f.bindingKey, updateIds: [150] }];
  assert.deepEqual(f.store.listTemporaryThreads()[0]?.inputs, membership);
  const cold = Threads.createTelegramTopicTargetStore({ path: f.path }); await cold.load();
  assert.deepEqual(f.open({ threadStore: cold }).listTemporaryThreads()[0]?.inputs, membership);
  assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0);
  if (scenario === "membership-cold") {
    await f.click(f.routeOf(0));
    assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false);
    await f.worker.stop(); f.harness = f.createHarness();
    const before = readFileSync(f.path, "utf8");
    f.harness.routeRuntime.onTemporaryInputCompleted([123], { cwd: "/repo" }, f.bindingKey);
    await f.harness.routeRuntime.waitForRestoreSettlement();
    assert.equal(readFileSync(f.path, "utf8"), before, "no local chooser memory is not permission to retire durable siblings");
    assert.deepEqual(f.store.listTemporaryThreads()[0]?.inputs, membership);
    assert.deepEqual(f.deletions(), []);
  }
  return;
}

async function assertSiblingProtection(scenario: AllCommandScenario, f: AllCommandFixture): Promise<void> {
  const siblingThread = scenario === "forward-other-tab" ? 56 : 55;
  f.journal.appendBatch([{ update_id: 150, message: { message_id: 30, message_thread_id: siblingThread,
    date: Math.floor(Date.now() / 1000), chat: { id: 7, type: "private" },
    from: { id: 7, is_bot: false }, text: "independent pending sibling" } }]);
  f.worker.signal(); await f.worker.waitForDrain();
  assert.equal(f.choosers.length, 2);
  const action = scenario === "cancel-with-prompt" ? f.cancelOf(0) : f.routeOf(0);
  await f.click(action);
  const removed = f.deletions();
  assert.equal(removed.length, scenario === "forward-other-tab" ? 1 : 0,
    "settling a temporary tab's first source cannot erase another input in that same tab");
  assert.equal(f.journal.read().entries.find(entry => entry.updateId === 150)?.state, "pending",
    "the sibling stays under independent durable routing custody");
  assert.equal(f.harness.telegramQueueStore.getQueuedItems().length, 0, "the sibling is never implicitly dispatched");
  assert.equal(f.store.listTemporaryThreads().length, scenario === "forward-other-tab" ? 0 : 1,
    "blocked deletion keeps canonical temporary-tab protection");
  assert.equal(f.journal.read().entries.some(entry => entry.updateId === 123), false,
    "tab protection does not roll back acknowledged source completion or cancellation");
  if (scenario === "cancel-with-prompt") assert.ok(f.inspectAbandonment(123));
  else assert.equal(f.harness.events.filter(event => event === "status-menu").length, 1, "the selected command still runs once");
  await f.click(action);
  assert.equal(f.deletions().length, removed.length,
    "a stale or cleanup-only reclick cannot bypass sibling protection");
  return;
}

async function runAllCommandScenario(scenario: AllCommandScenario): Promise<void> {
  await fixture(async input => {
    const f = createAllCommandFixture(scenario, input);
    try {
      await f.start();
      if (scenario.startsWith("cleanup-") || scenario.startsWith("membership-")) await assertCleanupAndMembershipScenario(scenario, f);
      else if (scenario.startsWith("forward") || scenario === "cancel-then-forward") await assertForwardScenario(scenario, f);
      else if (scenario.startsWith("cancel")) await assertCancelScenario(scenario, f);
      else await assertCreationScenario(scenario, f);
    } finally { await f.stop(); }
  }, scenario.includes("-follower") ? "follower" : "leader");
}


for (const scenarios of Object.values(ALL_COMMAND_SCENARIOS)) {
  for (const scenario of scenarios) {
    test(`An All command opens one source-bound temporary Thread and keeps its original (${scenario})`,
      () => runAllCommandScenario(scenario));
  }
}

test("Thread choosers use acknowledged labels without granting liveness or changing captured numeric targets", async () => {
  await withTopicStore(async (threadStore) => {
    for (const [threadId, threadName, instanceId] of [[7, "Anchor", "leader-a"], [8, "Briar", "offline"]] as const) {
      threadStore.upsert({ profileKey: `instance:${instanceId}`, instanceId,
        target: { chatId: 100, threadId }, threadName, slot: threadId === 7 ? "A" : "B",
        status: "active", createdAtMs: 1, updatedAtMs: 1 });
    }
    await threadStore.persist();
    let title = "repo_a";
    const { events, routeRuntime } = createRouteHarness({
      threadStore, getLiveThreadTargets: () => [{ chatId: 100, threadId: 7 }],
      getDisplayTitle: ({ threadId }) => threadId === 7 ? title : "offline_b",
    });
    await routeRuntime.handleUpdate({ message: {
      message_id: 12, message_thread_id: 77, chat: { id: 100, type: "private" },
      from: { id: 7, is_bot: false }, text: "/status",
    } }, { cwd: "/repo" });
    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
    const roots = events.filter((event) => event.startsWith("markup:"));
    assert.equal(roots.length, 2);
    const markups = [await openRerouteSubmenu(routeRuntime, events), await openRerouteSubmenu(routeRuntime, events, "2")];
    for (const markup of markups) {
      assert.match(markup, /"text":"🧵 repo_a"/);
      assert.doesNotMatch(markup, /Anchor|Briar|offline_b/);
    }
    title = "A";
    await routeRuntime.handleUpdate({ callback_query: {
      id: "display-restore", from: { id: 7, is_bot: false },
      message: { message_id: 99, message_thread_id: 42, chat: { id: 100, type: "private" } },
      data: "rerouterestore:2",
    } }, { cwd: "/repo" });
    const restore = events.filter((event) => event.startsWith("markup:")).at(-1);
    assert.match(restore ?? "", /"text":"🧵 A"/);
    assert.match(restore ?? "", /reroutenew:2:7/);
    await routeRuntime.handleUpdate({ callback_query: {
      id: "display-route", from: { id: 7, is_bot: false },
      message: { message_id: 99, chat: { id: 100, type: "private" } },
      data: "reroute:1:7",
    } }, { cwd: "/repo" });
    assert.equal(events.includes("status-menu"), true);
    assert.equal(threadStore.getByProfileKey("instance:leader-a")?.threadName, "Anchor");
    assert.deepEqual(threadStore.getByProfileKey("instance:leader-a")?.target, { chatId: 100, threadId: 7 });
  });
});



test("Routing runtime keeps ordinary extension replies in the invoking thread without selected preparation", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const successDispose = Commands.registerTelegramCommand({
      name: "pingx",
      handler: async ({ reply }) => reply("pong"),
      selected: { prepare() { assert.fail("Ordinary dispatch must not invoke selected preparation"); } },
    });
    const failureDispose = Commands.registerTelegramCommand({
      name: "failx",
      handler: async () => {
        throw new Error("boom");
      },
    });
    try {
      const { events, routeRuntime } = createRouteHarness({
        threadStore,
      });

      for (const [index, text] of ["/pingx", "/failx"].entries()) {
        await routeRuntime.handleUpdate(
          {
            message: {
              message_id: 30 + index,
              chat: { id: 100, type: "private" },
              from: { id: 7, is_bot: false },
              message_thread_id: 42,
              text,
            },
          },
          { cwd: "/repo" },
        );
      }

      assert.equal(events.includes("reply:pong"), true);
      assert.equal(events.includes("reply:Command failed."), true);
      assert.equal(
        events.filter((event) => event === "reply-target:100:42").length,
        2,
      );
    } finally {
      successDispose();
      failureDispose();
    }
  });
});



test("Threadless chooser Restore fails closed rather than dispatching to the old leader", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({ profileKey: "cwd:/repo", instanceId: "leader-a", target: { chatId: 100, threadId: 42 }, status: "active", createdAtMs: 1000, updatedAtMs: 1000 });
    await threadStore.persist();
    const { routeRuntime, events } = createRouteHarness({ threadStore });
    await assert.rejects(routeRuntime.handleUpdate({ message: { message_id: 12, chat: { id: 100, type: "private" }, from: { id: 7, is_bot: false }, text: "/start" } }, { cwd: "/repo" }), /All is input-only/);
    await routeRuntime.handleUpdate({ callback_query: { id: "restore-classic", from: { id: 7, is_bot: false }, message: { message_id: 99, date: 0, chat: { id: 100, type: "private" } }, data: "reroutenew:1:42" } }, { cwd: "/repo" });
    assert.equal(events.includes("status-menu"), false);
    assert.equal(events.includes("delete-message:100:99"), false);
    assert.equal(threadStore.getByProfileKey("cwd:/repo")?.target.threadId, 42);
    assert.match(events.join("\n"), /Routing choice expired/);
  });
});

test("Unnegotiated Restore refuses before selection and keeps the chooser's other routes", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({ profileKey: "cwd:/repo", owner: { kind: "leader", instanceId: "leader-a", cwd: "/repo" }, instanceId: "leader-a",
      target: { chatId: 100, threadId: 7 }, status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    await threadStore.persist();
    const calls: string[] = [];
    const untouched = () => assert.fail("Unnegotiated Restore must not change Restore evidence or reach a recipient");
    // Protection may still read retained operations; every transition is forbidden.
    const readOnlyStore = new Proxy({}, { get: (_target, name) =>
      name === "list" || name === "listTemporaryThreads" ? () => [] : untouched }) as Threads.TelegramWorkspaceRestore;
    const { routeRuntime, telegramQueueStore, events } = createRouteHarness({ threadStore, hasWorkspaceRestoreAuthority: () => true,
      getWorkspaceRestoreStore: () => readOnlyStore,
      workspaceRestoreRecipient: { getSessionId: untouched, getCwd: untouched, getLeaderIdentity: untouched,
        followerRegistry: Bus.createTelegramBusFollowerRegistry() },
      callApi: async (method) => { calls.push(method); return true as never; } });
    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
    const callback = (id: string, data: string): TestCallbackQuery => ({ id, from: { id: 7, is_bot: false },
      message: { message_id: 99, date: 0, chat: { id: 100, type: "private" } }, data });
    await routeRuntime.handleUpdate({ callback_query: callback("restore", "reroutenew:1:7") }, { cwd: "/repo" });
    assert.ok(events.includes("answer:Live rebind is unavailable for this input or recipient. The message stays pending"), events.join("\n"));
    assert.equal(telegramQueueStore.getQueuedItems().length, 0, "a refused Restore dispatches nothing");
    assert.deepEqual(calls.filter(method => method.includes("ForumTopic")), [], "a refused Restore performs no Thread API effect");
    await routeRuntime.handleUpdate({ callback_query: callback("route", "reroute:1:7") }, { cwd: "/repo" });
    assert.equal(telegramQueueStore.getQueuedItems().length, 1, "the refused Restore did not lock the chooser's ordinary route");
  });
});

test("Routing completes already-deleted chooser cleanup without redispatch", async () => {
  const originalFetch = globalThis.fetch;
  let deletes = 0;
  globalThis.fetch = async () => {
    deletes++;
    return new Response(JSON.stringify({ ok: false, description: "Bad Request: message to delete not found" }), { status: 400 });
  };
  try {
    await withTopicStore(async (threadStore) => {
      threadStore.upsert({ profileKey: "cwd:/repo", instanceId: "leader-a", target: { chatId: 100, threadId: 7 }, status: "active", createdAtMs: 1, updatedAtMs: 1 });
      await threadStore.persist();
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "test-token", recordRuntimeEvent: () => {} });
      const { routeRuntime, events, telegramQueueStore } = createRouteHarness({ threadStore, deleteMessage: api.deleteMessage, callApi: async () => true as never });
      await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
      for (const id of ["first", "retry"]) {
        await routeRuntime.handleUpdate({ callback_query: { id, from: { id: 7, is_bot: false }, message: { message_id: 99, date: 0, chat: { id: 100, type: "private" } }, data: "reroute:1:7" } }, { cwd: "/repo" });
      }
      assert.equal(deletes, 1);
      assert.equal(telegramQueueStore.getQueuedItems().length, 1);
      assert.equal(events.includes("answer:Routing choice expired"), true);
      assert.equal(events.some((event) => event.includes("tap again to clear the menu")), false);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Routing runtime retries stale-epoch and chooser cleanup without redispatch", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    let epochReads = 0;
    let chooserDeleteAttempts = 0;
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      getCurrentLeaderEpoch: () => {
        epochReads += 1;
        return epochReads === 1 ? 1 : 2;
      },
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
      deleteMessage: async () => {
        chooserDeleteAttempts += 1;
        if (chooserDeleteAttempts === 1) {
          throw new Error("temporary chooser deletion failure");
        }
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

    assert.equal(threadStore.getByProfileKey("topic:100:42"), undefined);
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
    ]);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    const chooser = events.find((event) => event.startsWith("interactive:"));
    assert.match(chooser ?? "", /<b>🚦 Route this message:<\/b>\n\n<i>The choice expires in 60 minutes\.<\/i>/);
    const root = events.find((event) => event.startsWith("markup:"));
    assert.match(root ?? "", /"callback_data":"reroutemenu:1"/);
    assert.match(root ?? "", /"callback_data":"rerouterestore:1"/);
    const markup = await openRerouteSubmenu(routeRuntime, events);
    assert.match(markup, /"callback_data":"reroute:1:7"/);

    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-cb",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 7 });
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.deepEqual(queued?.target, { chatId: 100, threadId: 7 });
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Anchor] hello",
    );
    assert.equal(events.includes("delete-message:100:99"), false);
    assert.equal(
      events.includes(
        "answer:Sent; tap again to close the tab",
      ),
      true,
    );

    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-cleanup-retry",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    assert.equal(telegramQueueStore.getQueuedItems().length, 1);
    assert.equal(chooserDeleteAttempts, 1);
    assert.match(events.join("\n"), /tap again to clear the menu/);

    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-chooser-cleanup-retry",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    assert.equal(telegramQueueStore.getQueuedItems().length, 1);
    assert.equal(chooserDeleteAttempts, 2);
    assert.equal(events.includes("answer:Tab closed"), true);
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
      {
        method: "closeForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
      {
        method: "deleteForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
    ]);
  });
});

test("Routing runtime answers expired reroute callbacks without queueing", async () => {
  const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
  });

  await routeRuntime.handleUpdate(
    {
      callback_query: {
        id: "reroute-expired",
        from: { id: 7, is_bot: false },
        message: {
          message_id: 99,
          message_thread_id: 42,
          chat: { id: 100, type: "private" },
        },
        data: "reroute:missing:7",
      },
    },
    { cwd: "/repo" },
  );

  assert.equal(events.includes("answer:Routing choice expired"), true);
  assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
});

test("Routing runtime answers stale reroute target callbacks gracefully", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async () => ({}) as never,
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
    threadStore.markStaleByTarget(
      { chatId: 100, threadId: 7 },
      "deleted",
      "target deleted before callback",
    );
    await threadStore.persist();

    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-stale-target",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    assert.equal(events.includes("answer:Thread is not active yet"), true);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
  });
});

test("Routing runtime retries only failed foreign media-group messages", async () => {
  await withTopicStore(async (threadStore) => {
    const forwardedMessages: TestMessage[] = [];
    const apiCalls: unknown[] = [];
    let photoBFailed = false;
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
      rerouteConfirmedAtMs: 1500,
    });
    threadStore.upsert({
      profileKey: "follower:beta",
      owner: { kind: "manual-follower", instanceId: "follower-b" },
      target: { chatId: 100, threadId: 8 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "follower-b",
      slot: "B",
      threadName: "Beta",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
      getLiveThreadTargets: () => [
        { chatId: 100, threadId: 7 },
        { chatId: 100, threadId: 8 },
      ],
      getTargetOwnership: target => target.threadId === 8 ? rerouteFollowerOwnership("follower-b") : undefined,
      foreignOwnedUpdateForwarder: {
        forwardMessage: ({ message }) => {
          forwardedMessages.push(message);
          if (message.photo?.[0]?.file_id === "photo-b" && !photoBFailed) {
            photoBFailed = true;
            return retryableForeignUpdateSettlement();
          }
          return acceptedForeignUpdateSettlement();
        },
      },
    });

    await routeRuntime.handleUpdate(
      {
        message: {
          message_id: 11,
          message_thread_id: 42,
          media_group_id: "album-1",
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          photo: [
            {
              file_id: "photo-a",
              file_unique_id: "photo-a",
              width: 320,
              height: 240,
            },
          ],
          caption: "first",
        },
      },
      { cwd: "/repo" },
    );
    await routeRuntime.handleUpdate(
      {
        message: {
          message_id: 12,
          message_thread_id: 42,
          media_group_id: "album-1",
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          photo: [
            {
              file_id: "photo-b",
              file_unique_id: "photo-b",
              width: 320,
              height: 240,
            },
          ],
        },
      },
      { cwd: "/repo" },
    );
    await new Promise((resolve) => setTimeout(resolve, 1250));

    const root = events.find((event) => event.startsWith("markup:"));
    assert.match(root ?? "", /"callback_data":"reroutemenu:1"/);
    const markup = await openRerouteSubmenu(routeRuntime, events);
    assert.match(markup, /"callback_data":"reroute:1:8"/);
    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-cb",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:8",
        },
      },
      { cwd: "/repo" },
    );

    assert.equal(telegramQueueStore.getQueuedItems().length, 0);
    assert.equal(events.includes("delete-message:100:99"), false);
    assert.match(
      events.join("\n"),
      /a retry sends only the rest/,
    );

    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-retry-cb",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:8",
        },
      },
      { cwd: "/repo" },
    );

    assert.deepEqual(
      forwardedMessages.map((message) => ({
        messageId: message.message_id,
        threadId: message.message_thread_id,
        photoId: message.photo?.[0]?.file_id,
      })),
      [
        { messageId: 0, threadId: 8, photoId: "photo-a" },
        { messageId: 0, threadId: 8, photoId: "photo-b" },
        { messageId: 0, threadId: 8, photoId: "photo-b" },
      ],
    );
    assert.equal(events.includes("delete-message:100:99"), true);
    assert.deepEqual(apiCalls.at(-2), {
      method: "closeForumTopic",
      body: { chat_id: 100, message_thread_id: 42 },
    });
    assert.deepEqual(apiCalls.at(-1), {
      method: "deleteForumTopic",
      body: { chat_id: 100, message_thread_id: 42 },
    });
  });
});

test("Routing runtime routes reroute source to confirmed current leader thread", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
      lastReconcileAction: "leader-startup-probe",
      rerouteConfirmedAtMs: 1500,
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
    const root = events.find((event) => event.startsWith("markup:"));
    assert.match(root ?? "", /"callback_data":"rerouterestore:1"/);
    assert.match(root ?? "", /"text":"🔁 Restore: move a Pi into this tab"/);
    assert.match(root ?? "", /"callback_data":"reroutemenu:1"/);
    const markup = await openRerouteSubmenu(routeRuntime, events);
    assert.match(markup, /"callback_data":"reroute:1:7"/);
    assert.doesNotMatch(markup, /"callback_data":"reroutenew:1:7"/);
    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-cb",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 7 });
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.deepEqual(queued?.target, { chatId: 100, threadId: 7 });
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
      {
        method: "closeForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
      {
        method: "deleteForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
    ]);
  });
});

test("Retained Workspace fence blocks reroute replacement before store or API mutation", async () => {
  for (const phase of ["fenced", "deletion-issued"] as const) {
    await withTopicStore(async (threadStore) => {
      const admissionDir = await mkdtemp(join(tmpdir(), "pi-telegram-routing-admission-"));
      try {
        const admission = createTelegramWorkspaceAdmissionLedger({
          path: join(admissionDir, "workspace-admission.json"),
          profileKey: "profile:routing",
          owner: {
            processId: process.pid,
            processBirthId: `${process.pid}:routing-admission-test`,
          },
          getProcessLiveness: () => "alive",
        });
        const operationRuntime = createTelegramWorkspaceOperationRuntime({
          getWorkspaceAdmission: () => admission,
        });
        threadStore.upsert({
          profileKey: "cwd:/repo",
          owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
          target: { chatId: 100, threadId: 7 },
          status: "active",
          createdAtMs: 1000,
          updatedAtMs: 1000,
          instanceId: "leader-a",
          slot: "A",
          threadName: "Coral",
          rerouteConfirmedAtMs: 1500,
        });
        await threadStore.persist();
        const apiCalls: unknown[] = [];
        const leaderIdentities: unknown[] = [];
        const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
          threadStore,
          runWorkspaceOperation: operationRuntime.run,
          setCurrentLeaderIdentity: (identity) => {
            leaderIdentities.push(identity);
          },
          callApi: async (method, body) => {
            apiCalls.push({ method, body });
            return {} as never;
          },
        });
        await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
        await routeRuntime.handleUpdate(
          {
            callback_query: {
              id: `restore-menu-${phase}`,
              from: { id: 7, is_bot: false },
              message: {
                message_id: 99,
                message_thread_id: 42,
                chat: { id: 100, type: "private" },
              },
              data: "rerouterestore:1",
            },
          },
          { cwd: "/repo" },
        );
        assert.match(
          events.filter((event) => event.startsWith("markup:")).at(-1) ?? "",
          /"callback_data":"reroutenew:1:7"/u,
        );
        const acquired = admission.acquireRetirementFence({
          operationId: `routing-fence:${phase}`,
          retirementIntentId: `routing-intent:${phase}`,
          bindingKey: "routing-binding",
          slot: "A",
          target: { chatId: 100, threadId: 7 },
          leaderEpoch: 1,
          retirementRequestedAtMs: 1,
        });
        assert.equal(acquired.kind, "acquired");
        if (acquired.kind !== "acquired") return;
        if (phase === "deletion-issued") {
          assert.equal(admission.issueDeletionPermit(acquired.fence).kind, "issued");
        }
        const callsBeforeBlockedRestore = apiCalls.length;

        await assert.rejects(
          () => routeRuntime.handleUpdate(
            {
              callback_query: {
                id: `reroute-${phase}`,
                from: { id: 7, is_bot: false },
                message: {
                  message_id: 99,
                  message_thread_id: 42,
                  chat: { id: 100, type: "private" },
                },
                data: "reroutenew:1:7",
              },
            },
            { cwd: "/repo" },
          ),
          (error) => error instanceof TelegramWorkspaceAdmissionError &&
            error.code === "admission-blocked",
        );
        assert.deepEqual(
          threadStore.getByProfileKey("cwd:/repo")?.target,
          { chatId: 100, threadId: 7 },
        );
        assert.equal(threadStore.getByProfileKey("cwd:/repo")?.slot, "A");
        assert.equal(apiCalls.length, callsBeforeBlockedRestore);
        assert.deepEqual(leaderIdentities, []);
        assert.equal(telegramQueueStore.getQueuedItems().length, 0);
      } finally {
        await rm(admissionDir, { recursive: true, force: true });
      }
    });
  }
});

test("Retained Workspace fence blocks unbound target adoption before store mutation", async () => {
  for (const phase of ["fenced", "deletion-issued"] as const) {
    await withTopicStore(async (threadStore) => {
      const admissionDir = await mkdtemp(join(tmpdir(), "pi-telegram-unbound-admission-"));
      try {
        const admission = createTelegramWorkspaceAdmissionLedger({
          path: join(admissionDir, "workspace-admission.json"),
          profileKey: "profile:unbound-routing",
          owner: {
            processId: process.pid,
            processBirthId: `${process.pid}:unbound-routing-test`,
          },
          getProcessLiveness: () => "alive",
        });
        const acquired = admission.acquireRetirementFence({
          operationId: `unbound-fence:${phase}`,
          retirementIntentId: `unbound-intent:${phase}`,
          bindingKey: "unbound-binding",
          slot: "A",
          target: { chatId: 100, threadId: 7 },
          leaderEpoch: 1,
          retirementRequestedAtMs: 1,
        });
        assert.equal(acquired.kind, "acquired");
        if (acquired.kind !== "acquired") return;
        if (phase === "deletion-issued") {
          assert.equal(admission.issueDeletionPermit(acquired.fence).kind, "issued");
        }
        const operationRuntime = createTelegramWorkspaceOperationRuntime({
          getWorkspaceAdmission: () => admission,
        });
        let apiCalls = 0;
        const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
          threadStore,
          runWorkspaceOperation: operationRuntime.run,
          callApi: async <TResponse>() => {
            apiCalls += 1;
            return { ok: true } as TResponse;
          },
        });

        await assert.rejects(
          () => routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" }),
          (error) => error instanceof TelegramWorkspaceAdmissionError &&
            error.code === "admission-blocked",
        );
        assert.deepEqual(threadStore.list(), []);
        assert.deepEqual(threadStore.listReservations(), []);
        assert.equal(apiCalls, 0);
        assert.equal(telegramQueueStore.getQueuedItems().length, 0);
        assert.deepEqual(events, []);
      } finally {
        await rm(admissionDir, { recursive: true, force: true });
      }
    });
  }
});

test("Routing runtime reclaims unbound prompt without visible rename when current leader target is stale", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
      threadName: "Axial",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        if (method === "sendChatAction") {
          throw new Error("Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found");
        }
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
    assert.equal(record?.threadName, "Axial");
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.deepEqual(queued?.target, { chatId: 100, threadId: 42 });
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Axial] hello",
    );
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
    ]);
    assert.equal(events.some((event) => event.startsWith("interactive:")), false);
    assert.equal(events.some((event) => event.includes("closeForumTopic")), false);
    assert.equal(events.some((event) => event.includes("deleteForumTopic")), false);
  });
});

for (const leaderState of ["stale-current", "no-current"] as const) {
  test(`Reclaimed leader tab carries the leader's Workspace binding and display title (${leaderState})`, async () => {
    await withTopicStore(async (threadStore) => {
      const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const identity = Threads.createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!;
      threadStore.upsertWorkspaceBinding({ ...identity, slot: "A", threadName: "Axial", target: { chatId: 100, threadId: 7 },
        displayTitle: "Old title", updatedAtMs: 1, inactiveSinceMs: 5 });
      if (leaderState === "stale-current") threadStore.upsert({
        profileKey: "cwd:/repo", owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
        target: { chatId: 100, threadId: 7 }, status: "active", createdAtMs: 1000, updatedAtMs: 1000,
        instanceId: "leader-a", slot: "A", threadName: "Axial" });
      await threadStore.persist();
      const { routeRuntime } = createRouteHarness({
        threadStore,
        workspaceRestoreRecipient: { getSessionId: () => "session-a", getCwd: () => "/repo", getLeaderIdentity: () => undefined } as never,
        // Display-mode title of the moved binding; the deleted tab's acknowledged title must not leak onto the new tab.
        getDisplayTitle: target => threadStore.listWorkspaceBindings().find(binding => binding.target.threadId === target.threadId)
          ?.displayTitle ?? (target.threadId === 42 ? "Repo" : undefined),
        callApi: async (method, body) => {
          apiCalls.push({ method, body: body as Record<string, unknown> });
          if (method === "sendChatAction")
            throw new Error("Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found");
          return {} as never;
        },
      });

      await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

      const [binding] = threadStore.listWorkspaceBindings();
      assert.deepEqual(binding?.target, { chatId: 100, threadId: 42 }, "The binding follows the reclaimed tab");
      assert.equal(binding?.slot, "A", "No second slot is allocated for the same leader");
      assert.equal(binding?.threadName, "Axial");
      assert.equal(binding?.inactiveSinceMs, undefined);
      assert.equal(binding?.displayTitle, "Repo", "The acknowledged title is the new tab's title");
      const record = threadStore.getByProfileKey("cwd:/repo");
      assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
      assert.equal(record?.slot, "A");
      assert.deepEqual(apiCalls.filter(call => call.method === "editForumTopic").map(call => call.body),
        [{ chat_id: 100, message_thread_id: 42, name: "Repo" }], "The reclaimed tab shows the display-mode title");
    });
  });
}

test("Routing runtime assigns internal baked name when reclaiming unnamed stale current leader target", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        if (method === "sendChatAction") {
          throw new Error("Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found");
        }
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 42 });
    assert.equal(record?.threadName, "Anchor");
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram|thread:Anchor] hello",
    );
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
    ]);
  });
});

test("Routing runtime forwards without rebinding a selected leader identity from a prior runtime", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "old-leader" },
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "old-leader",
      slot: "A",
      threadName: "Axial",
    });
    await threadStore.persist();
    let chatActionCalls = 0;
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        if (method === "sendChatAction") {
          chatActionCalls += 1;
          if (chatActionCalls > 1) {
            throw new Error("Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found");
          }
        }
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });
    await routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "reroute-cb",
          from: { id: 7, is_bot: false },
          message: {
            message_id: 99,
            message_thread_id: 42,
            chat: { id: 100, type: "private" },
          },
          data: "reroute:1:7",
        },
      },
      { cwd: "/repo" },
    );

    const record = threadStore.getByProfileKey("cwd:/repo");
    assert.deepEqual(record?.target, { chatId: 100, threadId: 7 });
    assert.equal(record?.threadName, "Axial");
    const queued = telegramQueueStore.getQueuedItems()[0];
    assert.equal(queued?.kind, "prompt");
    assert.deepEqual(queued?.target, { chatId: 100, threadId: 7 });
    assert.equal(
      queued?.kind === "prompt" && queued.content[0]?.type === "text"
        ? queued.content[0].text
        : "",
      "[telegram] hello",
    );
    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
      {
        method: "closeForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
      {
        method: "deleteForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
    ]);
    assert.equal(events.includes("delete-message:100:99"), true);
  });
});

test("Routing runtime defers unbound guidance until user content in created topics", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { events, routeRuntime } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(
      {
        message: {
          message_id: 10,
          message_thread_id: 42,
          chat: { id: 100, type: "private" },
          from: { id: 7, is_bot: false },
          forum_topic_created: {},
        },
      },
      { cwd: "/repo" },
    );

    assert.deepEqual(apiCalls, []);

    await routeRuntime.handleUpdate(unboundTopicUpdate("reroute me"), {
      cwd: "/repo",
    });

    const chooser = events.find((event) => event.startsWith("interactive:"));
    assert.match(chooser ?? "", /<b>🚦 Route this message:<\/b>\n\n<i>The choice expires in 60 minutes\.<\/i>/);
    assert.doesNotMatch(chooser ?? "", /<code>active<\/code>/);
  });
});

test("Routing runtime keeps known-command unbound threads open with chooser", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
      threadName: "Axial",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("/status"), {
      cwd: "/repo",
    });

    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    const chooser = events.find((event) => event.startsWith("interactive:"));
    assert.match(chooser ?? "", /<b>🚦 Route <code>\/status<\/code>:<\/b>/);
    assert.doesNotMatch(chooser ?? "", /New thread is not a Pi instance/);
    const options = events.find((event) => event.startsWith("interactive-options:"));
    assert.equal(
      options,
      'interactive-options:{"target":{"chatId":100,"threadId":42},"replyToMessageId":11}',
    );
    const root = events.find((event) => event.startsWith("markup:"));
    assert.match(root ?? "", /reroutemenu:1/);
    assert.match(root ?? "", /rerouterestore:1/);
    const markup = await openRerouteSubmenu(routeRuntime, events);
    assert.match(markup, /"text":"🧵 Axial"/);
    assert.match(markup, /reroute:1:7/);
    assert.deepEqual(apiCalls, [], "a command keeps the tab Telegram named");
  });
});

test("Routing runtime skips stale-epoch unbound thread deletion", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    let epochReads = 0;
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await threadStore.persist();
    const { routeRuntime } = createRouteHarness({
      threadStore,
      getCurrentLeaderEpoch: () => {
        epochReads += 1;
        return epochReads === 1 ? 1 : 2;
      },
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

    assert.deepEqual(apiCalls, [
      {
        method: "sendChatAction",
        body: { chat_id: 100, message_thread_id: 7, action: "typing" },
      },
    ]);
  });
});

test("Routing runtime deletes reserved old leader topics through reconciler", async () => {
  await withTopicStore(async (threadStore) => {
    const apiCalls: unknown[] = [];
    threadStore.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 100, threadId: 7 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    threadStore.reserveThread({
      target: { chatId: 100, threadId: 42 },
      slot: "B",
      reason: "previous-leader",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      expiresAtMs: Date.now() + 60_000,
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async (method, body) => {
        apiCalls.push({ method, body });
        return {} as never;
      },
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate(), { cwd: "/repo" });

    assert.deepEqual(apiCalls, [
      {
        method: "closeForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
      {
        method: "deleteForumTopic",
        body: { chat_id: 100, message_thread_id: 42 },
      },
    ]);
    assert.deepEqual(telegramQueueStore.getQueuedItems(), []);
    assert.equal(
      events.some((event) => event.includes("Previous leader thread")),
      true,
    );
  });
});

test("Routing runtime treats pruned failed topic history as unbound", async () => {
  await withTopicStore(async (threadStore) => {
    threadStore.upsert({
      profileKey: "topic:100:42",
      target: { chatId: 100, threadId: 42 },
      status: "failed",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "C",
      lastError: "previous failure",
    });
    await threadStore.persist();
    const { events, routeRuntime, telegramQueueStore } = createRouteHarness({
      threadStore,
      callApi: async () => ({}) as never,
    });

    await routeRuntime.handleUpdate(unboundTopicUpdate("again"), {
      cwd: "/repo",
    });

    assert.equal(threadStore.getByProfileKey("topic:100:42"), undefined);
    const leaderRecord = threadStore.getByProfileKey("cwd:/repo");
    assert.equal(leaderRecord?.status, "active");
    assert.equal(leaderRecord?.instanceId, "leader-a");
    assert.equal(telegramQueueStore.getQueuedItems().length, 1);
    assert.equal(events.includes("reply:Starting agent in topic C…"), false);
  });
});


for (const name of ["abort", "stop", "next", "continue", "selected_template"] as const) for (const scenario of ["idle", "busy", "unavailable", "missing-cap", "pre-dispatch",
  ...(name === "continue" || name === "selected_template" ? ["queue-ack-lost", "scope-lost"] as const : ["reply-lost"] as const),
  ...(name === "selected_template" ? ["template-drift"] as const : []), ...(name === "stop" ? ["discard-refused", "slow-apply"] as const : [])] as const) {
  test(`Selected follower control registry holds the saved original, completes semantics and uses only restricted recipient replies (${name}/${scenario})`, async () => {
    const prelaunch = scenario === "pre-dispatch", fault = prelaunch ? "idle" : scenario === "slow-apply" ? "busy" : scenario;
    await fixture(async f => {
      f.request.source.updateIds = [100];
      const caller = Journal.createTelegramUpdateJournalStore({ path: `${f.path}.caller`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "abort-caller" }) });
      const targetOptions = { path: `${f.path}.recipient`, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "abort-recipient" }) };
      const queueCommand = name === "continue" || name === "selected_template", templatePath = `${f.path}.held-template.md`;
      writeFileSync(templatePath, "---\ndescription: fixture\n---\nUse $1; $2; $@", "utf8");
      const queuedBinding = queueCommand ? Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => undefined,
        getBotToken: () => "abort-recipient", getBotId: () => undefined, getJournalPath: () => targetOptions.path,
        getQueueRuntimeIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:abort`, sessionGeneration: 1 }),
        withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dirname(f.path), "journals.transaction")) })() : undefined;
      const targetJournal = queuedBinding?.journal ?? Journal.createTelegramUpdateJournalStore(targetOptions), recipientKey = Journal.createTelegramUpdateJournalBindingKey(targetOptions);
      const ctx = { cwd: "/repo" }, generation = "registration", epoch = "epoch", markups: string[] = [], apiRequests: Record<string, unknown>[] = [];
      let current = true, aborts = 0, clears = 0, nextNotices = 0, activeNotices = 0, donorRemovals = 0, recipientRemovals = 0, prepares = 0, getters = 0, defaults = 0, nonce = 0;
      const delivered = Promise.withResolvers<void>(), originalFetch = globalThis.fetch;
      const capabilities = [Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE,
        Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET, Bus.TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
        ...(prelaunch ? [Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND, Bus.TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION] : [])]
        .filter(cap => fault !== "missing-cap" || cap !== Bus.TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET);
      const protocol = Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "held-abort", capabilities });
      const registration = createTelegramBusFollowerRegistrationState(); registration.setRegistered(true, f.request.binding.target, { slot: "A", generation, leaderProtocol: protocol });
      let harness: ReturnType<typeof createRouteHarness> | undefined;
      const sourceWorker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, string>({
        journal: { ...caller, removeCompletedExact(...args) { donorRemovals++; return caller.removeCompletedExact(...args); } },
        getJournalBindingKey: () => f.request.source.journalBindingKey, hasAuthority: () => true,
        getQueueOwnerIdentity: () => ({ instanceId: "leader", processId: process.pid, processBirthId: `${process.pid}:abort-donor`, sessionGeneration: 1 }),
        async defaultHandle(update, _context, execution) { await harness!.routeRuntime.handleUpdate(update as TestUpdate, ctx, execution); } });
      let worker!: Updates.TelegramUpdateWorkerRuntime<typeof ctx>, queuedHarness: ReturnType<typeof createRouteHarness> | undefined;
      const admission = Updates.createTelegramUpdateAdmissionLifecycleRuntime<typeof ctx>({ resolveBinding: () => ({ runtimeKey: "abort", recoveryKey: recipientKey,
        journal: { ...targetJournal, removeCompletedExact(...args) { recipientRemovals++; return targetJournal.removeCompletedExact(...args); },
          completeQueuedExact(...args) { recipientRemovals++; const result = targetJournal.completeQueuedExact(...args);
            if (fault === "queue-ack-lost") throw new Error("Queued native ACK lost"); return result; } } }), createWorker(journal) {
          return worker = Updates.createTelegramUpdateAdmissionWorkerRuntime({ journal, getJournalBindingKey: () => recipientKey, hasAuthority: () => true,
            isContextCurrent: value => value === ctx, getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:abort`, sessionGeneration: 1 }),
            beforeQueueReceiptPublished(receipt, owner, context, current) {
              const scope = queuedHarness?.routeRuntime.prepareHeldQueueReceipt(receipt, owner, context, current);
              if (fault === "scope-lost") throw new Error("Queue scope result lost"); return scope;
            },
            async defaultHandle() { defaults++; assert.fail("A held command cannot enter the ordinary handler"); } }); } });
      if (queueCommand) {
        queuedHarness = createRouteHarness({ instanceId: "old", getAdmissionJournalBinding: () => recipientKey, getSessionGeneration: () => 1,
          getCommands: () => [{ name: "selected-template", source: "prompt", sourceInfo: { path: templatePath } }],
          isContextActive: context => context === ctx && current, isIdle: () => fault !== "busy", dispatchNextQueuedTelegramTurn() {},
          queueAdmission: { getSettlement: () => Updates.createTelegramQueueAdmissionSettlementRuntime(worker), hasPendingQueueMutationForItem: () => false } });
        queuedHarness.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(true);
      }
      const publication = Activity.createTelegramActivityPublicationRuntime();
      const commands = queuedHarness?.routeRuntime ?? Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, typeof ctx>({ getAllowedUserId: () => 7,
        assertExecutionCurrent: Updates.assertTelegramUpdateExecutionCurrent, hasAbortHandler: () => fault === "busy", hasActiveTelegramTurn: () => false,
        clearPendingModelSwitch() {}, abortCurrentTurn() { aborts++; }, setFoldQueuedPromptsIntoHistory() {}, updateStatus() {},
        cancelNextTransitionAnnouncements() {}, clearQueuedTelegramItems() { clears++; if (fault === "discard-refused") throw new Error("Queue discard is unconfirmed"); return 2; },
        hasQueuedTelegramItems: () => fault === "busy", isIdle: () => fault !== "busy",
        requestNextDispatchAnnouncement() { nextNotices++; }, markActiveTurnNextAbortAnnouncement() { activeNotices++; return true; },
        dispatchNextQueuedTelegramTurn() { assert.fail("The empty/blocked queue cannot dispatch through a held command"); },
        beginCommandEffectWork: publication.beginWork, recordRuntimeEvent() { delivered.resolve(); },
        async sendTextReply() { assert.fail("A held follower reply cannot use ordinary follower delivery"); },
      } as unknown as Parameters<typeof Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, typeof ctx>>[0]);
      const targetOwner = createTelegramBusFollowerLiveRebindTarget<typeof ctx>({ instanceId: "old", getContextAuthority: () => ({ executor: f.auth.executor,
        profileBindingKey: "scope", operatorUserId: 7, cwd: "/repo", sessionId: "session", generation: 1, leaderProtocol: protocol }),
        readLiveRebindIntent: () => f.store.listLiveRebindings()[0], topicTargetStore: f.threads, registrationState: registration,
        getWorkspaceAdmission: () => createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.admission`, profileKey: "scope",
          owner: { processId: process.pid, processBirthId: `${process.pid}:abort-target` }, getProcessLiveness: () => "alive" }) });
      const registry = Bus.createTelegramBusFollowerRegistry();
      registry.register({ instanceId: "old", sessionId: "session", registrationGeneration: generation, target: f.request.binding.target, slot: "A", cwd: "/repo",
        profileKey: f.request.owner.profileKey, busSocketPath: Bus.getTelegramBusFollowerSocketPath("old", dirname(f.path)), protocol, pid: process.pid,
        processBirthId: `${process.pid}:abort`, sessionGeneration: 1, connectedAtMs: Date.now() });
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${f.path}.caller-admission`, profileKey: "scope",
        owner: { processId: process.pid, processBirthId: `${process.pid}:abort-caller` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const endpoint = join(dirname(f.path), "held-abort-menu.sock");
      const localOwnership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: "old", getProfileKey: () => "fixture", listFollowers: () => [] });
      const remoteOwnership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => "fixture", listFollowers: registry.list });
      const selectedCaller = createTelegramBusFollowerSelectedMenuCaller({ client: { instanceId: "old", socketPath: endpoint,
        getAuthSecret: () => "secret", getRegistrationGeneration: registration.getGeneration, createRequestId: () => `held-abort-${++nonce}` }, protocolIdentity: protocol,
        recipient: { registrationState: registration, getJournalBindingKey: admission.getJournalBindingKey,
          getProcessIdentity: () => ({ processId: process.pid, processBirthId: `${process.pid}:abort` }),
          getContextAuthority: createTelegramBusFollowerTargetContextGetter({ capability: Bus.TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
            isContextCurrent: value => value === ctx && current, getSessionId: () => "session", getCwd: () => "/repo", getGeneration: () => 1,
            getProfileBindingKey: () => f.request.owner.profileKey, getOperatorUserId: () => 7, getAuthenticatedSecret: () => "secret", getLeaderProtocol: () => protocol,
            getLeaderState: () => ({ kind: "active-elsewhere", lock: { pid: process.pid, instanceId: "leader", leaderEpoch: epoch, busSecret: "secret" } }) }) } });
      const peer = createTelegramBusFollowerLiveRebindRuntime<typeof ctx>({ getAdmission: () => admission, applyTarget: targetOwner,
        observeWork() {
          assert.equal(defaults, 0); assert.equal(aborts, 0); assert.equal(clears, 0);
          assert.equal(apiRequests.length, 0);
          return { sessionBusy: false, targetWork: false, deliveryPending: false, unknown: false };
        }, getCommandOwner(input) {
        getters++;
        const recipient = targetOwner.prepareLiveCommandRecipient({ operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
          sessionId: input.recipientSessionId, sourceUpdateIds: input.updates.map(value => value.update_id), target: input.selectedCommand!.target }, ctx);
        assert.ok(recipient, "The recipient owner accepts the held-command capability");
        return Bindings.createTelegramFollowerSelectedCommandBinding({ ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
          name: input.selectedCommand!.name, target: input.selectedCommand!.target, recipient,
          command: { canPrepareHeldCommand: commands.canPrepareHeldCommand, prepareHeldCommand(...args) { prepares++; return commands.prepareHeldCommand(...args); } }, recordOwnership: localOwnership.recordLocal,
          deliver(effect, assertAuthority) { return selectedCaller({ ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration, effect, assertAuthority }); } });
      } });
      const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath: Bus.getTelegramBusFollowerSocketPath("old", dirname(f.path)), instanceId: "old",
        getAuthSecret: () => "secret", getRegistrationGeneration: () => generation, getRecipientBindingKey: () => "manual:old",
        getLiveRebindJournalBindingKey: () => recipientKey, getSessionId: () => "session", getContext: () => ctx, getLeaderProtocol: () => protocol,
        getLocalProtocol: () => protocol, isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true, isLiveRebindSettleEnabled: () => true,
        isLiveRebindCommandSetEnabled: () => true,
        handleLiveRebindSave: peer.save,
        async handleLiveRebindApply(envelope, context, available) {
          // Exercise a legitimate response slower than the generic one-second local-RPC deadline.
          if (envelope.mode === "apply" && scenario === "slow-apply") await new Promise(resolve => setTimeout(resolve, 1100));
          return peer.apply(envelope, context, available);
        },
        async handleLiveRebindSettle(envelope, context, available) {
          if (envelope.mode === "release" && fault === "template-drift") writeFileSync(templatePath, "Changed template");
          if (envelope.mode === "observe-command") await worker.waitForDrain();
          return peer.settle(envelope, context, available);
        }, durableAdmission: { async admit() { assert.fail("No generic forwarding"); } } });
      const control = Bus.createTelegramBusLiveRebindController({ getFollower: registry.get, localProtocolIdentity: protocol, getAuthSecret: () => "secret",
        createRequestId: () => `abort-${++nonce}` });
      const liveFollower = { getJournalBindingKey: () => recipientKey, run: control, isSelectedCommandAvailable: () => fault !== "unavailable" };
      const selectedDelivery = BusLeader.createTelegramBusSelectedMenuDeliveryHandler({ followerRegistry: registry, protocolIdentity: protocol,
        workspace: { getScopeKey: ledger.getProfileKey, captureAuthority: () => ({ ...f.auth, executor: { ...f.auth.executor, leaderEpoch: epoch }, isCurrent: () => current }),
          getStore: () => f.store, threadStore: f.threads, getJournalBindingKey: () => recipientKey, run: operations.run },
        api: { runtime: createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} }),
          authorize: Bus.createTelegramFollowerApiCallAuthorizer({ isMessageOwned: remoteOwnership.isOwnedByFollower }),
          record(record, assertCurrent) { assertCurrent(); remoteOwnership.recordFollower(record); assertCurrent(); return remoteOwnership.isOwnedByFollower(record); } } });
      const leaderRuntime = BusLeader.createTelegramBusLeaderRuntime({ socketPath: endpoint, followerRegistry: registry, protocolIdentity: protocol, authSecret: "secret",
        selectedMenuDelivery: selectedDelivery, isFollowerProcessAlive: () => true, startPolling() {}, stopPolling() {}, callApi() { assert.fail("No ordinary API fallback"); } });
      globalThis.fetch = async (_url, init) => {
        apiRequests.push(JSON.parse(String(init?.body)));
        if (fault === "reply-lost") throw new Error("Issued abort reply response lost");
        return new Response(JSON.stringify({ ok: true, result: { message_id: 810 } }));
      };
      harness = createRouteHarness({ instanceId: "leader", threadStore: f.threads, getWorkspaceRestoreStore: () => f.store,
        getAdmissionJournalBinding: () => f.request.source.journalBindingKey, getSessionGeneration: () => 1, getCurrentLeaderEpoch: () => epoch, isContextActive: value => value === ctx,
        runWorkspaceOperation: operations.run, hasWorkspaceLiveRebindAuthority: () => true, hasWorkspaceRestoreAuthority: () => false, getLiveThreadTargets: () => [f.request.binding.target],
        workspaceRestoreRecipient: { getSessionId: () => "caller-session", getCwd: () => "/caller", getLeaderIdentity: () => ({ target: { chatId: 7, threadId: 80 }, slot: "B" }), followerRegistry: registry,
          liveFollower },
        async callApi(method, _body, options) {
          if (method === "editForumTopic") return true as never;
          assert.equal(method, "deleteForumTopic"); assert.equal(options?.maxAttempts, 1);
          assert.equal(f.store.listLiveRebindings()[0]?.inputRelease, "held");
          assert.equal(apiRequests.length, 0); assert.equal(aborts, 0); assert.equal(clears, 0);
          return true as never;
        },
        async sendInteractiveMessage(_chat, _text, _mode, markup) { markups.push(JSON.stringify(markup)); return 500; } });
      if (prelaunch) {
        harness.routingDeps.canUsePreDispatchRebind = () => true;
        harness.routingDeps.liveRebindCleanupSchedule = { delaysMs: [10], intervalMs: 60_000, windowMs: 600_000 };
      }
      let clickId = 200;
      const click = async () => {
        const update_id = clickId++;
        caller.appendBatch([{ update_id, callback_query: { id: `abort-${update_id}`, from: { id: 7, is_bot: false }, data: `reroutenew:${markups[0]!.match(/reroutemenu:([a-z0-9]+)/)![1]}:10`,
          message: { message_id: 500, message_thread_id: 42, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } } } }]);
        sourceWorker.signal(); await sourceWorker.waitForDrain();
      };
      try {
        sourceWorker.start("source"); await sourceWorker.waitForDrain();
        caller.appendBatch([{ update_id: 100, message: { message_id: 100, message_thread_id: 42, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
          text: name === "selected_template" ? '/selected_template "quoted argument" tail' : `/${name}` } }]);
        sourceWorker.signal(); await sourceWorker.waitForDrain();
        await admission.onSessionStart(ctx); await worker.waitForDrain(); await receiver.start(); await leaderRuntime.startPolling({});
        assert.equal(markups.length, 1, "The follower /abort original waits behind one chooser");
        const rowsBefore = caller.read().entries;
        await click(); await worker.waitForDrain();
        if (prelaunch) {
          assert.equal(f.store.listLiveRebindings()[0]?.cleanup, "confirmed", JSON.stringify(harness.events));
          assert.ok(["issued", "accepted"].includes(f.store.listLiveRebindings()[0]?.inputRelease ?? ""));
        }
        const refused = fault === "unavailable" || fault === "missing-cap";
        if (refused) {
          assert.deepEqual(caller.read().entries, rowsBefore, "Unsupported recipients refuse before selecting or saving the original");
          assert.deepEqual(f.store.listLiveRebindings(), []); assert.equal(getters, 0); assert.equal(prepares, 0);
          assert.ok(harness.events.some(event => event.includes("Live rebind recipient authority is unavailable")), JSON.stringify(harness.events));
          return;
        }
        if (queueCommand) {
          for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve));
          if (fault === "template-drift") {
            assert.deepEqual(queuedHarness!.telegramQueueStore.getQueuedItems(), []);
            assert.equal(targetJournal.read().entries.find(entry => entry.updateId === 100)?.state, "pending");
            await click(); await worker.waitForDrain();
            assert.equal(donorRemovals, 0); assert.equal(recipientRemovals, 0); assert.equal(prepares, 1); assert.equal(getters, 1); assert.equal(defaults, 0);
            assert.equal(apiRequests.length, 0); assert.equal(f.store.listLiveRebindings()[0]?.phase, "released");
            assert.deepEqual(registration.getTarget(), f.request.target); return;
          }
          const item = queuedHarness!.telegramQueueStore.getQueuedItems()[0]!;
          assert.equal(item.kind, "prompt"); assert.equal(item.queueLane, name === "continue" ? "control" : "default"); assert.deepEqual(item.target, f.request.target);
          assert.equal((item as Queue.PendingTelegramTurn).historyText, name === "continue" ? "continue" : "Use quoted argument; tail; quoted argument tail");
          assert.equal(queuedHarness!.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory(), true, "Selected admission cannot consume fold policy");
          assert.equal(targetJournal.read().entries.find(entry => entry.updateId === 100)?.state, "queued");
          assert.equal(worker.isQueueReceiptCommitted(item.admissionReceipts![0]!), fault !== "scope-lost");
          assert.equal(donorRemovals, 0, "Queue admission cannot remove the donor command"); assert.equal(recipientRemovals, 0);
          if (fault === "idle" || fault === "queue-ack-lost") {
            assert.equal(Updates.createTelegramQueueAdmissionSettlementRuntime(worker).onPromptHandedOff(item, ctx), fault === "idle");
            assert.equal(recipientRemovals, 1);
          }
          await click(); await worker.waitForDrain();
          assert.equal(donorRemovals, fault === "idle" ? 1 : 0, "Only exact queued removal plus the recipient's native observation can authorize donor CAS");
          assert.equal(caller.read().entries.some(entry => entry.updateId === 100), fault !== "idle");
          assert.equal(queuedHarness!.telegramQueueStore.getQueuedItems().length, 1, "Observation cannot enqueue again or edit queue memory");
          assert.equal(prepares, 1); assert.equal(getters, 1); assert.equal(defaults, 0); assert.equal(aborts, 0); assert.equal(clears, 0); assert.equal(apiRequests.length, 0);
          assert.equal(f.store.listLiveRebindings()[0]?.phase, prelaunch ? "finished" : "released"); assert.deepEqual(registration.getTarget(), f.request.target);
          assert.deepEqual(ledger.read().leases, []);
          return;
        }
        if (fault === "discard-refused") {
          assert.equal(clears, 1); assert.equal(aborts, 0); assert.equal(recipientRemovals, 0); assert.equal(donorRemovals, 0);
          assert.equal(defaults, 0); assert.equal(apiRequests.length, 0);
          assert.ok(caller.read().entries.some(entry => entry.updateId === 100));
          assert.ok(targetJournal.read().entries.some(entry => entry.updateId === 100));
          assert.equal(f.store.listLiveRebindings()[0]?.phase, "released"); assert.deepEqual(registration.getTarget(), f.request.target);
          await click(); await worker.waitForDrain();
          assert.equal(clears, 1, "Unknown disposal cannot rerun queue mutation or abort");
          assert.equal(aborts, 0); assert.equal(donorRemovals, 0); assert.equal(recipientRemovals, 0); return;
        }
        const willReply = name !== "next" || fault !== "busy";
        if (willReply) await Promise.race([delivered.promise, new Promise(resolve => setTimeout(resolve, 2000))]);
        for (let i = 0; i < 20 && publication.hasPending(); i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(getters, 1); assert.equal(prepares, 1); assert.equal(defaults, 0);
        assert.equal(aborts, fault === "busy" ? 1 : 0, `Control semantics run exactly once on the recipient: ${JSON.stringify({
          events: harness.events, rebindings: f.store.listLiveRebindings().map(row => ({ phase: row.phase, inputRelease: row.inputRelease })),
          donor: caller.read().entries.map(entry => ({ id: entry.updateId, state: entry.state })),
          recipient: targetJournal.read().entries.map(entry => ({ id: entry.updateId, state: entry.state })),
        })}`);
        assert.equal(clears, name === "stop" ? 1 : 0);
        assert.equal(nextNotices, name === "next" && fault === "busy" ? 1 : 0);
        assert.equal(activeNotices, name === "next" && fault === "busy" ? 1 : 0);
        assert.equal(recipientRemovals, 1, "The saved recipient original is removed by its exact native ACK");
        assert.equal(donorRemovals, 1, "Donor CAS follows semantic completion plus the exact native ACK, even when the reply is lost");
        assert.deepEqual(caller.read().entries, []); assert.equal(targetJournal.read().entries.some(entry => entry.updateId === 100), false);
        assert.equal(f.store.listLiveRebindings()[0]?.phase, prelaunch ? "finished" : "released"); assert.deepEqual(registration.getTarget(), f.request.target);
        assert.equal(apiRequests.length, willReply ? 1 : 0, "Only the command's detached reply, never ordinary or repeated delivery");
        if (willReply) {
          assert.equal(apiRequests[0]!.message_thread_id, 42); assert.equal(apiRequests[0]!.parse_mode, "HTML");
          assert.match(String(apiRequests[0]!.text), name === "next" ? /Queue is empty/ : fault === "busy" ? /Aborted current turn/ : /No active turn/);
          if (name === "stop") assert.match(String(apiRequests[0]!.text), /Cleared 2 queued turns/);
        }
        assert.equal(publication.hasPending(), false); assert.equal(publication.hasUnconfirmed(), fault === "reply-lost");
        const consequence = name === "next" ? "queue dispatch, transition notices" : name === "stop" ? "recipient command effects" : "reply delivery";
        assert.ok(harness.events.some(event => event.includes(prelaunch ? "old-Thread removal confirmed"
          : `Command source disposal confirmed; ${consequence} and old-Thread cleanup are not confirmed`)), JSON.stringify(harness.events));
        await click(); await sourceWorker.waitForDrain(); await new Promise(resolve => setImmediate(resolve));
        assert.equal(aborts, fault === "busy" ? 1 : 0); assert.equal(clears, name === "stop" ? 1 : 0); assert.equal(apiRequests.length, willReply ? 1 : 0); assert.equal(donorRemovals, 1); assert.equal(prepares, 1);
        assert.deepEqual(ledger.read().leases, []);
      } finally {
        globalThis.fetch = originalFetch;
        await leaderRuntime.stopPolling(); await receiver.stop(); await sourceWorker.stop(); await admission.onSessionShutdown();
      }
    }, "follower");
  });
}

for (const direct of [false, true]) for (const threaded of [false, true])
for (const command of ["new", "compact", "quit"] as const) for (const choice of ["yes", "no"] as const)
for (const fault of ["current", "local-before-issue", "registration-refused", "late-ack"] as const) {
  if (fault !== "current" && (direct || !threaded || choice !== "yes")) continue;
test(`Native confirmation uses real UI API adapters without surrendering source custody (${command}, ${choice}, direct=${direct}, Thread=${threaded}, ${fault})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-native-ui-adapter-"));
  const target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) }, ctx = { cwd: "/repo" };
  const journalOptions = { path: join(dir, "journal.json"), botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "ui-adapter" }) };
  const journal = Journal.createTelegramUpdateJournalStore(journalOptions), binding = Journal.createTelegramUpdateJournalBindingKey(journalOptions);
  const previousFetch = globalThis.fetch, calls: { method: string; body: Record<string, unknown> }[] = [], events: string[] = [];
  let effects = 0, schedules = 0;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ method, body }); events.push(method);
    if (fault === "late-ack" && ["answerCallbackQuery", "editMessageText"].includes(method)) harness.deliveryRuntime.shutdown();
    if (["answerCallbackQuery", "editMessageText", "deleteMessage"].includes(method)) {
      assert.ok(journal.read().entries.some(row => row.updateId === 200 || row.updateId === 201), "UI effects retain the current inbound source");
    }
    return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 501 } : true }));
  };
  const restoreHttps = TelegramApi.setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const native = TelegramApi.createTelegramBridgeApiRuntime({ client: TelegramApi.createTelegramApiClient(() => "123:ui-adapter"),
    tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const proxy = BusLeader.createTelegramBusLeaderApiProxy({ call: native.call, callMultipart: native.callMultipart, downloadFile: native.downloadFile });
  const api = createTelegramBusAwareApiRuntime({ directRuntime: native, ownsDirect: () => direct, getDefaultTarget: () => target,
    async callFollowerApi(method, args, localOptions) {
      const nativeFeedback = ["answerCallbackQuery", "editMessageText"].includes(String(args[0]));
      if (nativeFeedback && fault === "local-before-issue") harness.deliveryRuntime.shutdown();
      localOptions?.assertAuthority?.();
      if (nativeFeedback && fault === "registration-refused") throw new Error("Registered caller no longer current");
      const result = await proxy(method, structuredClone(args));
      localOptions?.assertAuthority?.();
      return result;
    } });
  const ui = createTelegramRenderedMessageDeliveryRuntime<Menu.TelegramReplyMarkup>({
    sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
  });
  const actions = Commands.createTelegramSessionActionRuntime({
    async sendUserMessage(text) {
      assert.equal(journal.read().entries.some(row => row.updateId === 200), false);
      events.push("gateway");
      await actions.handleInternalAction(String(text).split("--internal ")[1]!, {
        ui: { notify() { assert.fail(); } }, async newSession() { effects++; events.push("newSession"); return { cancelled: false }; },
      } as unknown as Parameters<typeof actions.handleInternalAction>[1]);
    },
    getQuitContext: () => ({
      abort() { assert.equal(journal.read().entries.some(row => row.updateId === 200), false); events.push("abort"); },
      shutdown() { assert.equal(journal.read().entries.some(row => row.updateId === 200), false); effects++; events.push("shutdown"); },
    }), notifyResult: async () => assert.fail("No successor notice"),
  });
  const harness = createRouteHarness({ instanceTarget: target, sendInteractiveMessage: ui.sendInteractiveMessage,
    editInteractiveMessage: ui.editInteractiveMessage });
  harness.routingDeps.answerCallbackQuery = api.answerCallbackQuery;
  harness.routingDeps.deleteMessage = api.deleteMessage;
  harness.routingDeps.compact = () => { effects++; events.push("compact"); };
  const schedule = (source: unknown, kind: "new" | "quit") => {
    assert.equal(Updates.getTelegramUpdateSourceJournalBinding(source), binding);
    assert.ok(journal.read().entries.some(row => row.updateId === 200));
    assert.equal(actions.scheduleAfterUpdate(200, { ...target, messageId: 501 }, { journalBindingKey: binding, isCurrent: () => true }, kind), true);
    schedules++; events.push("schedule");
  };
  harness.routingDeps.requestNewSession = source => schedule(source, "new");
  harness.routingDeps.requestQuit = source => schedule(source, "quit");
  const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, typeof ctx>({
    journal, getJournalBindingKey: () => binding, hasAuthority: () => true,
    getQueueOwnerIdentity: () => ({ instanceId: "ui-adapter", processId: process.pid, processBirthId: `${process.pid}:ui`, sessionGeneration: 1 }),
    defaultHandle: (update, context, execution) => harness.routeRuntime.handleUpdate(update, context, execution),
    onUpdateCompleted(id, _context, namespace) { if (id === 200) events.push("removed"); actions.onUpdateCompleted(id, namespace); },
  });
  try {
    resetTransportReplyDedup(); worker.start(ctx);
    journal.appendBatch([{ update_id: 100, message: { message_id: 100, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
      text: `/${command}`, ...(threaded ? { message_thread_id: 70 } : {}) } }]);
    worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
    const published = calls.find(call => call.method === "sendMessage");
    assert.ok(published, JSON.stringify(harness.events));
    assert.equal(published.body.message_thread_id, target.threadId);
    const markup = published.body.reply_markup as Menu.TelegramReplyMarkup;
    const data = markup.inline_keyboard[0]![choice === "yes" ? 0 : 1]!.callback_data!;
    const query = { id: "ui-confirm", from: { id: 7, is_bot: false }, data,
      message: { message_id: 501, chat: { id: 7, type: "private" as const }, ...(threaded ? { message_thread_id: 70 } : {}) } };
    journal.appendBatch([{ update_id: 200, callback_query: query }]);
    worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
    if (fault !== "current") {
      assert.equal(effects, 0); assert.equal(schedules, 0);
      assert.ok(journal.read().entries.some(row => row.updateId === 200), "Failed feedback retains original source");
      const uiCalls = calls.filter(call => call.method !== "sendMessage");
      assert.equal(uiCalls.length, fault === "late-ack" ? 1 : 0, "No automatic retry or follow-up lifecycle effect");
      journal.appendBatch([{ update_id: 201, callback_query: { ...query, id: "stale-retry" } }]);
      worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(effects, 0); assert.equal(schedules, 0);
      return;
    }
    assert.equal(effects, choice === "yes" ? 1 : 0, JSON.stringify({ events, routing: harness.events }));
    assert.equal(schedules, choice === "yes" && command !== "compact" ? 1 : 0);
    assert.ok(calls.some(call => call.method === "answerCallbackQuery"));
    assert.ok(calls.some(call => call.method === (command === "new" && choice === "yes" ? "deleteMessage" : "editMessageText")));
    if (schedules) assert.ok(events.indexOf("removed") > events.indexOf("schedule"));
    if (command === "new" && choice === "yes") assert.ok(events.indexOf("gateway") > events.indexOf("removed"));
    if (command === "quit" && choice === "yes") assert.ok(events.indexOf("abort") > events.indexOf("removed"));
    journal.appendBatch([{ update_id: 201, callback_query: { ...query, id: "duplicate" } }]);
    worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(effects, choice === "yes" ? 1 : 0, "Consumed nonce cannot repeat an operation");
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally {
    harness.deliveryRuntime.shutdown(); await worker.stop(); restoreHttps(); globalThis.fetch = previousFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
}

for (const targeted of [false, true]) for (const loseView of [false, true]) {
test(`Native new confirmation preserves exact durable source before its gateway (${targeted ? "Thread target" : "Classic"}, view-loss=${loseView})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-native-confirmation-"));
  const ctx = { cwd: "/repo" }, target = { chatId: 7, ...(targeted ? { threadId: 70 } : {}) };
  const options = { path: join(dir, "journal.json"), botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "confirmation-fixture" }) };
  const journal = Journal.createTelegramUpdateJournalStore(options), binding = Journal.createTelegramUpdateJournalBindingKey(options);
  const events: string[] = [];
  const deleteEntered = Promise.withResolvers<void>(), releaseDelete = Promise.withResolvers<void>();
  let markup: Menu.TelegramReplyMarkup | undefined, scheduled = 0, replacements = 0;
  const commandContext = {
    ui: { notify() { assert.fail("The armed gateway must not become a manual command"); } },
    async newSession() { assert.equal(journal.read().entries.some(row => row.updateId === 200), false); replacements++; events.push("new-session"); return { cancelled: false }; },
  } as unknown as Parameters<ReturnType<typeof Commands.createTelegramSessionActionRuntime>["handleInternalAction"]>[1];
  const actions = Commands.createTelegramSessionActionRuntime({
    async sendUserMessage(text, sendOptions) {
      assert.match(String(text), /^\/telegram-connect --internal new [a-f0-9-]+$/u);
      assert.deepEqual(sendOptions, { expandPromptTemplates: true });
      assert.equal(journal.read().entries.some(row => row.updateId === 200), false);
      events.push("gateway");
      await actions.handleInternalAction(String(text).split("--internal ")[1]!, commandContext);
    },
    notifyResult: async () => assert.fail("A fresh successful session reports through successor settlement"),
  });
  const harness = createRouteHarness({
    async sendInteractiveMessage(chatId, html, _mode, keyboard, sendOptions) {
      sendOptions?.assertAuthority?.();
      assert.equal(chatId, 7);
      assert.equal(html, "<b>Start a new session?</b>");
      assert.deepEqual(sendOptions?.target, target);
      markup = keyboard;
      return 501;
    },
  });
  harness.routingDeps.answerCallbackQuery = async () => { events.push("ack"); };
  harness.routingDeps.deleteMessage = async (chatId, messageId, callOptions) => {
    assert.deepEqual([chatId, messageId], [7, 501]);
    assert.ok(journal.read().entries.some(row => row.updateId === 200));
    deleteEntered.resolve();
    if (loseView) await releaseDelete.promise;
    callOptions?.assertAuthority?.();
    events.push("delete");
  };
  harness.routingDeps.requestNewSession = source => {
    assert.equal(Updates.getTelegramUpdateExecutionFence(source)?.updateId, 200);
    const original = journal.read().entries.find(row => row.updateId === 200)!.update.callback_query;
    const observed = JSON.parse(JSON.stringify(source));
    assert.equal(observed.pi_telegram_source_update_id, 200);
    delete observed.pi_telegram_source_update_id;
    delete observed.message.pi_telegram_source_update_id;
    assert.deepEqual(observed, original, "Only existing local source hints may differ; native command data stays unchanged");
    assert.equal(Updates.getTelegramUpdateSourceJournalBinding(source), binding);
    assert.equal(actions.scheduleAfterUpdate(200, { ...target, messageId: 501 }, { journalBindingKey: binding, isCurrent: () => true }), true);
    scheduled++; events.push("schedule");
  };
  const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, typeof ctx>({
    journal, getJournalBindingKey: () => binding, hasAuthority: () => true,
    getQueueOwnerIdentity: () => ({ instanceId: "confirmation", processId: process.pid,
      processBirthId: `${process.pid}:confirmation`, sessionGeneration: 1 }),
    defaultHandle: (update, context, execution) => harness.routeRuntime.handleUpdate(update, context, execution),
    onUpdateCompleted(updateId, _context, sourceBinding) {
      if (updateId === 200) {
        assert.equal(journal.read().entries.some(row => row.updateId === updateId), false);
        events.push("removed");
      }
      actions.onUpdateCompleted(updateId, sourceBinding);
    },
  });
  try {
    worker.start(ctx);
    journal.appendBatch([{ update_id: 100, message: { message_id: 100, chat: { id: 7, type: "private" },
      from: { id: 7, is_bot: false }, text: "/new", ...(targeted ? { message_thread_id: 70 } : {}) } }]);
    worker.signal(); await worker.waitForDrain();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(scheduled, 0);
    const data = markup!.inline_keyboard[0]![0]!.callback_data!;
    assert.match(data, /^tgconfirm:[a-f0-9]{32}:yes$/u);
    const query = { id: "new-confirm", from: { id: 7, is_bot: false }, data,
      message: { message_id: 501, chat: { id: 7, type: "private" as const }, ...(targeted ? { message_thread_id: 70 } : {}) } };
    journal.appendBatch([{ update_id: 200, callback_query: query }]);
    worker.signal();
    if (loseView) {
      await deleteEntered.promise;
      harness.deliveryRuntime.shutdown();
      releaseDelete.resolve();
    }
    await worker.waitForDrain();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (loseView) {
      assert.deepEqual(events, ["ack"]);
      assert.equal(scheduled, 0); assert.equal(replacements, 0);
      assert.equal(actions.hasPending(), false);
      return;
    }
    assert.deepEqual(events, ["ack", "delete", "schedule", "removed", "gateway", "new-session"], JSON.stringify({ routing: harness.events, journal: journal.read().entries }));
    assert.equal(scheduled, 1); assert.equal(replacements, 1);
    journal.appendBatch([{ update_id: 201, callback_query: { ...query, id: "duplicate" } }]);
    worker.signal(); await worker.waitForDrain();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(scheduled, 1); assert.equal(replacements, 1);
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally {
    releaseDelete.resolve();
    harness.deliveryRuntime.shutdown();
    await worker.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
}

for (const threaded of [false, true]) for (const choice of ["yes", "no"] as const) {
test(`Native quit handles busy instances only after exact source removal (Thread=${threaded}, ${choice})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-native-quit-"));
  const ctx = { cwd: "/repo" }, target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) };
  const options = { path: join(dir, "journal.json"), botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "quit-fixture" }) };
  const journal = Journal.createTelegramUpdateJournalStore(options), binding = Journal.createTelegramUpdateJournalBindingKey(options);
  const events: string[] = [];
  let markup: Menu.TelegramReplyMarkup | undefined, scheduled = 0;
  const actions = Commands.createTelegramSessionActionRuntime({
    sendUserMessage: () => assert.fail("Busy quit must not wait for another Pi command or model turn"),
    notifyResult: async () => assert.fail("Quit has no replacement successor"),
    prepareReplacement: async () => assert.fail("Quit cannot publish replacement handoff"),
    getQuitContext: () => ({
      abort() { assert.equal(actions.isQuitting(), true); assert.equal(journal.read().entries.some(row => row.updateId === 200), false); events.push("abort"); },
      shutdown() { assert.equal(journal.read().entries.some(row => row.updateId === 200), false); events.push("shutdown"); },
    }),
  });
  const harness = createRouteHarness({
    instanceTarget: target,
    async sendInteractiveMessage(_chat, html, _mode, keyboard, sendOptions) {
      sendOptions?.assertAuthority?.();
      assert.equal(html, "<b>Quit this Pi instance?</b>");
      assert.deepEqual(sendOptions?.target, target);
      assert.deepEqual(keyboard!.inline_keyboard[0]!.map(button => button.text), ["🚪 Yes, quit", "❌ No"]);
      markup = keyboard; return 501;
    },
  });
  harness.routingDeps.isIdle = () => false;
  harness.routingDeps.hasPendingMessages = () => true;
  harness.routingDeps.editInteractiveMessage = async (_chat, _message, html, _mode, keyboard, callOptions) => {
    callOptions?.assertAuthority?.();
    assert.equal(html, choice === "yes" ? "<b>🚪 Quit requested.</b>" : "<b>🚫 Quit cancelled.</b>");
    assert.deepEqual(keyboard, { inline_keyboard: [] });
    assert.ok(journal.read().entries.some(row => row.updateId === 200));
    events.push("feedback");
  };
  harness.routingDeps.answerCallbackQuery = async () => { events.push("ack"); };
  harness.routingDeps.requestQuit = source => {
    assert.equal(Updates.getTelegramUpdateExecutionFence(source)?.updateId, 200);
    assert.equal(Updates.getTelegramUpdateSourceJournalBinding(source), binding);
    assert.ok(journal.read().entries.some(row => row.updateId === 200));
    assert.equal(actions.scheduleAfterUpdate(200, { ...target, messageId: 501 }, { journalBindingKey: binding, isCurrent: () => true }, "quit"), true);
    scheduled++; events.push("schedule");
  };
  const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, typeof ctx>({
    journal, getJournalBindingKey: () => binding, hasAuthority: () => true,
    getQueueOwnerIdentity: () => ({ instanceId: "quit", processId: process.pid, processBirthId: `${process.pid}:quit`, sessionGeneration: 1 }),
    defaultHandle: (update, context, execution) => harness.routeRuntime.handleUpdate(update, context, execution),
    onUpdateCompleted(updateId, _context, sourceBinding) {
      if (updateId === 200) { assert.equal(journal.read().entries.some(row => row.updateId === 200), false); events.push("removed"); }
      actions.onUpdateCompleted(updateId, sourceBinding);
    },
  });
  try {
    worker.start(ctx);
    journal.appendBatch([{ update_id: 100, message: { message_id: 100, chat: { id: 7, type: "private" },
      from: { id: 7, is_bot: false }, text: "/quit", ...(threaded ? { message_thread_id: 70 } : {}) } }]);
    worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
    const data = markup!.inline_keyboard[0]![choice === "yes" ? 0 : 1]!.callback_data!;
    assert.match(data, /^tgconfirm:[a-f0-9]{32}:(yes|no)$/u);
    const query = { id: "quit-confirm", from: { id: 7, is_bot: false }, data,
      message: { message_id: 501, chat: { id: 7, type: "private" as const }, ...(threaded ? { message_thread_id: 70 } : {}) } };
    journal.appendBatch([{ update_id: 199, callback_query: { ...query, id: "foreign-user", from: { id: 8, is_bot: false } } }]);
    worker.signal(); await worker.waitForDrain();
    assert.equal(scheduled, 0); assert.deepEqual(events, []);
    journal.appendBatch([{ update_id: 200, callback_query: query }]);
    worker.signal(); await worker.waitForDrain(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, choice === "yes" ? ["feedback", "ack", "schedule", "removed", "abort", "shutdown"] : ["feedback", "ack", "removed"]);
    assert.equal(scheduled, choice === "yes" ? 1 : 0);
    journal.appendBatch([{ update_id: 201, callback_query: { ...query, id: "duplicate" } },
      { update_id: 202, callback_query: { ...query, id: "unbound-legacy", data: "quit:confirm" } }]);
    worker.signal(); await worker.waitForDrain();
    assert.equal(events.filter(event => event === "shutdown").length, choice === "yes" ? 1 : 0);
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally { harness.deliveryRuntime.shutdown(); await worker.stop(); await rm(dir, { recursive: true, force: true }); }
});
}

test("Quit refuses a source outside the current instance instead of retargeting its dialog", async () => {
  let sent = 0, requested = 0;
  const harness = createRouteHarness({ instanceTarget: { chatId: 7, threadId: 70 },
    sendInteractiveMessage: async () => { sent++; return 501; } });
  harness.routingDeps.requestQuit = () => { requested++; };
  await harness.routeRuntime.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 7, type: "private" },
    from: { id: 7, is_bot: false }, text: "/quit", message_thread_id: 71 } }, { cwd: "/repo" });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sent, 0); assert.equal(requested, 0);
});

test("Native compact confirmation rechecks busy state and a denied choice cannot be replayed", async () => {
  let busy = false, compactions = 0, markup: Menu.TelegramReplyMarkup | undefined;
  const harness = createRouteHarness({
    isIdle: () => !busy,
    async sendInteractiveMessage(_chat, _text, _mode, keyboard, options) { options?.assertAuthority?.(); markup = keyboard; return 501; },
  });
  harness.routingDeps.compact = () => { compactions++; };
  await harness.routeRuntime.handleUpdate({ message: { message_id: 100, chat: { id: 7, type: "private" },
    from: { id: 7, is_bot: false }, text: "/compact" } }, { cwd: "/repo" });
  await new Promise<void>(resolve => setImmediate(resolve));
  const data = markup!.inline_keyboard[0]![0]!.callback_data!;
  const query = { id: "compact", from: { id: 7, is_bot: false }, data,
    message: { message_id: 501, chat: { id: 7, type: "private" as const } } };
  busy = true;
  await harness.routeRuntime.handleUpdate({ callback_query: query }, { cwd: "/repo" });
  assert.equal(compactions, 0);
  assert.ok(harness.events.some(event => event.includes("Cannot compact while Pi or the Telegram queue is busy")), harness.events.join("\n"));
  busy = false;
  await harness.routeRuntime.handleUpdate({ callback_query: { ...query, id: "late" } }, { cwd: "/repo" });
  assert.equal(compactions, 0);
  assert.ok(harness.events.includes("answer:Confirmation expired"));
});

for (const threaded of [false, true]) {
test(`Routing Delivery Choice consumes only its exact answer, not a native command or model prompt (Thread=${threaded})`, async () => {
  const target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) };
  const runtime = Delivery.createTelegramBridgeDeliveryRuntime({
    generation: "choice-routing", getProfileName: () => "default",
    getTargetPolicyView: () => ({ canDeliver: true, ownsDirect: true, allowedChatId: 7,
      ...(threaded ? { leaderTarget: { chatId: 7, threadId: 70 } } : {}) }),
    getActiveTurnTarget: () => undefined,
    api: { async sendMessage(_body, options) { options?.assertAuthority?.(); return { message_id: 501 }; },
      async editMessageText(_body, options) { options?.assertAuthority?.(); return "edited"; },
      async deleteMessage() {}, async sendChatAction() { return true; } },
    recordOwnership() {},
  });
  const harness = createRouteHarness({ deliveryRuntime: runtime }), unbind = Delivery.bindTelegramDeliveryRuntime(runtime);
  harness.routingDeps.requestNewSession = () => assert.fail("A choice ID is not a native execution grant");
  harness.routingDeps.requestQuit = () => assert.fail("A choice ID cannot quit");
  harness.routingDeps.compact = () => assert.fail("A choice ID cannot compact");
  try {
    const request = { owner: "@llblab/pi-telegram", scope: { kind: "instance" as const },
      question: "Choose?", choices: [{ id: "quit:confirm", label: "Quit-looking value" }, { id: "disabled", label: "Unavailable", disabled: true }],
      cancelLabel: "❌ Cancel", timeoutMs: 60_000, signal: new AbortController().signal,
      confirmedData: "new:confirm", cancelledData: "quit:confirm" };
    const opened = await Delivery.openTelegramChoice(request);
    assert.ok(opened.ok);
    const click = (actor: number, value = "0", messageId = 501, clickTarget = target) =>
      harness.routeRuntime.handleUpdate({ callback_query: { id: "choice", from: { id: actor, is_bot: false },
        data: `tgchoice:${opened.handle.id}:${value}`,
        message: { message_id: messageId, chat: { id: clickTarget.chatId, type: "private" }, ...(clickTarget.threadId !== undefined ? { message_thread_id: clickTarget.threadId } : {}) } } }, { cwd: "/repo" });
    await click(8); await click(7, "0", 502); await click(7, "1");
    assert.equal(runtime.hasPendingTarget!(target), true);
    await click(7);
    assert.deepEqual(await opened.handle.result, { status: "selected", choiceId: "quit:confirm" });
    await click(7);
    await click(7, "garbage");
    assert.ok(harness.events.includes("answer:Selected"), harness.events.join("\n"));
    assert.equal(harness.events.filter(event => event === "answer:Choice expired").length, 4);
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
    unbind();
    await click(7);
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally { unbind(); runtime.shutdown(); }
});
}

for (const threaded of [false, true])
test(`Routing Task View requests producer cancellation without global abort, commands or model admission (Thread=${threaded})`, async t => {
  const target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) };
  const runtime = Delivery.createTelegramBridgeDeliveryRuntime({ generation: "task-routing", getProfileName: () => "default",
    getTargetPolicyView: () => ({ canDeliver: true, ownsDirect: true, allowedChatId: 7, ...(threaded ? { leaderTarget: target } : {}) }),
    getActiveTurnTarget: () => undefined,
    api: { async sendMessage(_body, options) { options?.assertAuthority?.(); return { message_id: 501 }; },
      async editMessageText(_body, options) { options?.assertAuthority?.(); return "edited"; }, async deleteMessage() {}, async sendChatAction() { return true; } },
    recordOwnership() {},
  });
  const harness = createRouteHarness({ deliveryRuntime: runtime }), unbind = Delivery.bindTelegramDeliveryRuntime(runtime);
  t.mock.method(harness.bridgeRuntime.abort, "abortTurn", () => assert.fail("Task View cannot invoke global Pi abort"));
  harness.routingDeps.requestNewSession = () => assert.fail("Task View is not a new-session grant");
  harness.routingDeps.requestQuit = () => assert.fail("Task View cannot quit");
  try {
    const opened = await Delivery.openTelegramTaskView({ owner: "@test/export", scope: { kind: "instance" }, title: "Export",
      state: { status: "running", text: "Working" }, cancellable: true, timeoutMs: 60_000, signal: new AbortController().signal });
    assert.ok(opened.ok);
    const click = (messageId = 501, data = `tgtask:${opened.handle.id}:cancel`) => harness.routeRuntime.handleUpdate({ callback_query: {
      id: "task", from: { id: 7, is_bot: false }, data,
      message: { message_id: messageId, chat: { id: 7, type: "private" }, ...(threaded ? { message_thread_id: 70 } : {}) },
    } }, { cwd: "/repo" });
    await click(502); await click();
    assert.deepEqual(await opened.handle.cancellation, { status: "requested" });
    assert.ok(harness.events.includes("answer:Cancellation requested"), harness.events.join("\n"));
    assert.equal(runtime.hasPendingTarget!(target), true, "A cancellation request does not finish the producer's task");
    await click(); await click(501, "tgtask:malformed");
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
    assert.equal((await opened.handle.update({ status: "cancelled", text: "Producer acknowledged cancellation" })).ok, true);
    assert.deepEqual(await opened.handle.result, { status: "cancelled" });
    unbind(); await click(); assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally { unbind(); runtime.shutdown(); }
});

for (const threaded of [false, true])
test(`Routing Attachment controls cancel only their question and reserve stale namespaces (Thread=${threaded})`, async t => {
  const target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) };
  const runtime = Delivery.createTelegramDeliveryRuntime({ generation: "attachment-routing",
    getInstanceTarget: () => target, getActiveTurnTarget: () => target, getAggregateTarget: () => target,
    isExplicitTargetAuthorized: candidate => candidate.chatId === 7 && candidate.threadId === target.threadId,
    getConfirmationAuthority: () => ({ profile: "default", operatorId: 7 }), getAttachmentReceiverBotId: () => 99,
    renderView: view => [{ text: view.text, parseMode: view.parseMode ?? "plain" }],
    publishAttachmentQuestion: async (_target, _chunk, options) => { options.assertAuthority?.(); return 501; },
    sendChunk: async () => assert.fail("Private question cannot use ordinary publication"),
    editChunk: async (_target, _id, _chunk, options) => { options.assertAuthority?.(); }, async deleteMessage() {}, async sendChatAction() {} });
  const harness = createRouteHarness({ deliveryRuntime: runtime }), unbind = Delivery.bindTelegramDeliveryRuntime(runtime);
  t.mock.method(harness.bridgeRuntime.abort, "abortTurn", () => assert.fail("Attachment cancellation cannot abort Pi"));
  harness.routingDeps.requestNewSession = () => assert.fail("Attachment cancellation cannot replace a session");
  harness.routingDeps.requestQuit = () => assert.fail("Attachment cancellation cannot quit");
  try {
    const opened = await runtime.openAttachmentQuestion!({ owner: "@test/file", scope: { kind: "instance" }, question: "Send report?",
      cancelLabel: "❌ Cancel", timeoutMs: 60_000, signal: new AbortController().signal }); assert.ok(opened.ok);
    const click = (messageId = 501, data = `tgattach:${opened.handle.id}:cancel`) => harness.routeRuntime.handleUpdate({ callback_query: {
      id: "attachment", from: { id: 7, is_bot: false }, data, message: { message_id: messageId, chat: { id: 7, type: "private" },
        ...(threaded ? { message_thread_id: 70 } : {}) } } }, { cwd: "/repo" });
    await click(502); await click(); assert.deepEqual(await opened.handle.result, { status: "cancelled" });
    assert.ok(harness.events.includes("answer:Cancelled"), harness.events.join("\n"));
    await click(); await click(501, "tgattach:malformed"); unbind(); await click();
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally { unbind(); runtime.shutdown(); }
});

async function localPrivateTextRouteFixture(threaded: boolean, fault = "") {
  const target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) }, registry = Bus.createTelegramBusFollowerRegistry();
  const ownership = Ownership.createTelegramBusMessageOwnershipRuntime({ instanceId: "leader-a", getProfileKey: () => "default", listFollowers: registry.list });
  let botId = 99;
  const scope = { current: true, onSourceRead: undefined as (() => void) | undefined };
  const runtime = Delivery.createTelegramBridgeDeliveryRuntime({ generation: "local-private-reply", getProfileName: () => "default",
    getTextInputReceiverBotId: () => 99, getTargetPolicyView: () => ({ canDeliver: true, ownsDirect: true, allowedChatId: 7,
      ...(threaded ? { leaderTarget: target } : {}) }), getActiveTurnTarget: () => undefined,
    captureInputPublication: ownership.captureLocalPublication, recordOwnership() { assert.fail("Private publication is not ordinary metadata"); },
    api: { async sendMessage(_body, options) { options?.assertAuthority?.(); return { message_id: 501 }; },
      async editMessageText(_body, options) { options?.assertAuthority?.(); return "edited"; }, async deleteMessage() {}, async sendChatAction() { return true; } } });
  const harness = createRouteHarness({ deliveryRuntime: runtime,
    downloadFile: async () => { assert.fail("SDK text replies never download or transcribe media"); }, privateDeliveryReplies: {
    getBotId: () => botId,
    getOriginalOwnership(chatId, messageId) { const original = ownership.store.getOriginal(chatId, messageId);
      if (fault === "bot-changed") botId = 100;
      if (fault === "source-ended") { scope.current = false; scope.onSourceRead?.(); } return original; },
    captureOriginalOwnership(chatId, messageId) { const captured = ownership.captureOriginalForwardOwnership(chatId, messageId);
      if (fault === "origin-lost") ownership.store.clear(); return captured; },
  }, getMessageOwnership() { assert.fail("Known SDK replies never use replacement ownership"); },
    foreignOwnedUpdateForwarder: { async forwardMessage() { assert.fail("Private foreign forwarding is not enabled"); },
      async forwardEditedMessage() { assert.fail("Private edits never enter ordinary foreign forwarding"); },
      async forwardCallback() { assert.fail("Private input cannot fall into callback forwarding"); },
      async forwardReaction() { assert.fail("Private input cannot fall into reaction forwarding"); } } });
  harness.routingDeps.requestQuit = () => assert.fail("SDK text cannot quit");
  harness.routingDeps.requestNewSession = () => assert.fail("SDK text cannot replace the session");
  harness.routingDeps.compact = () => assert.fail("SDK text cannot compact");
  const unbind = Delivery.bindTelegramDeliveryRuntime(runtime), controller = new AbortController();
  const opened = await runtime.openTextInput!({ owner: "@test/private", scope: { kind: "instance" }, question: "Title?",
    cancelLabel: "❌ Cancel", timeoutMs: 60_000, signal: controller.signal });
  assert.ok(opened.ok);
  const reply = (requestId = opened.handle.id) => ({ message_id: 602, chat: { id: 7, type: "private" as const },
    from: { id: 7, is_bot: false }, ...(threaded ? { message_thread_id: 70 } : {}), text: "/quit",
    reply_to_message: { message_id: 501, chat: { id: 7, type: "private" as const }, from: { id: 99, is_bot: true },
      ...(threaded ? { message_thread_id: 70 } : {}), reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tginput:${requestId}:cancel` }]] } } });
  return { ...harness, runtime, ownership, registry, controller, opened, reply, scope,
    dispose() { unbind(); runtime.shutdown(); } };
}

for (const threaded of [false, true]) for (const mode of ["local", "foreign", "sparse", "malformed", "invalid-reply-id", "missing-marker", "no-original", "media", "edited", "poisoned", "captured-callables", "captured-fence"] as const) {
  test(`Private reply evidence classifier does not collect or execute (Thread=${threaded}, ${mode})`, async () => {
    const f = await localPrivateTextRouteFixture(threaded), message = f.reply();
    let accepted = 0, settled = false, sourceCurrent = true;
    const collector = f.runtime.acceptTextInputReply!;
    f.runtime.acceptTextInputReply = (...args) => { accepted++; return collector(...args); };
    void f.opened.handle.result.then(() => { settled = true; });
    let replaceFence: (() => void) | undefined;
    const ports: Routing.TelegramPrivateDeliveryReplyPorts = { getBotId: () => 99,
      getOriginalOwnership: f.ownership.store.getOriginal, captureOriginalOwnership(chatId, messageId) {
        const original = f.ownership.captureOriginalForwardOwnership(chatId, messageId);
        if (!original || mode !== "captured-fence") return original;
        const evidence = { ...original };
        replaceFence = () => { evidence.assertCurrent = () => {}; };
        return evidence;
      } };
    const classify = Routing.createTelegramPrivateTextReplyClassifier(ports, () => { replaceFence?.(); return "leader-a"; });
    if (mode === "foreign") {
      f.ownership.store.clear();
      const peer = { instanceId: "foreign", connectedAtMs: 1, profileKey: "B", registrationGeneration: "g1", sessionId: "B-session",
        sessionGeneration: 1, pid: 101, processBirthId: "101:birth", cwd: "/B", busSocketPath: "/B/socket",
        protocol: Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }),
        ...(threaded ? { target: { chatId: 7, threadId: 70 } } : {}) };
      f.registry.register(peer); f.ownership.captureFollowerPublication(peer, { chatId: 7, ...(threaded ? { threadId: 70 } : {}) })(501);
    }
    if (mode === "sparse") message.reply_to_message.reply_markup.inline_keyboard[0]!.length = 2;
    if (mode === "malformed") message.reply_to_message.reply_markup.inline_keyboard[0]![0]!.callback_data = "tginput:malformed";
    if (mode === "invalid-reply-id") message.reply_to_message.message_id = 0;
    if (mode === "missing-marker") Object.assign(message.reply_to_message, { reply_markup: undefined });
    if (mode === "no-original") f.ownership.store.clear();
    if (mode === "media") Object.assign(message, { photo: [{ file_id: "private" }] });
    if (mode === "edited") Object.assign(message, { edit_date: 1 });
    if (mode === "captured-callables") {
      ports.getBotId = () => assert.fail("Classifier must retain the captured bot getter");
      ports.getOriginalOwnership = () => assert.fail("Classifier must retain the original lookup");
      ports.captureOriginalOwnership = () => assert.fail("Classifier must retain the original capture");
    }
    try {
      const assertSource = () => { if (!sourceCurrent) throw new Error("Source ended"); };
      const result = classify(message, assertSource);
      assert.equal(result.kind, mode === "foreign" ? "foreign" : ["sparse", "malformed", "invalid-reply-id", "missing-marker", "no-original"].includes(mode) ? "unavailable" : "local");
      if (result.kind === "foreign") {
        result.assertCurrent();
        assert.equal(result.destination.receiver.bindingKey, "B");
        assert.equal(result.destination.publicationMessageId, 501);
        assert.equal(result.destination.requestNonce, f.opened.handle.id);
        const originalPeer = f.registry.list().find(peer => peer.instanceId === "foreign")!;
        f.registry.remove("foreign");
        assert.throws(result.assertCurrent, /unavailable/);
        f.registry.register(originalPeer);
        assert.throws(result.assertCurrent, /unavailable/, "Restoring registry evidence cannot unpoison an original fence");
      }
      if (result.kind === "local") {
        result.assertCurrent();
        if (mode === "poisoned") { sourceCurrent = false; assert.throws(result.assertCurrent, /Source ended/); }
        f.ownership.store.clear();
        assert.throws(result.assertCurrent, /unavailable|Source ended/);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(accepted, 0); assert.equal(settled, false);
      assert.deepEqual(f.telegramQueueStore.getQueuedItems(), []);
      assert.ok(!f.events.some(event => event.startsWith("user:")));
    } finally { f.dispose(); }
  });
}

for (const foreign of [false, true]) for (const loss of ["bot", "instance", "source", "reentry", "late-reentry"] as const)
test(`Private Text reply authority cannot revive after observed loss or caught reentry (foreign=${foreign}, ${loss})`, async () => {
  const f = await localPrivateTextRouteFixture(false), message = f.reply();
  let botId = 99, instanceId = "leader-a", sourceCurrent = true, reenter: (() => void) | undefined, instanceReadsUntilReentry = 0;
  const runNested = () => { const nested = reenter; reenter = undefined; nested?.(); };
  let collected = false;
  void f.opened.handle.result.then(() => { collected = true; });
  if (foreign) {
    f.ownership.store.clear();
    const peer = { instanceId: "foreign", connectedAtMs: 1, profileKey: "B", registrationGeneration: "g1", sessionId: "B-session",
      sessionGeneration: 1, pid: 101, processBirthId: "101:birth", cwd: "/B", busSocketPath: "/B/socket",
      protocol: Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }) };
    f.registry.register(peer); f.ownership.captureFollowerPublication(peer, { chatId: 7 })(501);
  }
  const classify = Routing.createTelegramPrivateTextReplyClassifier({ getBotId: () => botId,
    getOriginalOwnership: f.ownership.store.getOriginal, captureOriginalOwnership: f.ownership.captureOriginalForwardOwnership }, () => {
      if (instanceReadsUntilReentry > 0 && --instanceReadsUntilReentry === 0) runNested();
      return instanceId;
    });
  const sourceFailure = new Error("Private Text source ended");
  try {
    const selection = classify(message, () => {
      if (!sourceCurrent) throw sourceFailure;
      if (loss === "reentry") runNested();
    });
    assert.equal(selection.kind, foreign ? "foreign" : "local");
    assert.ok(selection.kind === "foreign" || selection.kind === "local");
    const { assertCurrent } = selection;
    assertCurrent();
    if (loss === "bot") botId = 100;
    if (loss === "instance") instanceId = "replacement";
    if (loss === "source") sourceCurrent = false;
    if (loss === "reentry" || loss === "late-reentry") {
      reenter = () => { try { assertCurrent(); } catch { /* Caught nested refusal must still poison the outer observation. */ } };
      if (loss === "late-reentry") instanceReadsUntilReentry = 2;
    }
    assert.throws(assertCurrent, loss === "source" ? error => error === sourceFailure : /unavailable/);
    botId = 99; instanceId = "leader-a"; sourceCurrent = true;
    assert.throws(assertCurrent, /unavailable/, "Restored values cannot renew the captured guard");
    // New classification is a separate observation, not renewal of the spent guard.
    const fresh = classify(message, () => {});
    assert.ok(fresh.kind === "foreign" || fresh.kind === "local"); fresh.assertCurrent();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(collected, false);
    assert.equal(f.runtime.hasPendingTarget!({ chatId: 7 }), true);
    assert.deepEqual(f.telegramQueueStore.getQueuedItems(), []);
  } finally { f.dispose(); }
});

for (const threaded of [false, true]) for (const mode of ["submit", "wrong-nonce", "edited", "media", "terminal", "no-original", "missing-marker", "old-binding", "unbound", "malformed-marker", "origin-lost", "bot-changed", "foreign"] as const) {
test(`Known SDK local reply is private before ordinary routing (Thread=${threaded}, ${mode})`, async () => {
  const f = await localPrivateTextRouteFixture(threaded, mode);
  let settled = false; void f.opened.handle.result.then(() => { settled = true; });
  const message = f.reply(mode === "wrong-nonce" ? "f".repeat(32) : f.opened.handle.id);
  if (mode === "media") Object.assign(message, { text: undefined, caption: "private caption", photo: [{ file_id: "private-photo", file_unique_id: "file", width: 1, height: 1 }] });
  if (mode === "terminal") f.controller.abort();
  if (mode === "no-original") f.ownership.store.clear();
  if (mode === "missing-marker") Object.assign(message.reply_to_message, { reply_markup: undefined });
  if (mode === "malformed-marker") message.reply_to_message.reply_markup.inline_keyboard[0]![0]!.callback_data = "tginput:malformed";
  if (mode === "old-binding") { delete f.runtime.acceptTextInputReply; f.runtime.acceptTextInput = () => { assert.fail("An old collector cannot ignore exact request identity"); }; }
  if (mode === "unbound") Delivery.clearTelegramDeliveryRuntime();
  if (mode === "foreign") {
    f.ownership.store.clear();
    const peer = { instanceId: "foreign", connectedAtMs: 1, profileKey: "manual:peer", registrationGeneration: "g1", sessionId: "session",
      sessionGeneration: 1, pid: 101, processBirthId: "birth", cwd: "/repo", busSocketPath: "/endpoint",
      protocol: Bus.createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] }),
      ...(threaded ? { target: { chatId: 7, threadId: 70 } } : {}) };
    f.registry.register(peer); f.ownership.captureFollowerPublication(peer, { chatId: 7, ...(threaded ? { threadId: 70 } : {}) })(501);
  }
  try {
    const handle = () => f.routeRuntime.handleUpdate(mode === "edited" ? { edited_message: message } : { message }, { cwd: "/repo" });
    if (["origin-lost", "bot-changed", "foreign"].includes(mode)) await assert.rejects(handle, /unavailable/);
    else await handle();
    if (mode === "submit") assert.deepEqual(await f.opened.handle.result, { status: "submitted", text: "/quit" });
    else if (mode === "terminal") assert.deepEqual(await f.opened.handle.result, { status: "aborted" });
    else if (mode === "unbound") assert.deepEqual(await f.opened.handle.result, { status: "invalidated" });
    else { await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(settled, false); }
    assert.deepEqual(f.telegramQueueStore.getQueuedItems(), []);
    assert.ok(!f.events.some(event => event.startsWith("user:")), f.events.join("\n"));
  } finally { f.dispose(); }
});
}

for (const threaded of [false, true])
for (const shape of ["document", "photo", "voice", "command", "edited", "album", "malformed", "mixed", "status", "wrong-target"] as const)
test(`Attachment marked reply stays in its native source before private/ordinary admission (Thread=${threaded}, ${shape})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-attachment-held-")), target = { chatId: 7, ...(threaded ? { threadId: 70 } : {}) };
  const harness = createRouteHarness({ privateDeliveryReplies: { getBotId: () => 99,
    getOriginalOwnership() { assert.fail("Attachment cannot enter Text provenance or use a missing original as disposition"); },
    captureOriginalOwnership() { assert.fail("Attachment cannot capture Text ownership"); } },
    getMessageOwnership() { assert.fail("Attachment cannot enter ordinary/foreign ownership"); },
    downloadFile: async () => { assert.fail("Held Attachment cannot download or transcribe"); },
    foreignOwnedUpdateForwarder: { async forwardMessage() { assert.fail("Attachment cannot use ordinary IPC"); },
      async forwardEditedMessage() { assert.fail("Attachment edit cannot use ordinary IPC"); },
      async forwardCallback() { assert.fail("Attachment cannot use callback forwarding"); }, async forwardReaction() { assert.fail("Attachment cannot use reaction forwarding"); } } });
  harness.routingDeps.requestQuit = () => assert.fail("Attachment text cannot quit");
  harness.routingDeps.requestNewSession = () => assert.fail("Attachment cannot replace session");
  const message = { message_id: 602, chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false }, ...(threaded ? { message_thread_id: target.threadId } : {}),
    ...(shape === "command" ? { text: "/quit" } : { caption: "private caption" }),
    reply_to_message: { message_id: 501, chat: { id: shape === "wrong-target" ? 8 : 7, type: "private" as const }, from: { id: 99, is_bot: true },
      ...(threaded ? { message_thread_id: 70 } : {}), reply_markup: { inline_keyboard: [[{ text: shape === "status" ? "Request status" : "Cancel",
        callback_data: shape === "malformed" ? "tgattach:malformed" : `tgattach:${"a".repeat(32)}:cancel` }]] } } };
  if (threaded) Object.assign(message, { message_thread_id: 70 });
  if (shape === "document") Object.assign(message, { document: { file_id: "secret", file_name: "private.txt" } });
  if (shape === "photo") Object.assign(message, { photo: [{ file_id: "secret", file_unique_id: "physical", width: 1, height: 1 }] });
  if (shape === "voice") Object.assign(message, { voice: { file_id: "secret", duration: 1 } });
  if (shape === "album") Object.assign(message, { media_group_id: "album", photo: [{ file_id: "secret", file_unique_id: "physical", width: 1, height: 1 }] });
  if (shape === "mixed") message.reply_to_message.reply_markup.inline_keyboard[0]!.push({ text: "Cancel text", callback_data: `tginput:${"b".repeat(32)}:cancel` });
  const update = { update_id: 51, ...(shape === "edited" ? { edited_message: { ...message, edit_date: 1 } } : { message }) };
  const options = { path: join(dir, "inbox.json"), profileName: "default", botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:attachment-source", botId: 99 }) };
  const journal = Journal.createTelegramUpdateJournalStore(options), binding = Journal.createTelegramUpdateJournalBindingKey(options);
  journal.appendBatch([update]); const original = journal.read().entries[0]!.update;
  let completions = 0, attempts = 0, failure: unknown;
  const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({ journal, getJournalBindingKey: () => binding,
    hasAuthority: () => true, isContextCurrent: () => true,
    getQueueOwnerIdentity: () => ({ instanceId: "leader-a", processId: process.pid, processBirthId: "fixture:attachment-source", sessionGeneration: 1 }),
    async defaultHandle(input, ctx) { attempts++; try { await harness.routeRuntime.handleUpdate(input, ctx); } catch (error) { failure = error; throw error; } },
    onUpdateCompleted() { completions++; },
    scheduleRetry: () => 0, cancelRetry() {}, recordRuntimeEvent() {} });
  try {
    worker.start({ cwd: "/repo" }); await worker.waitForDrain();
    assert.equal(attempts, 1); assert.ok(failure instanceof Error); assert.match(failure.message, /Private Attachment input disposition is unavailable/);
    assert.equal(completions, 0); assert.equal(journal.read().entries.length, 1);
    assert.deepEqual(journal.read().entries[0]!.update, original); assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
    assert.ok(!harness.events.some(event => event.startsWith("user:")));
  } finally { await worker.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("Attachment reply privacy guard keeps original provider history and sender admission", async () => {
  const message = { message_id: 602, chat: { id: 7, type: "private" as const }, from: { id: 8, is_bot: false }, text: "/quit",
    reply_to_message: { message_id: 501, chat: { id: 7, type: "private" as const }, from: { id: 99, is_bot: true },
      reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tgattach:${"a".repeat(32)}:cancel` }]] } } };
  const harness = createRouteHarness({ privateDeliveryReplies: { getBotId() { assert.fail("Unauthorized sender cannot inspect private bot provenance"); },
    getOriginalOwnership() { assert.fail("Unauthorized sender cannot inspect originals"); }, captureOriginalOwnership() { assert.fail("Unauthorized sender cannot capture originals"); } } });
  await harness.routeRuntime.handleUpdate({ message }, { cwd: "/repo" }); assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  const read = () => 99, ports = { getBotId: read }, guard = Routing.createTelegramAttachmentReplyPrivacyGuard(ports);
  ports.getBotId = () => 99; assert.throws(() => guard(message), /authority is unavailable/);
  ports.getBotId = read; assert.throws(() => guard(message), /authority is unavailable/);
});

for (const threaded of [false, true]) for (const mode of ["submit", "source-ended", "removal-failed"] as const) {
test(`Known SDK local reply uses journal-owned disposition without agent admission (Thread=${threaded}, ${mode})`, async () => {
  const f = await localPrivateTextRouteFixture(threaded, mode), dir = await mkdtemp(join(tmpdir(), "pt-private-source-"));
  let now = Date.now(), refuseRemoval = mode === "removal-failed", accepted = 0;
  const collector = f.runtime.acceptTextInputReply!;
  f.runtime.acceptTextInputReply = (...args) => { const result = collector(...args); if (result.handled && result.accepted) accepted++; return result; };
  const options = { path: join(dir, "inbox.json"), profileName: "default",
    botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture:private-source", botId: 99 }), getNowMs: () => now };
  const journal = Journal.createTelegramUpdateJournalStore(options), binding = Journal.createTelegramUpdateJournalBindingKey(options);
  journal.appendBatch([{ update_id: 51, message: f.reply() }]);
  const completions: Array<[number, string | undefined]> = [], ctx = { cwd: "/repo" };
  const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<TestUpdate & Journal.TelegramJournaledUpdate, TestContext>({
    journal: { ...journal, removeCompleted(ids) {
      if (refuseRemoval) throw new Error("Fixture source removal refused"); return journal.removeCompleted(ids);
    }, removeCompletedExact(...args) {
      if (refuseRemoval) throw new Error("Fixture source removal refused"); return journal.removeCompletedExact(...args);
    } }, getJournalBindingKey: () => binding, getNowMs: () => now,
    hasAuthority: () => true, isContextCurrent: () => f.scope.current,
    getQueueOwnerIdentity: () => ({ instanceId: "leader-a", processId: process.pid, processBirthId: "fixture:private-source", sessionGeneration: 1 }),
    defaultHandle: (update, context) => f.routeRuntime.handleUpdate(update, context),
    onUpdateCompleted(id, _ctx, key) { completions.push([id, key]); },
    scheduleRetry: () => 0, cancelRetry() {}, recordRuntimeEvent() {},
  });
  f.scope.onSourceRead = () => { void worker.stop(); };
  try {
    worker.start(ctx); await worker.waitForDrain();
    assert.deepEqual(f.telegramQueueStore.getQueuedItems(), []);
    assert.ok(!f.events.some(event => event.startsWith("user:")));
    if (mode === "source-ended") {
      assert.equal(accepted, 0); assert.equal(journal.read().entries.length, 1); assert.deepEqual(completions, []);
    } else {
      assert.deepEqual(await f.opened.handle.result, { status: "submitted", text: "/quit" }); assert.equal(accepted, 1);
      if (mode === "removal-failed") {
        assert.equal(journal.read().entries.length, 1); assert.deepEqual(completions, []);
        refuseRemoval = false; now += 10_000; worker.signal(); await worker.waitForDrain();
        assert.equal(accepted, 1, "Journal retry cannot deliver the typed result twice");
      }
      assert.deepEqual(journal.read().entries, []); assert.deepEqual(completions, [[51, binding]]);
    }
  } finally { await worker.stop(); f.dispose(); await rm(dir, { recursive: true, force: true }); }
});
}

for (const mode of ["plain", "ordinary-reply", "other-bot", "denied-sender"] as const) {
test(`Known SDK reply filter preserves non-private routing and sender admission (${mode})`, async () => {
  let observations = 0;
  const harness = createRouteHarness({ privateDeliveryReplies: { getBotId: () => 99,
    getOriginalOwnership() { observations++; if (mode === "denied-sender") assert.fail("Sender admission precedes private inspection"); return undefined; },
    captureOriginalOwnership() { assert.fail("Unmatched input has no private receiver authority"); } } });
  const message = { message_id: 603, chat: { id: 7, type: "private" as const }, from: { id: mode === "denied-sender" ? 8 : 7, is_bot: false }, text: "ordinary input",
    ...(mode === "plain" ? {} : { reply_to_message: { message_id: 502, chat: { id: 7, type: "private" as const },
      from: { id: mode === "other-bot" ? 100 : 99, is_bot: true },
      ...(mode === "denied-sender" ? { reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: `tginput:${"a".repeat(32)}:cancel` }]] } } : {}) } }) };
  await harness.routeRuntime.handleUpdate({ message }, { cwd: "/repo" });
  assert.equal(harness.telegramQueueStore.getQueuedItems().length, mode === "denied-sender" ? 0 : 1);
  assert.equal(observations, mode === "plain" || mode === "denied-sender" ? 0 : 1);
});
}

for (const bound of [false, true]) {
test(`Routing consumes reserved Text Input cancel/status controls without prompt or native fallback (bound=${bound})`, async () => {
  const runtime = Delivery.createTelegramBridgeDeliveryRuntime({
    generation: "private-input-routing", getProfileName: () => "default", getTextInputReceiverBotId: () => 777,
    captureInputPublication: () => () => {},
    getTargetPolicyView: () => ({ canDeliver: true, ownsDirect: true, allowedChatId: 7 }),
    getActiveTurnTarget: () => undefined, recordOwnership() {},
    api: { async sendMessage() { return { message_id: 501 }; }, async editMessageText() { return "edited"; },
      async deleteMessage() {}, async sendChatAction() { return true; } },
  });
  const harness = createRouteHarness({ deliveryRuntime: runtime });
  Delivery.clearTelegramDeliveryRuntime();
  const unbind = bound ? Delivery.bindTelegramDeliveryRuntime(runtime) : () => {};
  try {
    harness.routingDeps.requestQuit = () => assert.fail("Text input never authorizes quit");
    harness.routingDeps.requestNewSession = () => assert.fail("Text input never authorizes session replacement");
    const opened = bound ? await runtime.openTextInput!({ owner: "@test/input", scope: { kind: "instance" }, question: "Title?",
      cancelLabel: "❌ Cancel", timeoutMs: 60_000, signal: new AbortController().signal }) : undefined;
    if (opened) assert.ok(opened.ok);
    const id = opened?.ok ? opened.handle.id : "a".repeat(32);
    const click = (actor: number, data: string) => harness.routeRuntime.handleUpdate({ callback_query: {
      id: "input", from: { id: actor, is_bot: false }, data, message: { message_id: 501, chat: { id: 7, type: "private" } },
    } }, { cwd: "/repo" });
    await click(8, `tginput:${id}:cancel`);
    await click(7, `tginput:${id}:cancel`);
    if (opened?.ok) assert.deepEqual(await opened.handle.result, { status: "cancelled" });
    await click(7, `tginput:${id}:cancel`); await click(7, "tginput:malformed");
    assert.ok(harness.events.includes(bound ? "answer:Cancelled" : "answer:Input request is no longer available"), harness.events.join("\n"));
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally { unbind(); runtime.shutdown(); }
});
}

test("Routing Delivery confirmations validates the operator and never enqueues a model prompt", async () => {
  const runtime = Delivery.createTelegramBridgeDeliveryRuntime({
    generation: "confirmation-routing",
    getProfileName: () => "default",
    getTargetPolicyView: () => ({ canDeliver: true, ownsDirect: true, allowedChatId: 7 }),
    getActiveTurnTarget: () => undefined,
    api: {
      async sendMessage(_body, options) { options?.assertAuthority?.(); return { message_id: 501 }; },
      async editMessageText(_body, options) { options?.assertAuthority?.(); return "edited"; },
      async deleteMessage() {},
      async sendChatAction() { return true; },
    },
    recordOwnership() {},
  });
  const harness = createRouteHarness({ deliveryRuntime: runtime });
  const unbind = Delivery.bindTelegramDeliveryRuntime(runtime);
  try {
    harness.routingDeps.requestNewSession = () => assert.fail("Public owner identity is not an internal command grant");
    const request = { owner: "@llblab/pi-telegram", scope: { kind: "instance" as const },
      question: "Proceed?", confirmLabel: "✅ Yes", cancelLabel: "❌ No",
      timeoutMs: 60_000, signal: new AbortController().signal,
      confirmedData: "new:confirm", cancelledData: "new:cancel" };
    const opened = await Delivery.openTelegramConfirm(request);
    assert.ok(opened.ok);
    const click = (actor: number, data = `tgconfirm:${opened.handle.id}:yes`) =>
      harness.routeRuntime.handleUpdate({ callback_query: { id: "confirmation", from: { id: actor, is_bot: false },
        data, message: { message_id: 501, chat: { id: 7, type: "private" } } } }, { cwd: "/repo" });
    await click(8);
    assert.equal(runtime.hasPendingTarget!({ chatId: 7 }), true);
    await click(7);
    assert.deepEqual(await opened.handle.result, { status: "confirmed" });
    await click(7);
    await click(7, "tgconfirm:malformed:yes");
    assert.ok(harness.events.includes("answer:Confirmed"), harness.events.join("\n"));
    assert.equal(harness.events.filter(event => event === "answer:Confirmation expired").length, 2);
    assert.deepEqual(harness.telegramQueueStore.getQueuedItems(), []);
  } finally {
    unbind();
    runtime.shutdown();
  }
});

test("Routing refuses Thinking menu callbacks while the active turn replies by voice", async () => {
  let voice = true;
  const harness = createRouteHarness({ isVoiceReplyActive: () => voice });
  harness.routingDeps.modelMenuRuntime.storeState({ chatId: 7, messageId: 500, mode: "thinking", scope: "all", page: 0,
    scopedModels: [], allModels: [] });
  const click = (id: string) => harness.routeRuntime.handleUpdate({ callback_query: { id, from: { id: 7, is_bot: false },
    data: "thinking:set:low", message: { message_id: 500, chat: { id: 7, type: "private" } } } }, { cwd: "/repo" });
  await click("voice");
  assert.ok(harness.events.includes("answer:Thinking controls are disabled during voice replies"), harness.events.join("\n"));
  voice = false;
  await click("text");
  assert.ok(harness.events.includes("answer:This model has no reasoning controls"), harness.events.join("\n"));
});

test("Routing expiry reports undelivered input when the chooser message is gone", async (t) => {
  for (const scenario of ["gone", "selected", "chooser-present", "no-target", "epoch-loss", "session-loss", "send-failure", "not-expired", "duplicate"] as const) {
    await t.test(scenario, async () => {
      const dir = await mkdtemp(join(tmpdir(), "pi-telegram-expiry-visibility-"));
      const threads = Threads.createTelegramTopicTargetStore({ path: join(dir, "state.json") });
      await threads.load();
      // The expired chooser's tab may be gone; only a current owned Thread is a legitimate fallback, never All.
      if (scenario !== "no-target") {
        threads.upsert({ profileKey: "cwd:/repo", instanceId: "leader", target: { chatId: 7, threadId: 44 },
          status: "active", createdAtMs: 1, updatedAtMs: 1 });
        await threads.persist();
      }
      const texts: string[] = [];
      let epoch = "epoch", generation = 1, current = true, expirations = 0, edits = 0, apiCalls = 0;
      const harness = createRouteHarness({
        instanceId: "leader", threadStore: threads,
        getAdmissionJournalBinding: () => "journal:expiry",
        getSessionGeneration: () => generation,
        getCurrentLeaderEpoch: () => epoch,
        isContextActive: () => true,
        async runWorkspaceOperation(_meta, run) { return run(); },
        async sendTextReply(chatId, replyTo, text, options) {
          options?.assertAuthority?.();
          assert.equal(chatId, 7);
          assert.equal(replyTo, 0, "the expired original is not a usable reply anchor");
          assert.deepEqual(options?.target, { chatId: 7, threadId: 44 });
          texts.push(text);
          if (scenario === "send-failure") throw new Error("notice acknowledgement unavailable");
          return 1;
        },
        async editInteractiveMessage(_chat, id, _text, _mode, _markup, options) {
          options?.assertAuthority?.();
          assert.equal(id, 500, "cold expiry uses the journal's saved chooser, not only a warm map");
          edits++;
          if (scenario === "epoch-loss") epoch = "replacement";
          if (scenario === "session-loss") generation++;
          if (scenario !== "chooser-present") throw new Error("message to edit not found");
        },
        async callApi<TResponse>() { apiCalls++; return true as TResponse; },
        recordRuntimeEvent: () => undefined,
      });
      try {
        const source = {
          original: {
            updateId: 100, admittedAtMs: 1, state: "pending",
            update: { update_id: 100, message: { message_id: 100, chat: { id: 7, type: "private" },
              from: { id: 7, is_bot: false }, text: "voice prompt" } },
            routingInput: { operatorUserId: 7, publishedAtMs: 1, expiresAtMs: 2,
              phase: scenario === "selected" ? "selected" : "waiting",
              chooser: { chatId: 7, threadId: 42, messageId: 500 } },
          },
          journalBindingKey: "journal:expiry", isCurrent: () => current,
          expire() { expirations++; current = false; return scenario === "not-expired" ? undefined : { kind: "expired" }; },
        } as unknown as Parameters<typeof harness.routeRuntime.expireRoutingInput>[0];
        await harness.routeRuntime.expireRoutingInput(source, { cwd: "/repo" }, new AbortController().signal);
        if (scenario === "duplicate") {
          current = true;
          const sibling = { ...source, original: { ...source.original, updateId: 101 } };
          await harness.routeRuntime.expireRoutingInput(sibling, { cwd: "/repo" }, new AbortController().signal);
        }
        const suppressed = ["chooser-present", "no-target", "epoch-loss", "session-loss", "not-expired"].includes(scenario);
        assert.equal(texts.length, suppressed ? 0 : 1, JSON.stringify({ scenario, texts }));
        if (scenario === "gone") {
          assert.ok(texts.some(text => /not delivered|was not delivered/i.test(text)),
            `expected a visible notice that the input was not delivered, got ${JSON.stringify(texts)}`);
        }
        if (scenario === "selected") {
          assert.match(texts[0]!, /delivery.*unconfirmed/i);
          assert.doesNotMatch(texts[0]!, /not delivered/i, "donor expiry cannot revoke or deny recipient acceptance");
        }
        assert.equal(expirations, scenario === "duplicate" ? 2 : 1);
        assert.equal(edits, scenario === "not-expired" ? 0 : 1);
        assert.equal(apiCalls, 0, "a missing chooser is not permission to delete or probe an unowned tab");
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
});

test("Owner reply access commands work in groups and Guest Mode without leaking into Threaded Mode or Pi queue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-access-routing-"));
  try {
    const configPath = join(dir, "telegram.json");
    const store = Config.createTelegramConfigStore({
      agentDir: dir,
      configPath,
      initialConfig: {
        profiles: { default: { botToken: "123:access", botUsername: "my_bot", allowedUserId: 7 } },
      },
    });
    await store.persist();
    const controls = Config.createTelegramConfigControls(store);
    const threads = Threads.createTelegramTopicTargetStore({ path: join(dir, "state.json") });
    await threads.load();
    threads.upsert({
      profileKey: "cwd:/repo",
      instanceId: "leader",
      target: { chatId: 7, threadId: 44 },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
    });
    await threads.persist();

    const groupReplies: Array<{ chatId: number; replyTo: number | undefined; text: string }> = [];
    const guestAnswers: Array<{ id: string; text?: string; parseMode?: string }> = [];
    let placeholderStarts = 0;

    const harness = createRouteHarness({
      configStore: store,
      threadStore: threads,
      accessControls: controls,
      sendTextReply: async (chatId, replyTo, text) => {
        groupReplies.push({ chatId, replyTo, text });
        return 1;
      },
      answerGuestQuery: async (id, text, options) => {
        guestAnswers.push({ id, text, parseMode: options?.parseMode });
      },
      answerGuestQueryForInlineMessage: async () => {
        placeholderStarts++;
        return "inline-should-not-start";
      },
    });

    // Unauthorized chatter in a group is ignored silently (no reply, no queue, no chooser).
    await harness.routeRuntime.handleUpdate(
      {
        message: {
          message_id: 10,
          chat: { id: -100555, type: "supergroup", title: "Dev Group" } as never,
          from: { id: 999, is_bot: false },
          text: "/allow",
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(groupReplies.length, 0);
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);

    // Owner replies `/allow@my_bot` to a group member -> allows user and automatically enables the group.
    await harness.routeRuntime.handleUpdate(
      {
        message: {
          message_id: 11,
          chat: { id: -100555, type: "supergroup", title: "Dev Group" } as never,
          from: { id: 7, is_bot: false },
          text: "/allow@my_bot",
          reply_to_message: {
            message_id: 9,
            chat: { id: -100555, type: "supergroup" },
            from: { id: 42, is_bot: false, username: "alice" },
          } as never,
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(groupReplies.length, 1);
    assert.match(groupReplies[0]!.text, /Allowed @alice \(42\) \(all\) and enabled this group \(allowlist\)\./u);
    assert.equal(controls.getProfileAccess().allowUsers?.[0]?.userId, 42);
    assert.equal(controls.getProfileAccess().groups?.[0]?.chatId, -100555);
    assert.equal(controls.getProfileAccess().groups?.[0]?.enabled, true);

    // Owner runs `/group on all` inside the group -> upgrades group to all-except-denied.
    await harness.routeRuntime.handleUpdate(
      {
        message: {
          message_id: 12,
          chat: { id: -100555, type: "supergroup", title: "Dev Group" } as never,
          from: { id: 7, is_bot: false },
          text: "/group@my_bot on all",
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(groupReplies.length, 2);
    assert.match(groupReplies[1]!.text, /enabled \(all except blocked\)/u);
    assert.equal(controls.getProfileAccess().groups?.[0]?.chatId, -100555);
    assert.equal(controls.getProfileAccess().groups?.[0]?.members, "all-except-denied");

    // Owner uses Guest Mode `@my_bot /block` replying to a user -> answers directly, no placeholder or Pi turn.
    await harness.routeRuntime.handleUpdate(
      {
        guest_message: {
          guest_query_id: "gq-block-1",
          chat: { id: -100999, type: "supergroup" },
          from: { id: 7, is_bot: false },
          text: "@my_bot /block",
          reply_to_message: {
            message_id: 50,
            chat: { id: -100999, type: "supergroup" },
            from: { id: 42, is_bot: false, username: "alice" },
          } as never,
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(placeholderStarts, 0);
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
    assert.equal(guestAnswers.length, 1);
    assert.equal(guestAnswers[0]!.parseMode, "HTML");
    assert.match(guestAnswers[0]!.text ?? "", /Blocked @alice \(42\)/u);
    assert.equal(controls.getProfileAccess().allowUsers, undefined);
    assert.equal(controls.getProfileAccess().denyUsers?.[0]?.userId, 42);

    // Owner uses Guest Mode `@my_bot /allow` in a 1-on-1 private chat WITHOUT reply -> allows the chat peer directly.
    await harness.routeRuntime.handleUpdate(
      {
        guest_message: {
          guest_query_id: "gq-dm-allow-1",
          chat: { id: 88, type: "private", username: "bob" } as never,
          from: { id: 7, is_bot: false },
          text: "@my_bot /allow",
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(guestAnswers.length, 2);
    assert.match(guestAnswers[1]!.text ?? "", /Allowed @bob \(88\) \(all\)\./u);
    assert.equal(controls.getProfileAccess().allowUsers?.some((u) => u.userId === 88), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isTelegramGroupMessageAddressedToBot matches @mention and reply-to-bot and strips leading mention", () => {
  assert.deepEqual(
    Routing.isTelegramGroupMessageAddressedToBot(
      {
        text: "@my_bot summarize this",
        entities: [{ type: "mention", offset: 0, length: 7 }],
      },
      { botId: 99, botUsername: "my_bot" },
    ),
    { addressed: true, strippedText: "summarize this" },
  );
  assert.deepEqual(
    Routing.isTelegramGroupMessageAddressedToBot(
      {
        text: "follow up question",
        reply_to_message: { from: { id: 99, is_bot: true, username: "my_bot" } },
      },
      { botId: 99, botUsername: "my_bot" },
    ),
    { addressed: true, strippedText: "follow up question" },
  );
  assert.deepEqual(
    Routing.isTelegramGroupMessageAddressedToBot(
      { text: "ordinary group chatter" },
      { botId: 99, botUsername: "my_bot" },
    ),
    { addressed: false },
  );
});

test("Opt-in group routing, Guest Mode allowlist attribution, and group UI Kit callback safety work end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-slice2-routing-"));
  try {
    const configPath = join(dir, "telegram.json");
    const store = Config.createTelegramConfigStore({
      agentDir: dir,
      configPath,
      initialConfig: {
        profiles: {
          default: {
            botToken: "123:slice2",
            botId: 99,
            botUsername: "my_bot",
            allowedUserId: 7,
            access: {
              allowUsers: [
                { userId: 42, label: "@alice", scope: "all", addedAtMs: 1 },
                { userId: 43, label: "@bob", scope: "groups", addedAtMs: 1 },
              ],
              denyUsers: [{ userId: 99, addedAtMs: 2 }],
              groups: [{ chatId: -100777, label: "Dev", enabled: true, members: "allowlist" }],
            },
          },
        },
      },
    });
    await store.persist();
    const controls = Config.createTelegramConfigControls(store);
    const placeholderStarts: Array<{ chatId: number; messageId: number; threadId?: number }> = [];
    const sentTexts: Array<{ chatId: number; replyTo: number | undefined; text: string }> = [];
    const boundInvocations: string[] = [];
    let nextMessageId = 700;

    const harness = createRouteHarness({
      configStore: store,
      accessControls: controls,
      startGroupPlaceholder: (chatId, messageId, target) => {
        placeholderStarts.push({ chatId, messageId, threadId: target?.threadId });
      },
      sendTextReply: async (chatId, replyTo, text) => {
        sentTexts.push({ chatId, replyTo, text });
        return ++nextMessageId;
      },
      invokeBoundButtonAction: async (action) => {
        boundInvocations.push(action.prompt);
        return "new";
      },
    });

    // An issued placeholder may return after its execution generation was replaced.
    // Only the successor may animate, enqueue or delete under its own authority.
    const issued = Promise.withResolvers<void>(), late = Promise.withResolvers<number>();
    const controller = new AbortController();
    const starts: number[] = [], deletes: number[] = [];
    const delayed = createRouteHarness({
      configStore: store, accessControls: controls,
      sendTextReply: async (_chat, id) => {
        if (id !== 81) return 902;
        issued.resolve();
        return late.promise;
      },
      startGroupPlaceholder: (_chat, id) => { starts.push(id); },
      dismissGroupPlaceholder: async (_chat, id, valid) => { if (!valid || valid()) deletes.push(id); },
    });
    const addressed = (id: number) => ({ update_id: id, message: {
      message_id: id, message_thread_id: 15, chat: { id: -100777, type: "supergroup", title: "Dev" },
      from: { id: 42, is_bot: false, username: "alice" }, text: "@my_bot hello",
    } as never });
    const admit = Updates.createTelegramUpdateAdmissionHandle<ReturnType<typeof addressed>, TestContext>({
      defaultHandle: delayed.routeRuntime.handleUpdate,
    });
    const pending = admit(addressed(81), { cwd: "/repo" }, controller.signal);
    await issued.promise;
    assert.equal(delayed.telegramQueueStore.getQueuedItems().length, 0);
    controller.abort();
    await delayed.routeRuntime.handleUpdate(addressed(82), { cwd: "/repo" });
    late.resolve(901);
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(starts, [902]);
    assert.deepEqual(deletes, []);
    assert.deepEqual(delayed.telegramQueueStore.getQueuedItems().map(turn => (turn as Queue.PendingTelegramTurn).groupPlaceholderMessageId), [902]);

    // 1. Unaddressed chatter in opt-in group is silently ignored (no placeholder, no queue)
    await harness.routeRuntime.handleUpdate(
      {
        message: {
          message_id: 1,
          chat: { id: -100777, type: "supergroup", title: "Dev" } as never,
          from: { id: 42, is_bot: false, username: "alice" } as never,
          text: "just chatting with teammates",
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(sentTexts.length, 0);
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);

    // 2. Addressed @mention in opt-in group sends placeholder, starts animation, and queues trust:allowed turn
    await harness.routeRuntime.handleUpdate(
      {
        message: {
          message_id: 2,
          message_thread_id: 15,
          chat: { id: -100777, type: "supergroup", title: "Dev" } as never,
          from: { id: 42, is_bot: false, username: "alice" } as never,
          text: "@my_bot explain this error",
          entities: [{ type: "mention", offset: 0, length: 7 }],
        } as never,
      },
      { cwd: "/repo" },
    );
    assert.equal(placeholderStarts.length, 1);
    assert.deepEqual(placeholderStarts[0], { chatId: -100777, messageId: 701, threadId: 15 });
    const queuedGroupTurn = harness.telegramQueueStore.getQueuedItems()[0] as Queue.PendingTelegramTurn;
    assert.equal(queuedGroupTurn.surface, "group");
    assert.equal(queuedGroupTurn.trustRole, "allowed");
    assert.equal(queuedGroupTurn.requesterUserId, 42);
    assert.equal(queuedGroupTurn.groupPlaceholderMessageId, 701);
    assert.deepEqual(queuedGroupTurn.target, { chatId: -100777, threadId: 15 });
    const groupPromptText = (queuedGroupTurn.content[0] as { text: string }).text;
    assert.match(groupPromptText, /^\[telegram\|group:Dev\|thread:15\|from:@alice\|trust:allowed\] explain this error/u);
    assert.match(groupPromptText, /trust:allowed non-owner user/u);

    for (const [thread, sender, text] of [[15, 42, "not addressed"], [16, 42, "@my_bot wrong topic"], [15, 43, "@my_bot different sender"], [15, 42, "@my_bot revised"]] as const) {
      await harness.routeRuntime.handleUpdate({
        edited_message: { message_id: 2, message_thread_id: thread, chat: { id: -100777, type: "supergroup" },
          from: { id: sender, is_bot: false }, text } as never,
      }, { cwd: "/repo" });
      const current = harness.telegramQueueStore.getQueuedItems()[0] as Queue.PendingTelegramTurn;
      assert.equal(current.content[0]?.type === "text" && current.content[0].text,
        text.endsWith("revised") ? groupPromptText.replace("explain this error", "revised") : groupPromptText);
      assert.equal(current.groupPlaceholderMessageId, 701);
    }

    const cleanup: number[] = [];
    const failed = createRouteHarness({
      configStore: store, accessControls: controls,
      sendTextReply: async () => ++nextMessageId,
      processInbound: async () => { throw new Error("failed preparation"); },
      dismissGroupPlaceholder: async (_chat, id, current) => { if (current()) cleanup.push(id); },
    });
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(failed.routeRuntime.handleUpdate({ message: {
        message_id: 3, chat: { id: -100777, type: "supergroup" }, from: { id: 42, is_bot: false },
        text: "@my_bot retry",
      } as never }, { cwd: "/repo" }), /failed preparation/);
    assert.deepEqual(cleanup, [702, 703]);
    assert.deepEqual(failed.telegramQueueStore.getQueuedItems(), []);

    // 3. Guest Mode allowlisted user gets trust:allowed attribution
    harness.telegramQueueStore.setQueuedItems([]);
    await harness.routeRuntime.handleUpdate(
      {
        guest_message: {
          guest_query_id: "gq-alice-1",
          chat: { id: -200, type: "supergroup", title: "External" } as never,
          from: { id: 42, is_bot: false, username: "alice" } as never,
          text: "quick question",
        },
      },
      { cwd: "/repo" },
    );
    const queuedGuestTurn = harness.telegramQueueStore.getQueuedItems()[0] as Queue.PendingTelegramTurn;
    assert.equal(queuedGuestTurn.surface, "guest");
    assert.equal(queuedGuestTurn.trustRole, "allowed");
    assert.equal(queuedGuestTurn.requesterUserId, 42);
    assert.match((queuedGuestTurn.content[0] as { text: string }).text, /trust:allowed/u);

    // 4. Group UI Kit callbacks: bystander rejected without spending, requester allowed on trust:allowed,
    //    and non-owner blocked from owner-only Generative App bindings & admin commands.
    harness.telegramQueueStore.setQueuedItems([]);
    const planner = OutboundHandlers.createTelegramOutboundReplyPlanner(harness.buttonActionStore);
    const normalPlan = planner(
      'Choose <!-- telegram_button {"text":"Details","prompt":"show details"} -->',
      { access: { requesterUserId: 42, trustRole: "allowed" } },
    );
    const normalKey = normalPlan.replyMarkup!.inline_keyboard[0]![0]!.callback_data!;
    const appPlan = planner(
      'App <!-- telegram_button {"text":"Run","prompt":"demo::reset"} -->',
      { access: { requesterUserId: 42, trustRole: "allowed" } },
    );
    const appKey = appPlan.replyMarkup!.inline_keyboard[0]![0]!.callback_data!;

    // Bystander (@bob, user 43) taps Alice's button -> rejected without spending!
    await harness.routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "cb-bystander",
          from: { id: 43, is_bot: false, username: "bob" } as never,
          message: { message_id: 701, message_thread_id: 15, chat: { id: -100777, type: "supergroup", title: "Dev" } } as never,
          data: normalKey,
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(
      harness.events.filter((e) => e.startsWith("answer:")).at(-1),
      "answer:Only the requester or owner can use this button",
    );
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
    assert.ok(harness.buttonActionStore.peek?.(normalKey), "Bystander tap must not spend the button");

    // Non-owner requester (@alice) cannot invoke owner-only app::method
    await harness.routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "cb-app-deny",
          from: { id: 42, is_bot: false, username: "alice" } as never,
          message: { message_id: 701, message_thread_id: 15, chat: { id: -100777, type: "supergroup", title: "Dev" } } as never,
          data: appKey,
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(
      harness.events.filter((e) => e.startsWith("answer:")).at(-1),
      "answer:Only the owner can run this action",
    );
    assert.deepEqual(boundInvocations, []);

    // Requester (@alice) taps her ordinary button -> admitted as trust:allowed group turn!
    await harness.routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "cb-alice",
          from: { id: 42, is_bot: false, username: "alice" } as never,
          message: { message_id: 701, message_thread_id: 15, chat: { id: -100777, type: "supergroup", title: "Dev" } } as never,
          data: normalKey,
        },
      },
      { cwd: "/repo" },
    );
    const btnTurn = harness.telegramQueueStore.getQueuedItems()[0] as Queue.PendingTelegramTurn;
    assert.equal(btnTurn.surface, "group");
    assert.equal(btnTurn.trustRole, "allowed");
    assert.equal(btnTurn.requesterUserId, 42);
    assert.deepEqual(btnTurn.target, { chatId: -100777, threadId: 15 });
    assert.match((btnTurn.content[0] as { text: string }).text, /trust:allowed/u);

    // Non-owner cannot trigger private menus or admin callbacks in a group
    harness.telegramQueueStore.setQueuedItems([]);
    await harness.routeRuntime.handleUpdate(
      {
        callback_query: {
          id: "cb-admin-in-group",
          from: { id: 42, is_bot: false, username: "alice" } as never,
          message: { message_id: 701, chat: { id: -100777, type: "supergroup", title: "Dev" } } as never,
          data: "settings:open:access",
        },
      },
      { cwd: "/repo" },
    );
    assert.equal(harness.telegramQueueStore.getQueuedItems().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
