/**
 * Cross-process queued-receipt ownership and transport-lock probe
 * Zones: telegram inbound tests, filesystem authority, process fencing
 * Invoked only by integration.test.ts as a replacement transport process.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import {
  createTelegramBusFollowerRegistry,
  getTelegramBusSocketPath,
  createTelegramBusFollowerDeliveryIdentity,
  TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET,
  hasTelegramBusCapability,
  createTelegramBusLocalServer,
  createTelegramBusProtocolIdentity,
  sendTelegramBusLocalEnvelope,
  TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
  TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
} from "../../lib/bus.ts";
import { createTelegramBusLeaderEnvelopeHandler } from "../../lib/bus-leader.ts";
import {
  createTelegramJournalSourceSerialization,
  createTelegramUpdateJournalBindingRuntime,
  createTelegramUpdateJournalReferenceRegistry,
  createTelegramUpdateJournalBindingKey,
  createTelegramUpdateJournalBotIdentity,
  createTelegramUpdateJournalStore,
  TelegramUpdateJournalError,
} from "../../lib/journal.ts";
import { join } from "node:path";
import { createTelegramFailureRunLog } from "../../lib/logging.ts";
import { createTelegramBusFollowerRegistrationState, createTelegramBusFollowerControlState, createTelegramBusQueueJournalAuthority,
  createTelegramBusFollowerQueueTargetClient, createTelegramBusFollowerQueueHandoffClient, createTelegramBusFollowerRuntimeAssembly,
  createTelegramBusForwardedUpdateReceiverRuntime, createTelegramBusHandoffSession } from "../../lib/bus-follower.ts";
import { createTelegramTopicTargetStore } from "../../lib/threads.ts";
import * as Paths from "../../lib/paths.ts";
import { createTelegramLockRuntime } from "../../lib/locks.ts";
import { areTelegramTargetsEqual } from "../../lib/target.ts";
import { getTelegramProcessBirthIdentity, isProcessAlive } from "../../lib/process-identity.ts";
import {
  createTelegramQueueDispatchRuntime,
  createTelegramQueueHandoffStagingRuntime,
  createTelegramQueueStore,
} from "../../lib/queue.ts";
import {
  createTelegramQueueHandoffRecipientRuntime,
  createTelegramQueueHandoffReconciliationBinding,
  createTelegramQueueHandoffReconciliationRuntimeAssembly,
  createTelegramUpdateAdmissionRuntimeBinding,
  createTelegramUpdateAdmissionLifecycleRuntime,
  createTelegramUpdateWorkerRuntime,
} from "../../lib/updates.ts";

import { createTelegramWorkspaceAdmissionLedger, createTelegramWorkspaceAdmissionProfileKey } from "../../lib/workspace-admission.ts";

interface TransportHandoffInput {
  statePath?: string;
  agentDir?: string;
  completionFault?: "revoked" | "lost";
  replaceAfterDrain?: boolean;
  journalPath: string;
  recipientJournalPath: string;
  ownersPath: string;
  socketPath: string;
  authSecret: string;
  donorInstanceId: string;
  donorCwd: string;
  recipientInstanceId: string;
  recipientProfileKey: string;
  recipientRegistrationGeneration: string;
  target: { chatId: number; threadId: number };
  dropHandoffAck?: boolean;
  pauseBeforeAcceptance?: boolean;
}

interface RegistrationRecoveryRaceInput {
  journalPath: string;
  socketPath: string;
  startPath: string;
  instanceId: string;
  profileKey: string;
  registrationGeneration: string;
  target: { chatId: number; threadId: number; slot: string };
}

async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function runRegistrationRecoveryRace(
  input: RegistrationRecoveryRaceInput,
): Promise<void> {
  const processBirthId = getTelegramProcessBirthIdentity(
    process.pid,
    input.instanceId,
  );
  const ownerIdentity = {
    instanceId: input.instanceId,
    processId: process.pid,
    processBirthId,
    sessionGeneration: 1,
  };
  const staleEntry = JSON.parse(
    await readFile(input.journalPath, "utf8"),
  ) as { entries: Array<{ queueOwner?: { acquisitionId: string; acquiredAtMs: number } }> };
  const staleOwner = staleEntry.entries[0]?.queueOwner;
  if (!staleOwner) throw new Error("race journal has no queue owner");
  staleEntry.entries[0]!.queueOwner = {
    ...ownerIdentity,
    acquisitionId: staleOwner.acquisitionId,
    acquiredAtMs: staleOwner.acquiredAtMs,
  };
  await writeFile(input.journalPath, JSON.stringify(staleEntry), "utf8");
  const journal = createTelegramUpdateJournalStore({
    path: input.journalPath,
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "123:queue-owner-worker",
    }),
    queueRuntimeIdentity: ownerIdentity,
    getQueueProcessLiveness(owner) {
      return owner.processId === process.pid &&
        owner.processBirthId === processBirthId &&
        isProcessAlive(process.pid)
        ? "alive"
        : "dead";
    },
  });
  const registry = createTelegramBusFollowerRegistry();
  const protocol = createTelegramBusProtocolIdentity({
    runtimeBuild: "fixture",
    // Registration is refused unless both endpoints advertise the authority capabilities.
    capabilities: [
      TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
      TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
      TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
    ],
  });
  const server = createTelegramBusLocalServer({
    socketPath: input.socketPath,
    handleEnvelope: createTelegramBusLeaderEnvelopeHandler({
      followerRegistry: registry,
      protocolIdentity: protocol,
      provisionFollowerTarget: (registration) => registration.target,
    }),
  });
  await server.start();
  process.stdout.write(
    `${JSON.stringify({ phase: "ready", pid: process.pid, processBirthId })}\n`,
  );
  await waitForFile(input.startPath);
  const [registration, recovery] = await Promise.all([
    Promise.resolve().then(() => {
      return sendTelegramBusLocalEnvelope({
        socketPath: input.socketPath,
        envelope: {
          kind: "follower.register",
          requestId: input.registrationGeneration,
          registration: {
            instanceId: input.instanceId,
            profileKey: input.profileKey,
            pid: process.pid,
            processBirthId,
            sessionGeneration: 1,
            registrationGeneration: input.registrationGeneration,
            protocol,
            target: input.target,
            slot: input.target.slot,
            connectedAtMs: Date.now(),
          },
        },
      });
    }),
    Promise.resolve().then(() => {
      const entry = journal.read().entries[0];
      if (!entry?.queueOwner) throw new Error("race journal has no queue owner");
      try {
        return journal.recoverDeadQueueOwner({
          queueKind: entry.queueKind!,
          receiptId: entry.queueReceiptId!,
          sourceUpdateIds: [entry.updateId],
          deadOwner: entry.queueOwner,
          recoveryOwner: ownerIdentity,
        }).status;
      } catch (error) {
        return error instanceof TelegramUpdateJournalError
          ? error.code
          : "unexpected";
      }
    }),
  ]);
  const registered = registry.get(input.instanceId);
  process.stdout.write(
    `${JSON.stringify({
      phase: "result",
      registrationOk: registration?.kind === "bus.ack" && registration.ok,
      recoveryStatus: recovery,
      registeredPid: registered?.pid,
      registeredProcessBirthId: registered?.processBirthId,
      ownerAlive: isProcessAlive(process.pid),
      journalState: journal.read().entries[0]?.state,
      journalOwnerPid: journal.read().entries[0]?.queueOwner?.processId,
    })}\n`,
  );
  process.exitCode = 0;
}

async function runTransportHandoff(input: TransportHandoffInput): Promise<void> {
  const processBirthId = getTelegramProcessBirthIdentity(
    process.pid,
    input.recipientInstanceId,
  );
  const recipientOwner = {
    instanceId: input.recipientInstanceId,
    processId: process.pid,
    processBirthId,
    sessionGeneration: 1,
  };
  const botIdentity = createTelegramUpdateJournalBotIdentity({
    botToken: "123:queue-owner-worker",
  });
  const recipientJournalBindingKey = createTelegramUpdateJournalBindingKey({
    path: input.recipientJournalPath,
    botIdentity,
  });
  const workspaceAdmission = input.statePath ? createTelegramWorkspaceAdmissionLedger({
    path: input.statePath, stateProfile: "default",
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:queue-owner-worker" }),
    owner: { processId: process.pid, processBirthId },
  }) : undefined;
  const recipientJournal = createTelegramUpdateJournalStore({
    workspaceAdmission,
    path: input.recipientJournalPath,
    botIdentity,
    queueRuntimeIdentity: recipientOwner,
  });
  let replaced = false;
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding: () => ({
      runtimeKey: replaced ? "replacement" : input.recipientJournalPath,
      recoveryKey: recipientJournalBindingKey,
      journal: recipientJournal,
    }),
    getQueueOwnerIdentity: () => recipientOwner,
    createWorker(journal) {
      const worker = createTelegramUpdateWorkerRuntime({
        journal,
        hasAuthority: () => true,
        getJournalBindingKey: () => recipientJournalBindingKey,
        getQueueOwnerIdentity: () => recipientOwner,
        executeUpdate: () => ({ kind: "complete" }),
      });
      if (!input.replaceAfterDrain) return worker;
      return { ...worker, async waitForDrain() {
        await worker.waitForDrain();
        if (recipientJournal.read().entries[0]?.queueOwner?.handoffId) replaced = true;
      } };
    },
  });
  const liveStore = createTelegramQueueStore<string>();
  const controlExecutions: string[] = [];
  const staging = createTelegramQueueHandoffStagingRuntime({
    liveStore,
    createControlExecution: (payload) => async () => {
      controlExecutions.push(payload.controlType);
    },
  });
  let handoffCount = 0;
  const acceptQueueHandoff = createTelegramQueueHandoffRecipientRuntime<string>({
    staging,
    captureRegistrationAuthority(ctx, generation, target) {
      if (ctx !== "recipient-context" ||
          generation !== input.recipientRegistrationGeneration ||
          !areTelegramTargetsEqual(target, input.target)) return undefined;
      const registered = registry.get(input.recipientInstanceId);
      const current = registry.captureRegistration?.(input.recipientInstanceId, generation);
      const epoch = lock.getOwnedLeaderEpoch();
      if (!current || !registered?.target ||
          !areTelegramTargetsEqual(registered.target, target) || epoch === undefined)
        return undefined;
      return () => {
        const liveTarget = registry.get(input.recipientInstanceId)?.target;
        return current() && lock.getOwnedLeaderEpoch() === epoch && !!liveTarget &&
          areTelegramTargetsEqual(liveTarget, target);
      };
    },
    getRecipientOwner: () => recipientOwner,
    getLifecycleForBinding(binding) {
      return lifecycle.ownsJournalBinding(binding) ? lifecycle : undefined;
    },
    isTransportStampActive: () => true,
    dispatchNext: () => undefined,
  });
  const handleQueueHandoff = async (envelope: Parameters<typeof acceptQueueHandoff>[0], ctx: string, generation?: number): ReturnType<typeof acceptQueueHandoff> => {
    if (input.pauseBeforeAcceptance) {
      assert.equal(assembly?.getReadySessionId(), "recipient");
      const registration = state.capturePublicationRegistration!()!;
      await writeFile(join(input.agentDir!, "forwarded"), "");
      await waitForFile(join(input.agentDir!, "pruned"));
      assert.ok(registration.isCurrent());
      assert.equal(assembly?.getReadySessionId(), "recipient");
    }
    if (input.agentDir && !assembly?.getReadySessionId()) throw new Error("Unprepared handoff");
    const result = input.agentDir
      ? await admission.receiveHandoff(generation ?? assert.fail("Missing prepared generation"), envelope, ctx)
      : await acceptQueueHandoff(envelope, ctx);
    handoffCount += 1;
    return result;
  };
  const lock = createTelegramLockRuntime<{ cwd: string }>({
    ...(input.agentDir ? { statePath: input.statePath!, journalRoot: Paths.resolveTelegramTempDir(input.agentDir) }
      : { locksPath: input.ownersPath }),
    instanceId: input.recipientInstanceId,
  });
  const observed = lock.getState();
  if (observed.kind !== "active-elsewhere") {
    throw new Error(`expected a live donor transport owner, received ${observed.kind}`);
  }
  if (!input.agentDir) {
    const acquired = lock.acquire(
      { cwd: input.donorCwd },
      { force: true, expectedOwner: observed.lock },
    );
    if (!acquired.ok) throw new Error("replacement transport acquisition failed");
  }

  const registry = createTelegramBusFollowerRegistry();
  const protocol = createTelegramBusProtocolIdentity({
    runtimeBuild: "fixture",
    capabilities: [TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
      TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY],
  });
  const state = createTelegramBusFollowerRegistrationState();
  if (!input.agentDir) registry.register({
    instanceId: input.recipientInstanceId,
    profileKey: input.recipientProfileKey,
    target: input.target,
    busSocketPath: input.socketPath,
    registrationGeneration: input.recipientRegistrationGeneration,
    protocol,
    pid: process.pid,
    processBirthId,
    sessionGeneration: 1,
    connectedAtMs: Date.now(),
  });
  const references = createTelegramUpdateJournalReferenceRegistry();
  const sibling = { queueKind: "prompt" as const, receiptId: "ordinary", sourceUpdateIds: [1], journalBindingKey: recipientJournalBindingKey };
  if (input.completionFault) {
    recipientJournal.appendBatch([{ update_id: 1 }]);
    recipientJournal.markQueued({ ...sibling, owner: recipientOwner });
  }
  let committing = false, inSource = false, faultCount = 0;
  let wakes = 0, idle = false, pending = false;
  const dispatchEvents: string[] = [];
  let dispatchNext: (ctx: string) => void = () => assert.fail("Dispatch before session preparation");
  function createSession(dir: string) {
    const root = Paths.resolveTelegramTempDir(dir);
    const workspace = createTelegramTopicTargetStore({ path: input.statePath!, consolidated: {
      captureAuthority: () => { throw new Error("Unexpected publication"); },
      publishIfOwned: () => { throw new Error("Unexpected publication"); },
    } });
    const serialize = createTelegramJournalSourceSerialization(() => join(root, "runtime", "journals.mutex.sqlite"));
    const journals = createTelegramUpdateJournalBindingRuntime({
      base: { getBotToken: () => "123:queue-owner-worker", getBotId: () => undefined, getProfileName: () => undefined,
        getWorkspaceAdmission: () => workspaceAdmission, getQueueRuntimeIdentity: () => recipientOwner,
        withSourceSerialization: !input.completionFault ? serialize : Object.assign(<T>(run: () => T, mode?: "try") => {
          const result = serialize(() => {
            inSource = true;
            try { return run(); } finally { inSource = false; }
          }, mode);
          if (committing && input.completionFault === "lost" && result && typeof result === "object" && "removedUpdateIds" in result) {
            faultCount++;
            throw new Error("lost settlement ACK");
          }
          return result;
        }, { assertRoot: serialize.assertRoot }) },
      getRuntimeDir: () => root, getLeaderJournalPath: () => {
        const state = lock.getState();
        if (state.kind !== "active-elsewhere" || !state.lock.journalPath) throw new Error("Missing polling source");
        return state.lock.journalPath;
      },
      getFollowerJournalPath: (key, profile, session) => Paths.resolveTelegramSessionJournalPath(session!, key, dir, profile),
      getActiveFollowerBindingKey: () => input.recipientProfileKey, getActiveFollowerSessionId: () => "recipient",
      isFollowerRegistered: state.isRegistered,
    });
    return createTelegramBusHandoffSession<string>({ journals, staging, registry: references,
      getLeaderState: lock.getState, getOwner() {
        if (committing && inSource && input.completionFault === "revoked") {
          faultCount++;
          return { ...recipientOwner, sessionGeneration: 2 };
        }
        return recipientOwner;
      }, getSessionId: () => "recipient",
      getAdmissionProfileKey: () => "default",
      getActiveJournalBindingKey: () => lifecycle.ownsJournalBinding(recipientJournalBindingKey) ? recipientJournalBindingKey : undefined,
      resolvePublishedSource: workspace.resolvePublishedHandoffSource,
      capturePublicationRegistration: state.capturePublicationRegistration!,
      captureRegistration(generation, target) {
        return () => state.getGeneration() === generation &&
          state.getSessionId("recipient") === "recipient" && state.getSlot() === "B" &&
          !!state.getTarget() && areTelegramTargetsEqual(target, state.getTarget()!) &&
          workspace.hasPublishedFollowerBinding({ instanceId: input.recipientInstanceId, profileKey: input.recipientProfileKey,
            sessionId: "recipient", cwd: "/recipient", slot: "B", target }, true);
      },
      isContextCurrent: ctx => ctx === "recipient-context",
      isTransportStampActive: stamp => stamp?.profile === "default" && stamp.generation === "1",
      dispatchNext: ctx => { wakes++; dispatchNext(ctx); },
    });
  }
  const admission = createTelegramUpdateAdmissionRuntimeBinding<string>({ isFollowerRegistered: state.isRegistered });
  admission.bind({ follower: lifecycle, leader: createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding: () => undefined, createWorker: () => assert.fail("No polling worker on recipient"),
  }) });
  let failPreparation = true, attachments = 0, readyCalls = 0, staleAttachment = true;
  let ordinaryProbes = 0, attached = false;
  const preparing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let holdPreparation = false;
  admission.beginHandoffSession(1);
  const replacementJournal = createTelegramUpdateJournalStore({
    path: input.journalPath, botIdentity, queueRuntimeIdentity: recipientOwner,
    workspaceAdmission: input.agentDir ? workspaceAdmission : undefined,
  });
  if (input.agentDir) {
    const readSource = replacementJournal.readCursorSource;
    assert.ok(readSource);
    dispatchNext = createTelegramQueueDispatchRuntime<string>({
      ...liveStore, isCompactionInProgress: () => false, hasActiveTurn: () => false,
      hasDispatchPending: () => pending, isIdle: () => idle, hasPendingMessages: () => false,
      isQueueItemTransportActive: item => item.transportStamp?.profile === "default" && item.transportStamp.generation === "1",
      isQueueItemAdmissionReady: item => admission.getSettlement()!.isItemReady(item),
      updateStatus: () => {}, sendTextReply: async () => assert.fail("Unexpected dispatch notice"),
      onPromptDispatchStart() { pending = true; dispatchEvents.push("start"); },
      commitPromptDispatch(item, current) {
        const source = readSource();
        assert.equal(references.list().length, 1);
        assert.deepEqual(source.entries.map(entry => entry.updateId), item.admissionReceipts?.[0]?.sourceUpdateIds);
        assert.ok(source.entries.every(entry => entry.queueOwner?.processId === process.pid && entry.queueOwner.handoffId));
        committing = true;
        try { if (!admission.getSettlement()!.onPromptHandedOff(item, current)) return false; }
        finally { committing = false; }
        dispatchEvents.push("settled");
        return true;
      },
      sendUserMessage(content) {
        dispatchEvents.push("submitted");
        assert.deepEqual(readSource().entries, []);
        assert.deepEqual(references.list(), []);
        assert.deepEqual(content, [{ type: "text", text: "handoff once" }]);
      },
      onPromptDispatchFailure(_, message) {
        if (!input.completionFault) assert.fail(message);
        assert.match(message, input.completionFault === "lost" ? /lost settlement ACK|mutation failed/ : /completion authority changed/);
        dispatchEvents.push("refused");
      },
    }).dispatchNext;
  }
  let droppedHandoffAck = false;
  const ctx = { cwd: "/recipient" };
  let sequence = 0;
  const receiver = {
    socketPath: input.socketPath, getAuthSecret: () => input.agentDir ? observed.lock.busSecret : input.authSecret,
    getRecipientBindingKey: () => input.recipientProfileKey, getContext: () => ctx,
    getLocalProtocol: () => protocol, getLeaderProtocol: input.agentDir ? state.getLeaderProtocol : () => protocol,
    durableAdmission: { async admit(): Promise<never> {
      ordinaryProbes++;
      throw new Error("Ordinary admission reached");
    } },
    handleQueueHandoff: (envelope: Parameters<typeof handleQueueHandoff>[0], _ctx: typeof ctx, generation?: number) =>
      handleQueueHandoff(envelope, "recipient-context", generation),
    shouldDropResponse: ((request, response) => {
      if (!input.dropHandoffAck || request.kind !== "leader.offerQueueHandoff" || response.kind !== "bus.ack" || !response.ok)
        return false;
      droppedHandoffAck = true;
      return true;
    }) satisfies NonNullable<Parameters<typeof createTelegramBusLocalServer>[0]["shouldDropResponse"]>,
  };
  const assembly = input.agentDir ? createTelegramBusFollowerRuntimeAssembly<typeof ctx>({
    onReady(_ctx, generation) {
      assert.ok(generation);
      readyCalls++;
      assert.equal(assembly?.getReadySessionId(), "recipient");
      assert.ok(lifecycle.ownsJournalBinding(recipientJournalBindingKey));
      attached = admission.attachHandoffSession(() => {
        attachments++;
        return createSession(input.agentDir!);
      }, staleAttachment ? generation - 1 : generation);
    },
    instanceId: input.recipientInstanceId, registrationState: state, receiver, recordRuntimeEvent: () => {},
    failureLog: createTelegramFailureRunLog({ category: "bus", failurePhase: "heartbeat", outcomePhase: "recovered",
      label: "heartbeat", record: () => {} }),
    recovery: { getLeaderState: lock.getState, setLifecyclePhase: () => {}, updateStatus: () => {}, promoteToLeader: async () => false },
    registration: { protocolIdentity: protocol, getFollowerBusSocketPath: () => input.socketPath,
      getLeaderSocketPath: () => getTelegramBusSocketPath(input.agentDir!, process.platform, undefined),
      getLeaderAuthSecret: leader => leader.busSecret, createRequestId: () => input.recipientInstanceId + ":" + ++sequence,
      getProfileKey: () => input.recipientProfileKey, getProcessBirthId: () => processBirthId,
      getSessionGeneration: () => 1, getSessionId: () => "recipient", isContextActive: active => active === ctx,
      async onRegistered() {
        const generation = state.getGeneration();
        if (!generation || !state.isRegistered() || assembly?.getReadySessionId()) throw new Error("Premature registration readiness");
        // The leader already acknowledged this generation, but the follower has no prepared journal yet.
        const probe = await sendTelegramBusLocalEnvelope({ socketPath: input.socketPath, envelope: {
          kind: "leader.forwardMessage", requestId: "before-preparation:" + generation, auth: observed.lock.busSecret,
          recipientInstanceId: input.recipientInstanceId, recipientRegistrationGeneration: generation,
          delivery: createTelegramBusFollowerDeliveryIdentity({ kind: "leader.forwardMessage",
            recipientBindingKey: input.recipientProfileKey, sourceUpdateId: 99 }),
          message: { message_id: 99, chat: { id: input.target.chatId, type: "private" },
            message_thread_id: input.target.threadId, text: "not ready" }, sentAtMs: Date.now(),
        } });
        if (probe?.kind !== "bus.ack" || probe.ok || !probe.message?.includes("registration generation"))
          throw new Error("Unprepared follower did not fence the acknowledged registration");
        if (failPreparation) throw new Error("Recipient preparation refused");
        await lifecycle.onTransportChanged("recipient-context");
        if (holdPreparation) {
          preparing.resolve();
          await finish.promise;
        }
      } },
  }) : undefined;
  if (assembly) {
    const register = () => assembly.registration.registerWithLeader(ctx, observed.lock, { target: input.target });
    await assert.rejects(register, /Recipient preparation refused/);
    assert.equal(assembly.getReadySessionId(), undefined);
    assert.equal(readyCalls, 0);
    failPreparation = false;
    assert.ok(await register(), "An obsolete attachment must not tear down ordinary registration");
    assert.equal(assembly.getReadySessionId(), "recipient");
    assert.equal(attached, false);
    assert.equal(attachments, 0);
    assert.equal(ordinaryProbes, 0);
    const probe = await sendTelegramBusLocalEnvelope({ socketPath: input.socketPath, envelope: {
      kind: "leader.forwardMessage", requestId: "ordinary-after-refusal", auth: observed.lock.busSecret,
      recipientInstanceId: input.recipientInstanceId, recipientRegistrationGeneration: state.getGeneration()!,
      delivery: createTelegramBusFollowerDeliveryIdentity({ kind: "leader.forwardMessage",
        recipientBindingKey: input.recipientProfileKey, sourceUpdateId: 99 }),
      message: { message_id: 99, chat: { id: input.target.chatId, type: "private" },
        message_thread_id: input.target.threadId, text: "ordinary" }, sentAtMs: Date.now(),
    } });
    assert.ok(probe?.kind === "bus.ack" && !probe.ok && probe.message?.includes("Ordinary admission reached"));
    assert.equal(ordinaryProbes, 1);
    staleAttachment = false;
    holdPreparation = true;
    const stale = register();
    try {
      await Promise.race([preparing.promise, stale.then(() => assert.fail("Missing preparation barrier"))]);
      assert.equal(assembly.getReadySessionId(), undefined);
      assert.equal(attachments, 0);
      holdPreparation = false;
      assert.ok(await register());
    } finally { finish.resolve(); }
    assert.equal(await stale, false);
    assert.equal(readyCalls, 2, "A superseded preparation must not publish readiness");
    assert.equal(attachments, 1);
    assert.equal(assembly.getReadySessionId(), "recipient");
  } else {
    await createTelegramBusForwardedUpdateReceiverRuntime({ ...receiver, instanceId: input.recipientInstanceId,
      getRegistrationGeneration: () => registry.get(input.recipientInstanceId)?.registrationGeneration }).start();
  }

  let executionCount = 0;
  const replacementWorker = createTelegramUpdateWorkerRuntime({
    journal: replacementJournal,
    hasAuthority: () => lock.owns({ cwd: input.donorCwd }),
    getQueueOwnerIdentity: () => recipientOwner,
    executeUpdate() {
      executionCount += 1;
      return { kind: "complete" };
    },
  });
  if (!input.agentDir) replacementWorker.start("replacement-context");
  await replacementWorker.waitForDrain();
  const replacementForeignQueuedCount =
    replacementWorker.getState().foreignQueuedCount;
  await replacementWorker.stop();
  if (!assembly) await lifecycle.onSessionStart("recipient-context");
  process.stdout.write(
    `${JSON.stringify({
      phase: "ready",
      pid: process.pid,
      processBirthId,
      transportOwned: lock.owns({ cwd: input.donorCwd }),
      executionCount,
      foreignQueuedCount: replacementForeignQueuedCount,
      recipientJournalBindingKey,
    })}\n`,
  );

  await new Promise<void>((resolve, reject) => {
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (chunk) => {
      const command = String(chunk).trim();
      if (command === "stop") resolve();
      else if (command === "execute-control") {
        const item = liveStore.getQueuedItems()[0];
        if (!item || item.kind !== "control") {
          reject(new Error("recipient has no live control to execute"));
          return;
        }
        void item.execute("recipient-context").then(() => resolve(), reject);
      } else {
        reject(new Error(`unknown queue owner worker command: ${command}`));
      }
    });
    process.stdin.once("error", reject);
  });
  if (input.agentDir) {
    const [item] = liveStore.getQueuedItems();
    assert.equal(wakes, 1);
    const settlement = admission.getSettlement()!;
    assert.ok(item?.kind === "prompt" && settlement.isItemReady(item));
    if (!input.pauseBeforeAcceptance) {
      const register = () => assembly!.registration.registerWithLeader(ctx, observed.lock, { target: input.target });
      const previous = state.getGeneration();
      failPreparation = true;
      await assert.rejects(register, /Recipient preparation refused/);
      assert.equal(assembly!.getReadySessionId(), undefined);
      assert.ok(settlement.isItemReady(item), "Registration loss cannot retire accepted custody");
      failPreparation = false;
      assert.ok(await register());
      assert.equal(admission.getSettlement(), settlement);
      assert.equal(attached, true);
      admission.sealHandoffSession(1);
      assert.ok(await register());
      assert.equal(attached, false, "A sealed session must not reopen during registration");
      assert.notEqual(state.getGeneration(), previous);
      assert.equal(readyCalls, 4);
      assert.equal(attachments, 1);
      assert.equal(admission.getSettlement(), settlement);
      assert.ok(settlement.isItemReady(item));
      assert.equal(references.list().length, 1);
      assert.equal(wakes, 1);
    }
    assert.deepEqual(dispatchEvents, [], "Busy recipient must retain the accepted group");
    const ordinary = { admissionReceipts: [sibling] };
    const before = recipientJournal.readCursorSource!();
    const accepted = replacementJournal.readCursorSource!();
    if (input.completionFault) assert.ok(settlement.isItemReady(ordinary));
    idle = true;
    dispatchNext("recipient-context");
    assert.equal(liveStore.getQueuedItems()[0], item);
    assert.equal(settlement.isItemReady(item), false);
    dispatchNext("recipient-context");
    pending = false; // Even without a pending guard, a spent receipt cannot submit again.
    dispatchNext("recipient-context");
    if (input.completionFault) {
      assert.equal(faultCount, 1);
      assert.deepEqual(dispatchEvents, ["start", "refused"]);
      assert.deepEqual(recipientJournal.readCursorSource!(), before);
      assert.ok(settlement.isItemReady(ordinary));
      if (input.completionFault === "revoked") assert.deepEqual(replacementJournal.readCursorSource!(), accepted);
      else assert.deepEqual(replacementJournal.readCursorSource!().entries, []);
    } else assert.deepEqual(dispatchEvents, ["start", "settled", "submitted"]);
    await admission.onSessionShutdown(1);
    assert.equal(settlement.isItemReady(ordinary), false);
    assert.deepEqual(references.list(), []);
    assembly!.registration.stop();
    await assembly!.receiver.stop();
  }
  process.stdout.write(
    `${JSON.stringify({
      phase: "stopped",
      executionCount,
      foreignQueuedCount: replacementForeignQueuedCount,
      donorEntryCount: replacementJournal.read().entries.length,
      recipientEntryCount: input.agentDir ? recipientJournal.readCursorSource!().entries.length : lifecycle.getJournalEntryCount(),
      recipientQueueCount: liveStore.getQueuedItems().length,
      handoffCount,
      controlExecutions,
      droppedHandoffAck,
    })}\n`,
  );
  if (!input.agentDir) { await admission.onSessionShutdown(1); lock.release(); }
  process.exitCode = 0;
}

async function sendBrokeredOffer(input: { dir: string; lost: boolean }) {
  const instanceId = "donor", profileKey = "manual:donor", sessionId = "donor";
  const statePath = Paths.resolveTelegramStatePath(input.dir);
  const lock = createTelegramLockRuntime({ statePath, instanceId });
  const leader = lock.getState();
  assert.ok(leader.kind === "active-elsewhere" && !leader.lock.busSocketPath);
  const getLeaderSocketPath = () => getTelegramBusSocketPath(input.dir, process.platform, undefined);
  const owner = { instanceId, processId: process.pid, sessionGeneration: 1,
    processBirthId: getTelegramProcessBirthIdentity(process.pid, instanceId) };
  const state = createTelegramBusFollowerRegistrationState();
  let sequence = 0;
  const createRequestId = () => `donor:${++sequence}`;
  const protocolIdentity = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [
    TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
    TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET] });
  const heartbeat = Promise.withResolvers<void>();
  const control = createTelegramBusFollowerControlState();
  const ctx = { cwd: "/donor" }, socketPath = join(input.dir, "donor.sock");
  const target = { chatId: 7, threadId: 42 };
  const binding = createTelegramQueueHandoffReconciliationBinding<string>();
  let prepare: () => Promise<void>;
  const assembly = createTelegramBusFollowerRuntimeAssembly<typeof ctx>({
    onReady: () => binding.request(sessionId),
    instanceId, registrationState: { ...state, setEligibleElectionSlots(slots) {
      state.setEligibleElectionSlots(slots);
      heartbeat.resolve();
    } }, recordRuntimeEvent: () => {},
    failureLog: createTelegramFailureRunLog({ category: "bus", failurePhase: "heartbeat", outcomePhase: "recovered",
      label: "heartbeat", record: () => {} }),
    recovery: { getLeaderState: lock.getState, setLifecyclePhase: () => {}, updateStatus: () => {}, promoteToLeader: async () => false },
    receiver: { socketPath, getContext: () => ctx, getRecipientBindingKey: () => profileKey,
      getAuthSecret: control.getActiveAuthSecret, getLocalProtocol: () => protocolIdentity, getLeaderProtocol: state.getLeaderProtocol,
      durableAdmission: { async admit(): Promise<never> { throw new Error("Unexpected donor forward"); } } },
    registration: { createRequestId, protocolIdentity, heartbeatMs: 100, getLeaderSocketPath,
      getFollowerBusSocketPath: () => socketPath, setActiveAuthSecret: control.setActiveAuthSecret,
      getProfileKey: () => profileKey, getProcessBirthId: () => owner.processBirthId,
      getSessionId: () => sessionId, getSessionGeneration: () => 1, isContextActive: active => active === ctx,
      onRegistered: () => prepare() },
  });
  const discover = createTelegramBusFollowerQueueTargetClient({ instanceId, createRequestId, protocolIdentity,
    registrationState: state, getLeaderState: lock.getState, getLeaderSocketPath, getActiveAuthSecret: control.getActiveAuthSecret,
    getReadySessionId: assembly.getReadySessionId, getSessionGeneration: () => 1 });
  try {
    const botToken = "123:queue-owner-worker", botIdentity = createTelegramUpdateJournalBotIdentity({ botToken });
    const journal = createTelegramUpdateJournalStore({ botIdentity, queueRuntimeIdentity: owner,
      path: Paths.resolveTelegramSessionJournalPath(sessionId, profileKey, input.dir),
      workspaceAdmission: createTelegramWorkspaceAdmissionLedger({ path: statePath, stateProfile: "default",
        profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken }),
        owner: { processId: owner.processId, processBirthId: owner.processBirthId } }) });
    const group = { queueKind: "prompt" as const, receiptId: "brokered", sourceUpdateIds: [1, 2] };
    const sourceKey = createTelegramUpdateJournalBindingKey({ botIdentity,
      path: Paths.resolveTelegramSessionJournalPath(sessionId, profileKey, input.dir) });
    const workspace = createTelegramTopicTargetStore({ path: statePath, consolidated: {
      captureAuthority: () => assert.fail("Unexpected publication"), publishIfOwned: () => assert.fail("Unexpected publication"),
    } });
    const store = createTelegramQueueStore<string>();
    const executed: number[] = [];
    let worker!: ReturnType<typeof createTelegramUpdateWorkerRuntime<string>>;
    const createWorker = () => worker = createTelegramUpdateWorkerRuntime<string>({
      journal, getJournalBindingKey: () => sourceKey, getQueueOwnerIdentity: () => owner, hasAuthority: state.isRegistered,
      executeUpdate(update) {
        executed.push(update.update_id);
        if (update.update_id === 1) return { kind: "deferred" };
        const receipt = { ...group, journalBindingKey: sourceKey };
        store.setQueuedItems([{ kind: "prompt", target, chatId: 7, replyToMessageId: 1,
          transportStamp: { profile: "default", generation: "1" }, queueOrder: 1, queueLane: "default", laneOrder: 1,
          statusSummary: "brokered", admissionReceipts: [receipt], sourceMessageIds: [1, 2],
          queuedAttachments: [], content: [{ type: "text", text: "handoff once" }], historyText: "handoff once" }]);
        return { kind: "queued", ...group };
      },
      onQueueReceiptCommitted: () => binding.request(sessionId),
    });
    const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
      resolveBinding: () => ({ runtimeKey: sourceKey, recoveryKey: sourceKey, journal }),
      getQueueOwnerIdentity: () => owner, createWorker,
    });
    prepare = async () => {
      assert.ok(state.isRegistered() && state.capturePublicationRegistration?.()?.apiIncarnation);
      assert.equal(assembly.getReadySessionId(), undefined);
      assert.equal(await discover(target, () => true), undefined);
      await lifecycle.onSessionStart(sessionId);
      assert.equal(lifecycle.getJournalBindingKey(), sourceKey);
    };
    assert.ok(await assembly.registration.registerWithLeader(ctx, leader.lock, { target: { chatId: 7, threadId: 41 } }));
    assert.equal(assembly.getReadySessionId(), sessionId);
    journal.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    worker.signal();
    await worker.waitForDrain();
    const [item] = store.getQueuedItems();
    assert.ok(item && lifecycle.isItemReady(item));
    const client = { instanceId, createRequestId, timeoutMs: 3500, socketPath: getLeaderSocketPath,
      getAuthSecret: control.getActiveAuthSecret, getRegistrationGeneration: state.getGeneration };
    const send = createTelegramBusFollowerQueueHandoffClient(client);
    let stages = 0, removals = 0, retained = 0, offers = 0;
    let offeredId: string | undefined;
    const admission = createTelegramUpdateAdmissionRuntimeBinding<string>({ isFollowerRegistered: state.isRegistered });
    admission.bind({ follower: lifecycle, leader: createTelegramUpdateAdmissionLifecycleRuntime<string>({
      resolveBinding: () => undefined, createWorker: () => assert.fail("No leader worker in the donor"),
    }) });
    const { captureDonorAuthority } = createTelegramBusQueueJournalAuthority({
      instanceId, registrationState: state, session: { getGeneration: () => 1,
        isCurrent: (ctx: string, generation) => ctx === sessionId && generation === 1 },
      transport: { getStamp: () => 1, isActive: stamp => stamp === 1 },
      getSessionId: () => sessionId, getWorkspaceCwd: () => "/donor", getFollowerProfileKey: () => profileKey,
      getAdmissionProfileKey: () => createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken }),
      getCurrentLeaderEpoch: () => undefined, hasPublishedFollowerBinding: workspace.hasPublishedFollowerBinding,
      getDonorJournalKey: role => role === "follower" ? lifecycle.getJournalBindingKey() : undefined,
    });
    const canHandoffWithLeader = () => !!assembly.getReadySessionId() && hasTelegramBusCapability(state.getLeaderProtocol(), TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF);
    let lookups = 0, trailing: Promise<void> | undefined;
    const captured = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const reconcile = createTelegramQueueHandoffReconciliationRuntimeAssembly<string>({
      donorInstanceId: instanceId, createRequestId, ownsDirect: () => false, isFollowerRegistered: state.isRegistered,
      isBusEnabled: () => true, listFollowers: () => assert.fail("Follower must not rely on a local roster"),
      canHandoffWithLeader, captureDonorAuthority, admission,
      async discoverTarget(address, current) {
        lookups++;
        assert.deepEqual(address, target);
        assert.equal(!!journal.read().entries[0]?.queueHandoff, lookups === 3);
        const candidate = await discover(address, current);
        assert.ok(candidate);
        if (lookups === 1) {
          captured.resolve();
          await resume.promise;
          assert.equal(current(), false);
        }
        return candidate;
      },
      createRecipientJournalResolver: (key, session) => () => ({ recoveryKey: createTelegramUpdateJournalBindingKey({
        botIdentity, path: Paths.resolveTelegramSessionJournalPath(session, key, input.dir) }) }),
      queueStore: { ...store, setQueuedItems(items) {
        if (!items.includes(item)) removals++;
        store.setQueuedItems(items);
      } },
      createHandoffToken: () => { offers++; return "b".repeat(32); },
      routeThroughLeader: async () => assert.fail("Follower expected"),
      async stageThroughFollower(wire, assertRoute) {
        assert.ok(assertRoute);
        stages++;
        trailing = reconcile(sessionId);
        for (let i = 0; i < 32; i++) assert.equal(reconcile(sessionId), trailing);
        const before = journal.read();
        offeredId = before.entries[0]?.queueHandoff?.handoffId;
        assert.ok(offeredId);
        await assert.rejects(createTelegramBusFollowerQueueHandoffClient({ ...client, getAuthSecret: () => "wrong" })(wire), /Unauthorized/);
        await assert.rejects(createTelegramBusFollowerQueueHandoffClient({ ...client, getRegistrationGeneration: () => "stale" })(wire), /registration generation/);
        await assert.rejects(send({ ...wire, donorAcquisitionId: "wrong" }), /source/);
        assert.deepEqual(journal.read(), before);
        await assert.rejects(createTelegramBusFollowerQueueHandoffClient({ ...client, getRegistrationGeneration: () => "stale" })(wire, assertRoute), /route changed/);
        const ack = await send(wire, assertRoute);
        assert.deepEqual(ack.queueOwner, journal.read().entries[0]?.queueOwner);
        return ack;
      },
      recordRuntimeEvent(_, error, details) {
        if (!input.lost || details?.cancelled !== false) throw error;
        retained++;
      },
    });
    // Registration and a real heartbeat prove election visibility, not peer routing authority.
    const timeout = setTimeout(() => heartbeat.reject(new Error("Missing donor heartbeat")), 2000);
    try { await heartbeat.promise; } finally { clearTimeout(timeout); }
    assert.ok(state.getEligibleElectionSlots().includes("B"));
    assert.ok(canHandoffWithLeader());
    assert.ok(captureDonorAuthority(sessionId, "follower")?.(sourceKey));
    assert.ok(hasTelegramBusCapability(state.getLeaderProtocol(), TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET));
    let triggered: Promise<void> | undefined;
    binding.set(current => triggered = reconcile(current));
    const previous = state.getGeneration();
    const older = reconcile(sessionId);
    await Promise.race([captured.promise, older.then(() => assert.fail("Missing initial discovery"))]);
    prepare = async () => {
      assert.equal(assembly.getReadySessionId(), undefined);
      await lifecycle.onTransportChanged(sessionId);
      assert.ok(lifecycle.isItemReady(item));
      assert.equal(lookups, 1);
    };
    assert.ok(await assembly.registration.registerWithLeader(ctx, leader.lock, { target: { chatId: 7, threadId: 41 } }));
    assert.notEqual(state.getGeneration(), previous);
    assert.ok(triggered);
    assert.equal(lookups, 1);
    resume.resolve();
    await Promise.all([older, triggered]);
    assert.ok(trailing);
    await trailing;
    assert.equal(lookups, 3);
    const accepted = journal.read().entries;
    assert.equal(accepted.length, 2);
    for (const entry of accepted) {
      assert.equal(entry.queueOwner?.handoffId, offeredId);
      assert.equal(entry.queueOwner?.instanceId, "recipient-process-b");
      assert.deepEqual(entry.queueOwner, accepted[0]!.queueOwner);
    }
    const check = () => {
      assert.deepEqual(executed, [1, 2]);
      assert.equal(lookups, 3);
      assert.equal(offers, 1);
      assert.deepEqual([stages, removals, retained], input.lost ? [1, 0, 1] : [1, 1, 0]);
      assert.equal(store.getQueuedItems().length, input.lost ? 1 : 0);
      if (input.lost) assert.equal(store.getQueuedItems()[0], item);
      assert.equal(lifecycle.isItemReady(item), false);
    };
    check();
    if (input.lost) {
      await reconcile(sessionId);
      check();
      process.stdout.write("frozen\n");
      await waitForFile(join(input.dir, "settled"));
      assert.deepEqual(journal.read().entries, []);
      worker.signal();
      await worker.waitForDrain();
      await reconcile(sessionId);
      check();
    }
    await lifecycle.onSessionShutdown();
  } finally {
    assembly.registration.stop();
    await assembly.receiver.stop();
    assert.equal(assembly.getReadySessionId(), undefined);
    assert.equal(control.getActiveAuthSecret(), undefined);
    assert.equal(await discover(target, () => true), undefined);
  }
}

const [path, mode = "observe", encodedInput] = process.argv.slice(2);
if (mode === "brokered-donor") {
  await sendBrokeredOffer(JSON.parse(encodedInput!));
} else if (mode === "transport-handoff") {
  if (!encodedInput) throw new Error("transport handoff input is required");
  await runTransportHandoff(JSON.parse(encodedInput) as TransportHandoffInput);
} else if (mode === "registration-recovery-race") {
  if (!encodedInput) throw new Error("registration recovery race input is required");
  await runRegistrationRecoveryRace(
    JSON.parse(encodedInput) as RegistrationRecoveryRaceInput,
  );
} else {
  if (!path) throw new Error("queue owner worker requires a journal path");
  const processBirthId = getTelegramProcessBirthIdentity(
    process.pid,
    "fixture-replacement",
  );
  const queueOwnerIdentity = {
    instanceId: `replacement-${process.pid}`,
    processId: process.pid,
    processBirthId,
    sessionGeneration: 1,
  };
  const journal = createTelegramUpdateJournalStore({
    path,
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "123:queue-owner-worker",
    }),
    queueRuntimeIdentity: {
      instanceId: queueOwnerIdentity.instanceId,
      processId: process.pid,
      processBirthId,
    },
  });
  let executionCount = 0;
  const receipt = {
    queueKind: "prompt" as const,
    receiptId: "process-a-receipt",
    sourceUpdateIds: [1],
  };
  const worker = createTelegramUpdateWorkerRuntime({
    journal,
    hasAuthority: () => true,
    getQueueOwnerIdentity: () => queueOwnerIdentity,
    executeUpdate() {
      executionCount += 1;
      return { kind: "complete" };
    },
  });

  worker.start("replacement-context");
  await worker.waitForDrain();
  worker.completeQueueReceipts({
    receipts: [receipt],
    ctx: "replacement-context",
    reason: "prompt-handoff",
  });
  await worker.waitForDrain();

  const foreignEntry = journal.read().entries[0];
  let directCompletionError: string | undefined;
  try {
    journal.completeQueued([
      {
        ...receipt,
        queueOwner: foreignEntry!.queueOwner!,
      },
    ]);
  } catch (error) {
    directCompletionError =
      error instanceof TelegramUpdateJournalError ? error.code : "unexpected";
  }
  let recoveryStatus: string | undefined;
  if (mode === "recover") {
    const recovered = journal.recoverDeadQueueOwner({
      ...receipt,
      deadOwner: foreignEntry!.queueOwner!,
      recoveryOwner: queueOwnerIdentity,
    });
    recoveryStatus = recovered.status;
    if (recovered.status === "recovered") {
      worker.signal();
      await worker.waitForDrain();
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      executionCount,
      foreignQueuedCount: worker.getState().foreignQueuedCount,
      queuedClaimCount: worker.getState().queuedClaimCount,
      entryCount: journal.read().entries.length,
      directCompletionError,
      recoveryStatus,
    })}\n`,
  );
  await worker.stop();
}
