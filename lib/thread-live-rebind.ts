/**
 * Telegram live Thread rebinding
 * Zones: telegram routing, thread ownership, cross-instance transfer
 * Owns leader-side Live Rebind selection, transfer coordination, recipient work inspection and old-Thread cleanup
 */

import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import type { TelegramConfigStore } from "./config.ts";
import * as Media from "./media.ts";
import * as Menu from "./menu.ts";
import * as Queue from "./queue.ts";
import * as Replies from "./replies.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import * as TelegramApi from "./telegram-api.ts";
import * as ThreadNaming from "./thread-naming.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Turns from "./turns.ts";
import * as WorkspaceIdentity from "./workspace-identity.ts";
import * as Threads from "./threads.ts";
import * as Updates from "./updates.ts";

export type TelegramRoutedMessage = {
  date?: number;
} & Updates.TelegramUpdateMessage &
  Media.TelegramMediaMessage &
  Media.TelegramMediaGroupMessage &
  Commands.TelegramCommandRuntimeMessage &
  Turns.TelegramTurnMessage;

type LocalLiveRebindCommand =
  | { kind: "template"; command: Commands.ParsedTelegramCommand; expandedSha256: string }
  | {
      kind: "continue" | "menu" | "abort" | "next" | "stop" | "help" | "name" | "confirmation" | "extension";
      command: Commands.ParsedTelegramCommand;
    };
type LiveRebindChoice =
  | LocalLiveRebindCommand
  | { kind: "prompt" }
  // Only syntax is known locally. The peer still prepares against its own registry.
  | { kind: "follower"; command: Commands.ParsedTelegramCommand };

export interface TelegramLiveRebindSelection<TMessage> {
  record: Threads.TelegramTopicTargetRecord;
  messages: TMessage[];
  readonly choice: LiveRebindChoice;
  readonly pollingChooser?: TelegramPollingRebindChooser;
  readonly pollingCallback?: string;
  extensionKind?: Commands.PreparedSelectedCommand["kind"];
  coordinator?: ReturnType<typeof createTelegramLiveRebindCoordinator>;
  commandCompletionWaited?: true;
  isCurrent?: () => boolean;
}

/** The part of one pending reroute chooser that Live Rebind reads. */
export interface TelegramLiveRebindPendingView<TMessage> {
  messages: TMessage[];
  dispatchKind: "prompt" | "command";
  liveRebind?: TelegramLiveRebindSelection<TMessage>;
}

/** Prepare the selected leader's exact retained originals; no copy, adoption, acceptance proof or dispatch. */
export function prepareTelegramLiveLeaderOriginal(input: {
  request: Threads.TelegramWorkspaceRestoreRequest;
  messages: readonly unknown[];
  isCurrent(): boolean;
}): Updates.TelegramLiveDeferredInputPreparation | undefined {
  const source = structuredClone(input.request.source),
    messages = [...input.messages];
  if (
    !input.isCurrent() ||
    input.request.owner.owner?.kind !== "leader" ||
    !isDeepStrictEqual(
      Updates.collectTelegramAdmissionSourceUpdateIds(messages),
      [...source.updateIds].sort((a, b) => a - b),
    )
  )
    return undefined;
  const originals = messages.map(Updates.inspectTelegramDeferredSource);
  if (
    originals.some(
      (original) =>
        !original ||
        original.journalBindingKey !== source.journalBindingKey ||
        original.completionSha256,
    )
  )
    return undefined;
  return Updates.prepareTelegramLiveDeferredInput(
    messages,
    input.isCurrent.bind(input),
  );
}

/**
 * Pure canonical read: exactly one live binding row for the request, relocated to its target, and exactly one active
 * owner claiming that slot or target. Callers add their own recipient/owner-kind/local checks; this grants nothing.
 */
function findRelocatedBindingOwner(
  view: Readonly<
    Pick<Threads.TelegramTopicTargetFile, "threads" | "workspaceBindings">
  >,
  request: Threads.TelegramWorkspaceRestoreRequest,
):
  | {
      row: Threads.TelegramWorkspaceThreadBinding;
      owner: Threads.TelegramTopicTargetRecord;
    }
  | undefined {
  const rows = (view.workspaceBindings ?? []).filter(
    (value) => value.bindingKey === request.binding.bindingKey,
  );
  const owners = view.threads.filter(
    (value) =>
      value.status === "active" &&
      (value.slot === request.binding.slot ||
        isDeepStrictEqual(value.target, request.target)),
  );
  const row = rows[0],
    owner = owners[0];
  return rows.length === 1 &&
    owners.length === 1 &&
    !!row &&
    !!owner &&
    row.sessionId === request.binding.sessionId &&
    row.cwd === request.binding.cwd &&
    row.slot === request.binding.slot &&
    row.inactiveSinceMs === undefined &&
    isDeepStrictEqual(row.target, request.target) &&
    owner.slot === request.binding.slot &&
    owner.profileKey === request.owner.profileKey &&
    isDeepStrictEqual(owner.target, request.target)
    ? { row, owner }
    : undefined;
}

export type TelegramLiveRebindCleanupIssue =
  | { status: "not-ready" }
  | {
      status: "finished";
      operationId: string;
      cleanup: ThreadReconciler.TelegramLiveRebindCleanupOutcome;
      recorded: boolean;
    };

/** Confirmed absence is an exact HTTP 400 deleted/missing Thread in a supergroup forum; private-chat unreachability stays unknown. */
function classifyLiveRebindCleanupFailure(
  error: unknown,
  target: { chatId: number },
): "absent" | "rejected" | "unknown" {
  if (
    error instanceof Error &&
    "status" in error &&
    error.status === 400 &&
    ThreadReconciler.isTelegramTopicDeletedErrorMessage(error.message)
  )
    return ThreadReconciler.isTelegramTopicDeletionConfirmed(target, error) ? "absent" : "unknown";
  return TelegramApi.isTelegramApiRequestRejected(error, "deleteForumTopic")
    ? "rejected"
    : "unknown";
}

/**
 * Default live-rebind cleanup pacing: quick early attempts, then minutely, within a 15-minute window. The first
 * delay is not cosmetic: a leader's detached command reply still needs the released, cleanup-free row.
 */
export const TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE = Object.freeze({
  delaysMs: Object.freeze([1_000, 2_000, 5_000, 10_000, 30_000]),
  intervalMs: 60_000,
  windowMs: 15 * 60_000,
});

/** Chooser-scoped saved command reference; it is never retained after the chooser record. */
type TelegramLiveRebindSelectedCommandReference = {
  operationId: string;
  preparedSource: Bus.TelegramBusPreparedCommandSource;
  selectedCommand: Bus.TelegramBusSelectedCommandInput;
};

/** Only correlation data lives on the Worker chooser, never the command carrier or coordinator. */
export interface TelegramPollingRebindChooser {
  readonly chooser: { chatId: number; threadId?: number; messageId: number };
  readonly selected?: number;
  readonly choices: {
    matchesCommandRestore(data: string, name: string, threadId: number, incarnation: string): boolean;
  };
  readonly sources: readonly { updateId: number }[];
  commandReference?: TelegramLiveRebindSelectedCommandReference;
}

/** One warm live attempt with independent leader input/cleanup grants and exact peer donor settlement; no startup recovery or legacy Restore ACK. */
type RebindStateEntry = (
  commit: (loan: NonNullable<Threads.TelegramWorkspaceRestoreAuthority["stateLoan"]>) => void,
  current: () => boolean,
) => void | Promise<void>;

export function createTelegramLiveRebindCoordinator(input: {
  enterState?: RebindStateEntry;
  /** Only the shared polling command path can confirm a late ACK outside the original admission. */
  lateAdmission?: TelegramLiveRebindRuntimeDeps<unknown>["runWorkspaceOperation"];
  request: Threads.TelegramWorkspaceRestoreRequest;
  /** Captures caller source/reference, admission, profile, transport and Pi lifetime. */
  authority: Threads.TelegramWorkspaceRestoreAuthority;
  messages: readonly unknown[];
  restoreStore: Threads.TelegramWorkspaceRestore;
  threadStore: Pick<
    Threads.TelegramTopicTargetStore,
    "withWorkspaceRestoreSnapshot" | "withBoundedWorkspaceRestoreSnapshot" | "withWorkspaceLiveRebindSnapshot"
  >;
  getRecipient():
    | (Threads.TelegramWorkspaceRestoreRecipient & { bindingKey: string })
    | undefined;
  leader?: {
    apply(
      intent: Threads.TelegramWorkspaceLiveRebindIntent,
      mode: "apply" | "inspect",
      isCurrent: () => boolean,
    ): Promise<void>;
    /** Synchronous local identity only; safe inside a Workspace publication fence. */
    isApplied(intent: Threads.TelegramWorkspaceLiveRebindIntent): boolean;
  } & (
    | {
        /** Confirm ordinary queue admission of these same bound messages, never handler replay. */
        continue(
          messages: readonly unknown[],
          isCurrent: () => boolean,
        ): Promise<boolean>;
        /** Observe only the same issued admission through its existing receipt owner; never re-enqueue. */
        observeAdmission?(): boolean;
        complete?: never;
      }
    | {
        /** Issue one semantic completion; the adapter owns detached delivery and errors, not a removal ACK. */
        complete(messages: readonly unknown[], isCurrent: () => boolean): void;
        continue?: never;
      }
  );
  follower?: {
    run: ReturnType<typeof Bus.createTelegramBusLiveRebindController>;
    /** Explicit staged singleton command branch; absence preserves ordinary live input behavior. */
    selectedCommand?: Bus.TelegramBusSelectedCommandInput;
  };
  /** Existing profile admission spans the applied recipient, fresh cleanup decision and one native input grant. */
  cleanupBeforeRelease?(intent: Threads.TelegramWorkspaceLiveRebindIntent, isCurrent: () => boolean): Promise<boolean>;
  /** Restore moves the tab to its new owner: once applied, show that owner's title (best-effort, never blocking). */
  retitle?: (isCurrent: () => boolean) => Promise<void>;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details: Record<string, unknown>,
  ) => void;
}) {
  const request = structuredClone(input.request),
    messages = [...input.messages];
  const executor = structuredClone(input.authority.executor),
    operatorUserId = input.authority.operatorUserId;
  const leader = input.leader && { ...input.leader },
    follower = input.follower,
    followerRun = follower?.run;
  const beforeCleanup = input.cleanupBeforeRelease;
  const selectedCommand =
      follower?.selectedCommand && structuredClone(follower.selectedCommand),
    held = selectedCommand;
  const observedRecipient = input.getRecipient(),
    recipient = observedRecipient && structuredClone(observedRecipient);
  const sources = messages.map(Updates.inspectTelegramDeferredSource);
  const originals =
    recipient?.kind === "follower"
      ? messages.map(Updates.inspectTelegramDeferredSourceSnapshot)
      : undefined;
  const fences = messages.map(Updates.getTelegramUpdateExecutionFence);
  const commandValid =
    follower?.selectedCommand === undefined ||
    (!!held &&
      recipient?.kind === "follower" &&
      isDeepStrictEqual(held.target, request.target) &&
      originals?.length === 1 &&
      Commands.isTelegramSelectedHeldOriginal(
        originals[0]?.update,
        held.target,
        operatorUserId,
        held.name,
      ));
  const valid =
    commandValid &&
    Threads.isTelegramWorkspaceRestoreRequest(request) &&
    !!recipient?.bindingKey &&
    Threads.isTelegramWorkspaceRestoreRecipient(
      recipient && {
        kind: recipient.kind,
        instanceId: recipient.instanceId,
        sessionId: recipient.sessionId,
        generation: recipient.generation,
      },
    ) &&
    recipient?.sessionId === request.binding.sessionId &&
    recipient?.instanceId === request.owner.instanceId &&
    recipient?.kind ===
      (request.owner.owner?.kind === "leader" ? "leader" : "follower") &&
    isDeepStrictEqual(
      Updates.collectTelegramAdmissionSourceUpdateIds(messages),
      request.source.updateIds,
    ) &&
    sources.length === request.source.updateIds.length &&
    sources.every(
      (source) =>
        source &&
        !source.completionSha256 &&
        source.journalBindingKey === request.source.journalBindingKey,
    ) &&
    (!originals ||
      originals.every(
        (original, index) =>
          original &&
          isDeepStrictEqual(original.source, sources[index]) &&
          original.update.update_id === original.source.updateId,
      )) &&
    fences.every((fence) => fence && fence.signal === fences[0]?.signal);
  let lateDeadline = 0, observingLate = false, acknowledgementSeen = false;
  const current = () =>
    (!observingLate || performance.now() < lateDeadline) &&
    valid &&
    (!held ||
      (input.follower === follower &&
        follower?.run === followerRun &&
        isDeepStrictEqual(follower?.selectedCommand, selectedCommand))) &&
    input.authority.isCurrent() &&
    input.authority.operatorUserId === operatorUserId &&
    isDeepStrictEqual(input.authority.executor, executor) &&
    isDeepStrictEqual(input.getRecipient(), recipient) &&
    messages.every(
      (message, index) =>
        Updates.getTelegramUpdateExecutionFence(message) === fences[index] &&
        fences[index]?.isCurrent() === true,
    );
  const sourceSaved = () =>
    current() &&
    messages.every((message, index) =>
      isDeepStrictEqual(
        Updates.inspectTelegramDeferredSource(message),
        sources[index],
      ),
    );
  const authority = { executor, operatorUserId, isCurrent: current };
  // Only wait for State before the CAS. Never repeat an entered mutation or
  // keep the loan across an IPC call, recipient wake or donor settlement.
  const advance = (
    expected: Threads.TelegramWorkspaceLiveRebindIntent,
    step: "release" | "issue-input" | "accept-input",
    grant = authority,
  ) => {
    const store = input.restoreStore;
    if (!input.enterState || recipient?.kind !== "follower")
      return store.advanceLiveRebind(expected, step, grant);
    let next: Threads.TelegramWorkspaceLiveRebindIntent | undefined;
    const waiting = input.enterState(stateLoan => {
      next = store.advanceLiveRebind(expected, step, { ...grant, stateLoan });
    }, () => input.restoreStore === store && grant.isCurrent());
    return waiting ? waiting.then(() => next) : next;
  };
  const retained = () => {
    if (!current()) return undefined;
    const intent = input.restoreStore
      .listLiveRebindings()
      .find((value) => value.request.operationId === request.operationId);
    return current() &&
      intent &&
      isDeepStrictEqual(intent.request, request) &&
      intent.operatorUserId === operatorUserId &&
      isDeepStrictEqual(intent.executor, executor) &&
      isDeepStrictEqual(intent.recipient, {
        kind: recipient!.kind,
        instanceId: recipient!.instanceId,
        sessionId: recipient!.sessionId,
        generation: recipient!.generation,
      })
      ? intent
      : undefined;
  };
  const checkCanonical = (expected: Threads.TelegramWorkspaceLiveRebindIntent, entry: "immediate" | "bounded" | "state-held" = "immediate") => {
    const waitForEntry = entry === "bounded";
    const { threadStore, restoreStore } = input;
    const bounded = threadStore.withBoundedWorkspaceRestoreSnapshot, read = restoreStore.listLiveRebindings;
    const proofCurrent = waitForEntry ? () => current() &&
      input.threadStore === threadStore && threadStore.withBoundedWorkspaceRestoreSnapshot === bounded &&
      input.restoreStore === restoreStore && restoreStore.listLiveRebindings === read : current;
    if (!proofCurrent()) return false;
    let confirmed = false;
    const observe: Parameters<typeof input.threadStore.withWorkspaceRestoreSnapshot>[1] = snapshot => {
      // Read the exact intent and its binding from the same State frame, not across a concurrent rename.
      if (!isDeepStrictEqual(retained(), expected)) return;
      const owner = findRelocatedBindingOwner(snapshot, request)?.owner;
      confirmed =
        proofCurrent() &&
        owner?.instanceId === recipient!.instanceId &&
        isDeepStrictEqual(owner.owner, request.owner.owner);
    };
    const waiting = waitForEntry
      ? bounded.call(threadStore, expected, observe, proofCurrent)
      : entry === "state-held"
        ? threadStore.withWorkspaceLiveRebindSnapshot(expected, observe)
        : threadStore.withWorkspaceRestoreSnapshot(expected, observe);
    const finish = () => confirmed && proofCurrent();
    return waiting
      ? waiting.then(() => finish() && isDeepStrictEqual(retained(), expected) && proofCurrent())
      : finish();
  };
  const canonical = (expected: Threads.TelegramWorkspaceLiveRebindIntent) => checkCanonical(expected) === true;
  // A committed transition does not reserve State for the next proof. Wait only
  // for entry to that observation, never replay the transition or recipient RPC.
  const transitionProof = (expected: Threads.TelegramWorkspaceLiveRebindIntent) =>
    checkCanonical(expected, held && recipient?.kind === "follower" && input.enterState ? "bounded" : "immediate");
  let preparation: Updates.TelegramLiveDeferredInputPreparation | undefined;
  let saved = false,
    commitIssued = false,
    applyIssued = false,
    retitleIssued = false,
    peerReleaseIssued = false,
    donorSettlementAttempted = false,
    continuationIssued = false,
    cleanupBeforeReleaseIssued = false,
    cleanupBeforeReleaseDecided = false,
    released = false,
    advancing = false;
  let preparedSource: Bus.TelegramBusPreparedCommandSource | undefined;
  const runFollower = async (
    mode?: "apply" | "inspect" | "release" | "observe-command",
  ) => {
    if (!input.follower || !recipient || !current()) return undefined;
    const run = held ? followerRun! : input.follower.run;
    return run.call(input.follower, {
      operationId: request.operationId,
      instanceId: recipient.instanceId,
      sessionId: recipient.sessionId,
      recipientBindingKey: recipient.bindingKey,
      isCurrent: current,
      ...(observingLate ? { observationDeadline: lateDeadline } : {}),
      ...(held
        ? {
            selectedCommand: structuredClone(selectedCommand!),
            ...(preparedSource
              ? { preparedSource: { ...preparedSource } }
              : {}),
          }
        : {}),
      ...(mode
        ? {
            mode,
            sourceUpdateIds: request.source.updateIds,
            slot: request.binding.slot!,
            target: request.target,
            oldTarget: request.binding.target,
          }
        : {
            updates: originals!.map((original) =>
              structuredClone(original!.update),
            ),
          }),
    });
  };
  const matches = (observation: Awaited<ReturnType<typeof runFollower>>) =>
    !!observation &&
    current() &&
    observation.operationId === request.operationId &&
    isDeepStrictEqual(observation.sourceUpdateIds, request.source.updateIds) &&
    isDeepStrictEqual(observation.selectedCommand, selectedCommand) &&
    (held
      ? !preparedSource ||
        isDeepStrictEqual(observation.preparedSource, preparedSource)
      : observation.preparedSource === undefined) &&
    isDeepStrictEqual(observation.recipient, {
      instanceId: recipient!.instanceId,
      sessionId: recipient!.sessionId,
      generation: recipient!.generation,
      bindingKey: recipient!.bindingKey,
    });
  const acceptInput = (expected: Threads.TelegramWorkspaceLiveRebindIntent) => {
    if (!expected.inputRelease || expected.inputRelease === "accepted") return expected;
    let accepted: Threads.TelegramWorkspaceLiveRebindIntent | undefined;
    try { accepted = input.restoreStore.advanceLiveRebind(expected, "accept-input", authority); }
    catch { accepted = retained(); }
    // A follower's final proof can wait for State entry; local continuation is synchronous.
    return accepted?.inputRelease === "accepted" && (recipient!.kind === "follower" || canonical(accepted)) ? accepted : undefined;
  };
  const releaseFollower = async (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
  ): Promise<"unknown" | "released"> => {
    if (!held || !peerReleaseIssued) {
      peerReleaseIssued = true;
      if (held && input.lateAdmission) lateDeadline = performance.now() + Bus.TELEGRAM_BUS_FOLLOWER_CONTROL_TIMEOUT_MS;
      const observation = await runFollower("release");
      if (
        !matches(observation) ||
        observation?.status !== "released" ||
        !("action" in observation) ||
        observation.action !== "release"
      )
        return "unknown";
      const proof = checkCanonical(intent, "bounded");
      if (!(proof instanceof Promise ? await proof : proof)) return "unknown";
    }
    if (held) {
      const observation = await runFollower("observe-command");
      if (
        !matches(observation) ||
        observation?.status !== "command-observed" ||
        !("command" in observation) ||
        observation.command !== "completed" ||
        !preparedSource ||
        !isDeepStrictEqual(observation.sourceAck, preparedSource)
      )
        return "unknown";
      acknowledgementSeen = true;
      // The exact ACK is already validated. Only State entry may wait; neither the RPC nor donor settlement is repeated.
      const proof = checkCanonical(intent, "bounded");
      if (!(proof instanceof Promise ? await proof : proof)) return "unknown";
    }
    if (observingLate) {
      // The round trip never holds the profile gate. Recheck the exact issued intent under a fresh lease.
      return input.lateAdmission!({
        operationId: `live-command-ack-${request.operationId}`, operationKind: "workspace.live-rebind-command-ack",
        scopes: [{ kind: "profile" }],
        assertCurrent() { if (!current()) throw new Error("Late command observation expired."); },
      }, async () => {
        const proof = checkCanonical(intent, "bounded");
        return (proof instanceof Promise ? await proof : proof) && current() ? settleFollower(intent) : "unknown";
      });
    }
    return settleFollower(intent);
  };
  const settleFollower = async (intent: Threads.TelegramWorkspaceLiveRebindIntent): Promise<"unknown" | "released"> => {
    let accepted: Threads.TelegramWorkspaceLiveRebindIntent | undefined;
    if (intent.inputRelease === "issued" && input.enterState) {
      try { accepted = await advance(intent, "accept-input"); }
      catch { accepted = retained(); }
      if (accepted?.inputRelease !== "accepted") return "unknown";
    } else accepted = acceptInput(intent);
    if (!accepted) return "unknown";
    donorSettlementAttempted = true;
    if (accepted.inputRelease === "accepted" && !await checkCanonical(accepted, "bounded")) return "unknown";
    // The polling donor verifies the exact intent inside its own State → journal transaction.
    const settlement = preparation?.settleTransferred(scope => checkCanonical(accepted, scope) === true);
    if ((settlement instanceof Promise ? await settlement : settlement) !== "settled") return "unknown";
    released = true;
    return "released";
  };
  const observeCommandCompletion = (): "unknown" | "released" => {
    const intent = retained();
    if (
      !intent ||
      !Threads.isTelegramLiveRebindInputAuthorized(intent) ||
      !canonical(intent) ||
      !leader?.isApplied(intent)
    )
      return "unknown";
    const completions = messages.map(
      Updates.inspectTelegramDeferredSourceCompletion,
    );
    const completed = completions.every(
      (completion, index) =>
        completion && isDeepStrictEqual(completion, sources[index]),
    ) &&
      current() &&
      canonical(intent) &&
      leader.isApplied(intent) && current();
    return completed && acceptInput(intent) ? "released" : "unknown";
  };
  return {
    /** Correlation only; a later cleanup attempt rereads and revalidates the canonical row itself. */
    operationId: request.operationId,
    /** Body-free copy of the authenticated saved command reference: correlation only, never authority, an ACK or a cleanup permit. */
    selectedCommandReference():
      TelegramLiveRebindSelectedCommandReference | undefined {
      return held && preparedSource
        ? {
            operationId: request.operationId,
            selectedCommand: structuredClone(selectedCommand!),
            preparedSource: { ...preparedSource },
          }
        : undefined;
    },
    /** Observe only an already-issued leader command; never prepares, relocates or executes input. */
    observeCommandCompletion(): "unknown" | "released" | undefined {
      if (!continuationIssued || !leader?.complete) return undefined;
      if (!current()) return "unknown";
      try { return observeCommandCompletion(); }
      catch (error) {
        input.recordRuntimeEvent?.("telegram", error, { phase: "live-rebind-command-observation" });
        return "unknown";
      }
    },
    /** One warm observation chain, never a new command, release attempt or admission fallback. */
    async observeLateCommand(): Promise<boolean> {
      if (!input.lateAdmission || !held || !peerReleaseIssued || !isDeepStrictEqual(preparedSource, sources[0]) ||
          released || advancing || observingLate || acknowledgementSeen || donorSettlementAttempted) return false;
      observingLate = true;
      advancing = true;
      const signal = fences[0]!.signal;
      try {
        for (const wait of [1000, 2000, 4000]) {
          if (!current() || signal.aborted || performance.now() + wait >= lateDeadline) return false;
          await delay(wait, undefined, { signal, ref: false });
          const issued = retained();
          if (!issued || issued.inputRelease !== "issued" || !Threads.isTelegramLiveRebindInputAuthorized(issued)) return false;
          // Wait only before snapshot entry, within the original observation deadline.
          const proof = checkCanonical(issued, "bounded");
          if (!(proof instanceof Promise ? await proof : proof) || !current() || signal.aborted) return false;
          if (await releaseFollower(issued) === "released") return true;
          if (acknowledgementSeen || donorSettlementAttempted) return false;
        }
      } catch (error) {
        if (!signal.aborted) input.recordRuntimeEvent?.("telegram", error, { phase: "live-rebind-command-observation" });
      } finally {
        advancing = false;
      }
      return false;
    },
    async advance(): Promise<"protected" | "unknown" | "released"> {
      if (advancing || !current()) return "protected";
      if (released) return "released";
      if (
        (continuationIssued &&
          !leader?.complete &&
          !leader?.observeAdmission) ||
        donorSettlementAttempted
      )
        return "unknown";
      advancing = true;
      try {
        // Completion consumes source inspection; only the issued worker ACK can resolve it, without replay.
        if (continuationIssued) {
          if (leader?.complete) return observeCommandCompletion();
          const intent = retained();
          if (
            !intent ||
            !Threads.isTelegramLiveRebindInputAuthorized(intent) ||
            !canonical(intent) ||
            !leader?.isApplied(intent) ||
            !leader.observeAdmission?.() ||
            !current() ||
            !canonical(intent) ||
            !leader.isApplied(intent)
          )
            return "unknown";
          if (!acceptInput(intent)) return "unknown";
          released = true;
          return "released";
        }
        // A shared polling row may already be queued or removed by the peer.
        // Reobserve only its exact command ACK; never repeat release or infer success from absence.
        if (held && peerReleaseIssued && isDeepStrictEqual(preparedSource, sources[0])) {
          if (input.lateAdmission) return "unknown";
          const issued = retained();
          return issued && Threads.isTelegramLiveRebindInputAuthorized(issued) && canonical(issued)
            ? await releaseFollower(issued)
            : "protected";
        }
        if (!sourceSaved()) return "protected";
        if (!saved) {
          if (recipient!.kind === "leader") {
            if (!leader || !!leader.continue === !!leader.complete)
              return "protected";
            preparation ??= prepareTelegramLiveLeaderOriginal({
              request,
              messages,
              isCurrent: current,
            });
            if (!preparation?.confirmSaved()) return "protected";
          } else {
            if (!input.follower) return "protected";
            preparation ??= Updates.prepareTelegramLiveDeferredInput(
              messages,
              current,
            );
            if (!preparation?.confirmSaved()) return "protected";
            const observation = await runFollower();
            if (
              !matches(observation) ||
              observation?.status !== "saved" ||
              !sourceSaved()
            )
              return "unknown";
            if (held) {
              const proof = observation.preparedSource;
              if (
                !proof ||
                Object.keys(proof).some(
                  (key) =>
                    !["journalBindingKey", "updateId", "sourceSha256"].includes(
                      key,
                    ),
                ) ||
                proof.journalBindingKey !== recipient!.bindingKey ||
                (recipient!.bindingKey === request.source.journalBindingKey && !isDeepStrictEqual(proof, sources[0])) ||
                proof.updateId !== request.source.updateIds[0] ||
                typeof proof.sourceSha256 !== "string" ||
                !/^[a-f0-9]{64}$/.test(proof.sourceSha256)
              )
                return "unknown";
              preparedSource = { ...proof };
            }
          }
          saved = true;
        }
        if (!sourceSaved() || (preparation && !preparation.confirmSaved()))
          return "protected";
        // A lost commit reply permits exact readback, never another relocation in this warm attempt.
        let intent = retained();
        if (!intent) {
          if (commitIssued) return "unknown";
          commitIssued = true;
          intent = await input.restoreStore.commitLiveRebind(
            request,
            {
              kind: recipient!.kind,
              instanceId: recipient!.instanceId,
              sessionId: recipient!.sessionId,
              generation: recipient!.generation,
            },
            authority,
            beforeCleanup ? { holdInput: true } : undefined,
          );
        } else if (!commitIssued) return "protected";
        if (!intent || !sourceSaved()) return "protected";
        const bindingProof = intent.phase === "rebound" ? transitionProof(intent) : canonical(intent);
        if (
          !(bindingProof instanceof Promise ? await bindingProof && sourceSaved() : bindingProof) ||
          (intent.phase === "finished" && !cleanupBeforeReleaseIssued) ||
          (intent.cleanup && intent.inputRelease === undefined)
        )
          return "protected";
        // A released peer may already have completed its sources; only its retained settlement can reobserve that outcome.
        if (recipient!.kind === "follower" && peerReleaseIssued)
          return Threads.isTelegramLiveRebindInputAuthorized(intent)
            ? await releaseFollower(intent)
            : "protected";
        const mode =
          applyIssued || intent.phase === "released" || intent.phase === "finished" ? "inspect" : "apply";
        applyIssued = true;
        if (recipient!.kind === "leader") {
          await leader!.apply(structuredClone(intent), mode, current);
          if (!current() || !canonical(intent) || !leader!.isApplied(intent))
            return "unknown";
        } else {
          const observation = await runFollower(mode);
          if (
            !matches(observation) ||
            observation?.status !== "applied" ||
            !("target" in observation) ||
            !isDeepStrictEqual(observation.target, request.target) ||
            observation.slot !== request.binding.slot ||
            !await checkCanonical(intent, "bounded")
          )
            return "unknown";
        }
        if (!sourceSaved() || (preparation && !preparation.confirmSaved()))
          return "protected";
        if (input.retitle && !retitleIssued) {
          retitleIssued = true;
          try {
            await input.retitle(current);
          } catch (error) {
            input.recordRuntimeEvent?.("telegram", error, {
              phase: "live-rebind-title",
            });
          }
          if (!current() || !await checkCanonical(intent, "bounded")) return "unknown";
        }
        if (intent.phase === "rebound") {
          const expected = intent;
          const releasing = advance(
            expected,
            "release",
            recipient!.kind === "leader"
              ? {
                  ...authority,
                  isCurrent: () => current() && leader!.isApplied(expected),
                }
              : authority,
          );
          if (releasing instanceof Promise) await releasing;
          intent = retained();
        }
        if (
          !intent ||
          (intent.phase !== "released" && !(intent.phase === "finished" && intent.inputRelease === "held")) ||
          (intent.cleanup && intent.inputRelease === undefined)
        )
          return "protected";
        const releaseProof = transitionProof(intent);
        if (!(releaseProof instanceof Promise ? await releaseProof : releaseProof)) return "protected";
        if (beforeCleanup) {
          if (!cleanupBeforeReleaseIssued) {
            cleanupBeforeReleaseIssued = true;
            cleanupBeforeReleaseDecided = await beforeCleanup(intent, current);
          }
          intent = retained();
          if (!cleanupBeforeReleaseDecided && intent?.phase !== "finished") return "unknown";
          if (!intent) return "unknown";
          const cleanupProof = transitionProof(intent);
          if (!(cleanupProof instanceof Promise ? await cleanupProof : cleanupProof) ||
            (recipient!.kind === "leader" && !leader!.isApplied(intent)) ||
            intent.inputRelease !== "held" || intent.cleanup === "issued") return "unknown";
          let issued: Threads.TelegramWorkspaceLiveRebindIntent | undefined;
          try {
            const issuing = advance(intent, "issue-input");
            issued = issuing instanceof Promise ? await issuing : issuing;
          }
          catch { issued = retained(); }
          if (!issued || issued.inputRelease !== "issued") return "unknown";
          const issueProof = transitionProof(issued);
          if (!(issueProof instanceof Promise ? await issueProof : issueProof)) return "unknown";
          intent = issued;
        }
        if (recipient!.kind === "leader") {
          const expected = intent;
          if (
            !preparation?.beginRelease(
              () => canonical(expected) && leader!.isApplied(expected),
            )
          )
            return "protected";
          continuationIssued = true;
          const canContinue = () => {
            const observed = expected.inputRelease ? retained() : expected;
            return current() && !!observed &&
              (!expected.inputRelease || (observed.inputRelease === "issued" || observed.inputRelease === "accepted")) &&
              canonical(observed) && leader!.isApplied(observed);
          };
          if (leader!.complete) {
            leader!.complete([...messages], canContinue);
            // The detached native producer has taken this one input grant; its source ACK remains a separate observation.
            if (!acceptInput(intent)) return "unknown";
            return observeCommandCompletion();
          }
          if (!(await leader!.continue!(messages, canContinue)))
            return "unknown";
          if (!acceptInput(intent)) return "unknown";
        } else return await releaseFollower(intent);
        if (!current()) return "unknown";
        released = true;
        return "released";
      } catch (error) {
        input.recordRuntimeEvent?.("telegram", error, {
          phase: "live-rebind-routing",
        });
        return "unknown";
      } finally {
        advancing = false;
      }
    },
  };
}

/** Routing ports shared with Live Rebind; the inbound route dependencies extend this contract. */
export interface TelegramLiveRebindRuntimeDeps<TContext> {
  enterState?: RebindStateEntry;
  configStore: Pick<
    TelegramConfigStore,
    "get" | "getAllowedUserId" | "persistAllowedUserId" | "persist"
  > & { set?: TelegramConfigStore["set"] };
  callApi?: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  getCurrentInstanceId?: () => string | undefined;
  getAdmissionScope?: () => string | undefined;
  getAdmissionJournalBinding?: () => string | undefined;
  getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"];
  getCurrentLeaderEpoch?: () => number | string | undefined;
  setCurrentLeaderIdentity?: (identity: {
    target: Queue.TelegramQueueTarget;
    slot?: string;
    threadName?: string;
  }) => void;
  getWorkspaceRestoreStore?: () => Threads.TelegramWorkspaceRestore | undefined;
  /** Present when this composition supports Live Rebind. Its result checks current transport ownership, not protocol support. */
  hasWorkspaceLiveRebindAuthority?: () => boolean;
  canUsePreDispatchRebind?: (recipient?: Threads.TelegramWorkspaceRestoreRecipient) => boolean;
  liveRebindCleanupSchedule?: {
    delaysMs: readonly number[];
    intervalMs: number;
    windowMs: number;
  };
  getSessionGeneration?: () => number;
  workspaceRestoreRecipient?: {
    getSessionId: (ctx: TContext) => string | undefined;
    getCwd: (ctx: TContext) => string | undefined;
    getLeaderIdentity: Threads.TelegramLeaderThreadStateRuntime["getIdentity"];
    /** Read-only current leader work; source/chooser lifetime is not recipient authority. */
    observeLeaderWork?: (
      oldTarget: Queue.TelegramQueueTarget & { threadId: number },
      ctx: TContext,
    ) => Bus.TelegramBusLiveRebindWorkState;
    followerRegistry: Pick<Bus.TelegramBusFollowerRegistry, "get" | "register">;
    liveFollower?: {
      /** Pure trusted assembly availability (Commands/native/menu and local protocol), never future target activation. */
      isSelectedCommandAvailable?(
        follower: Readonly<Bus.TelegramBusFollowerView>,
        name: string,
      ): boolean;
      /** Exact session journal identity from the existing registration/journal owners, never the profile routing key. */
      getJournalBindingKey(
        follower: Bus.TelegramBusFollowerView,
      ): string | undefined;
      run: ReturnType<typeof Bus.createTelegramBusLiveRebindController>;
    };
  };
  telegramQueueStore: Queue.TelegramQueueStateStore<TContext>;
  openSettingsMenu?: (
    chatId: number,
    replyToMessageId: number | undefined,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  threadStore?: Threads.TelegramTopicTargetStore;
  runWorkspaceOperation?: <T>(
    input: {
      assertCurrent?: () => void;
      operationId: string;
      operationKind: string;
      scopes: readonly [{ kind: "profile" }];
    },
    operation: () => Promise<T>,
  ) => Promise<T>;
  isContextActive?: (ctx: TContext) => boolean;
  cancelNextDispatchAnnouncement?: () => void;
  sendInteractiveMessage?: (
    chatId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: Menu.TelegramReplyMarkup,
    options?: Replies.TelegramUiReplyTargetOptions,
  ) => Promise<number | undefined>;
  /** Captures independent recipient authority, never the source execution or dialog handle. */
  captureThreadNameRecipientAuthority?: (
    target: Queue.TelegramQueueTarget,
    ctx: TContext,
  ) => (() => void) | undefined;
  renameCurrentThread?: Commands.TelegramThreadDisplayNameRenamePort;
  isIdle: (ctx: TContext) => boolean;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramLiveRebindRuntimePorts<
  TMessage extends TelegramRoutedMessage,
  TContext,
> {
  readonly commandHandler: ReturnType<
    typeof Commands.createTelegramCommandHandlerTargetRuntime<TMessage, TContext>
  >;
  continueLiveRebindInput(
    originals: readonly TMessage[],
    ctx: TContext,
    selectedTarget: Queue.TelegramQueueTarget & { threadId: number },
    isCurrent: () => boolean,
    generated?: {
      prompt: string;
      assertRegistrationCurrent(): void;
      onQueued(turn: Queue.PendingTelegramTurn): void;
    },
  ): Promise<boolean>;
  expandPromptTemplateCommand(name: string, args: string): string | undefined;
  pendingUnboundReroutes: ReadonlyMap<string, TelegramLiveRebindPendingView<TMessage>>;
  restoreSettlementTasks: Set<Promise<void>>;
}

// The transport owns the chooser, not a local Pi queue or command producer.
type RebindDeps<C> = Omit<TelegramLiveRebindRuntimeDeps<C>, "configStore" | "telegramQueueStore" | "isIdle"> & {
  isIdle?: (ctx: C) => boolean;
  configStore: Pick<TelegramConfigStore, "getAllowedUserId">;
  telegramQueueStore?: Queue.TelegramQueueStateStore<C>;
};
type RebindPorts<M extends TelegramRoutedMessage, C> = TelegramLiveRebindRuntimePorts<M, C> |
  {
    pollingChoosers: ReadonlyMap<number, { expiresAtMs: number; view?: TelegramPollingRebindChooser }>;
    restoreSettlementTasks: Set<Promise<void>>;
  };

interface TelegramLiveRebindRecipientInspectionContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
> {
  readonly deps: RebindDeps<TContext>;
  readonly links: RebindPorts<TMessage, TContext>;
}

function createTelegramLiveRebindRecipientInspection<
  TContext,
  TMessage extends TelegramRoutedMessage,
>(
  context: TelegramLiveRebindRecipientInspectionContext<TContext, TMessage>,
) {
  const { deps, links } = context;
  function inspectLiveRebindRecipient(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
    mode: "work",
  ): Promise<Bus.TelegramBusLiveRebindWorkObservation | undefined>;
  function inspectLiveRebindRecipient(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
    mode: "cleanup" | "follower-cleanup",
  ): Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
  function inspectLiveRebindRecipient(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
    mode: "issue" | "follower-issue",
    admittedOrigin?: () => boolean,
  ): Promise<TelegramLiveRebindCleanupIssue | undefined>;
  async function inspectLiveRebindRecipient(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
    mode: "work" | "cleanup" | "follower-cleanup" | "issue" | "follower-issue",
    admittedOrigin?: () => boolean,
  ): Promise<
    | Bus.TelegramBusLiveRebindWorkObservation
    | ThreadReconciler.TelegramLiveRebindCleanupPreparation
    | TelegramLiveRebindCleanupIssue
    | undefined
  > {
    const ports = deps.workspaceRestoreRecipient,
      threads = deps.threadStore,
      store = deps.getWorkspaceRestoreStore?.();
    const followerMode =
        mode === "follower-cleanup" || mode === "follower-issue",
      cleanupMode = mode !== "work";
    const issueMode = mode === "issue" || mode === "follower-issue",
      callApi = deps.callApi;
    const collector = ports?.observeLeaderWork,
      peer = ports?.liveFollower,
      peerRun = peer?.run,
      peerJournal = peer?.getJournalBindingKey;
    const run = deps.runWorkspaceOperation;
    if (
      !ports ||
      !threads ||
      !store ||
      (followerMode ? !peer || !peerRun || !peerJournal : !collector) ||
      !run ||
      (issueMode && !callApi) ||
      deps.isContextActive?.(ctx) !== true
    ) {
      return undefined;
    }
    try {
      const expected = structuredClone(intent),
        { request, recipient, executor } = expected;
      const instanceId = deps.getCurrentInstanceId?.(),
        epoch = deps.getCurrentLeaderEpoch?.(),
        generation = deps.getSessionGeneration?.();
      const operatorUserId = deps.configStore.getAllowedUserId(),
        scope = deps.getAdmissionScope?.(),
        journalBindingKey = deps.getAdmissionJournalBinding?.();
      const sessionId = ports.getSessionId(ctx),
        cwd = ports.getCwd(ctx),
        snapshot = threads.withWorkspaceLiveRebindSnapshot;
      const protection = threads.isWorkspaceLiveRebindCleanupTargetProtected;
      if (cleanupMode && typeof protection !== "function") return undefined;
      const registered = followerMode
        ? ports.followerRegistry.get(recipient.instanceId)
        : undefined;
      const follower = registered && structuredClone(registered),
        registry = ports.followerRegistry;
      const recipientJournalKey = follower && peerJournal?.call(peer, follower);
      // Retain correlation only for the lifetime of the chooser, not the cleanup schedule.
      const findReference = () => {
        if (!followerMode) return undefined;
        const references = "pollingChoosers" in links
          ? Array.from(links.pollingChoosers.values(), slot =>
              Date.now() < slot.expiresAtMs ? slot.view?.commandReference : undefined)
          : Array.from(links.pendingUnboundReroutes.values(), pending =>
              pending.liveRebind?.coordinator?.selectedCommandReference());
        const found = references.filter(value => value?.operationId === request.operationId);
        return found.length === 1 ? found[0] : undefined;
      };
      const reference = structuredClone(findReference());
      const referenceMarker = reference?.selectedCommand;
      if (
        reference &&
        (request.source.updateIds.length !== 1 ||
          !referenceMarker ||
          !isDeepStrictEqual(referenceMarker.target, request.target) ||
          reference.preparedSource.updateId !== request.source.updateIds[0] ||
          reference.preparedSource.journalBindingKey !== recipientJournalKey)
      )
        return undefined;
      if (
        expected.kind !== "live-rebind" ||
        expected.phase !== "released" ||
        expected.cleanup ||
        recipient.kind !== (followerMode ? "follower" : "leader") ||
        !instanceId ||
        epoch === undefined ||
        generation === undefined ||
        !Number.isSafeInteger(generation) ||
        generation < 0 ||
        !scope ||
        !journalBindingKey ||
        !sessionId ||
        !cwd ||
        operatorUserId !== expected.operatorUserId ||
        executor.instanceId !== instanceId ||
        executor.leaderEpoch !== String(epoch) ||
        request.source.journalBindingKey !== journalBindingKey ||
        request.binding.sessionId !== recipient.sessionId ||
        !request.binding.slot ||
        request.owner.instanceId !== recipient.instanceId ||
        (followerMode
          ? request.owner.owner?.kind !== "manual-follower" ||
            !follower?.registrationGeneration ||
            !follower.registrationIncarnation ||
            !follower.profileKey ||
            follower.profileKey !== request.owner.profileKey ||
            follower.sessionId !== recipient.sessionId ||
            follower.registrationGeneration !== recipient.generation ||
            !follower.cwd ||
            WorkspaceIdentity.normalizeTelegramWorkspacePath(follower.cwd) !==
              request.binding.cwd ||
            follower.slot !== request.binding.slot ||
            !follower.busSocketPath ||
            !recipientJournalKey ||
            recipientJournalKey === follower.profileKey
          : recipient.instanceId !== instanceId ||
            recipient.sessionId !== sessionId ||
            recipient.generation !== String(generation) ||
            request.owner.owner?.kind !== "leader" ||
            WorkspaceIdentity.normalizeTelegramWorkspacePath(cwd) !==
              request.binding.cwd)
      )
        return undefined;
      const followerCurrent = () => {
        if (!followerMode) return true;
        const live = registry.get(recipient.instanceId);
        return (
          ports.followerRegistry === registry &&
          ports.liveFollower === peer &&
          peer?.run === peerRun &&
          peer?.getJournalBindingKey === peerJournal &&
          !!live &&
          live.registrationIncarnation === follower!.registrationIncarnation &&
          Bus.isSameTelegramBusFollowerRegistration(live, follower!) &&
          Bus.TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES.every((cap) =>
            Bus.hasTelegramBusCapability(live.protocol, cap),
          ) &&
          !!live.target &&
          live.target.chatId === request.target.chatId &&
          live.target.threadId === request.target.threadId &&
          peerJournal!.call(peer, live) === recipientJournalKey &&
          isDeepStrictEqual(findReference(), reference)
        );
      };
      // Only local identity checks run under State. Recollect journal and canonical work evidence inside the gate.
      const admissionCurrent = () =>
        deps.isContextActive?.(ctx) === true &&
        deps.runWorkspaceOperation === run &&
        deps.getCurrentInstanceId?.() === instanceId &&
        deps.getCurrentLeaderEpoch?.() === epoch &&
        deps.getSessionGeneration?.() === generation &&
        deps.getAdmissionScope?.() === scope &&
        deps.configStore.getAllowedUserId() === operatorUserId &&
        ports.getSessionId(ctx) === sessionId && ports.getCwd(ctx) === cwd &&
        deps.workspaceRestoreRecipient === ports;
      const assertCurrent = () => {
        if (!admissionCurrent()) throw new Error("Live-rebind admission authority changed.");
      };
      const current = () =>
        (!admittedOrigin || admittedOrigin()) &&
        deps.hasWorkspaceLiveRebindAuthority?.() === true &&
        admissionCurrent() &&
        (followerMode || ports.observeLeaderWork === collector) &&
        deps.threadStore === threads &&
        threads.withWorkspaceLiveRebindSnapshot === snapshot &&
        (!cleanupMode ||
          threads.isWorkspaceLiveRebindCleanupTargetProtected === protection) &&
        deps.getWorkspaceRestoreStore?.() === store &&
        deps.getAdmissionJournalBinding?.() === journalBindingKey &&
        (!issueMode || deps.callApi === callApi) &&
        followerCurrent();
      // After the issue marker, the exact issued row (not the released original) is the canonical evidence.
      const assertCanonical = (
        row: Threads.TelegramWorkspaceLiveRebindIntent = expected,
      ) => {
        if (!current())
          throw new Error("Live-rebind work recipient authority changed.");
        let confirmed = false;
        snapshot.call(threads, row, (view) => {
          const found = findRelocatedBindingOwner(view, request),
            local = followerMode
              ? registry.get(recipient.instanceId)
              : ports.getLeaderIdentity();
          confirmed =
            current() &&
            !!found &&
            found.row.workspaceKey === request.binding.workspaceKey &&
            found.owner.instanceId === recipient.instanceId &&
            isDeepStrictEqual(found.owner.owner, request.owner.owner) &&
            !!local &&
            local.slot === request.binding.slot &&
            local.target?.chatId === request.target.chatId &&
            local.target.threadId === request.target.threadId;
        });
        if (!confirmed || !current())
          throw new Error(
            "Live-rebind work canonical/local recipient changed.",
          );
      };
      const sample = async () => {
        assertCanonical();
        if (cleanupMode) {
          const protectedTarget = protection.call(threads, expected);
          if (protectedTarget !== false) return undefined;
        }
        const target = { ...request.binding.target };
        let value: Bus.TelegramBusLiveRebindWorkState | undefined;
        if (followerMode) {
          const observation = await peerRun!.call(peer, {
            operationId: request.operationId,
            instanceId: recipient.instanceId,
            sessionId: recipient.sessionId,
            recipientBindingKey: recipientJournalKey!,
            mode: expected.inputRelease === "held" ? "observe-held" : "observe",
            sourceUpdateIds: [...request.source.updateIds],
            slot: request.binding.slot!,
            target: { ...request.target },
            oldTarget: target,
            isCurrent: current,
            ...(reference
              ? {
                  selectedCommand: structuredClone(reference.selectedCommand),
                  preparedSource: { ...reference.preparedSource },
                }
              : {}),
          });
          assertCanonical();
          if (
            observation?.status !== "observed" ||
            observation.operationId !== request.operationId ||
            !isDeepStrictEqual(
              observation.selectedCommand,
              reference?.selectedCommand,
            ) ||
            !isDeepStrictEqual(
              observation.preparedSource,
              reference?.preparedSource,
            ) ||
            !isDeepStrictEqual(observation.oldTarget, request.binding.target) ||
            !isDeepStrictEqual(
              observation.sourceUpdateIds,
              request.source.updateIds,
            ) ||
            !isDeepStrictEqual(observation.recipient, {
              instanceId: recipient.instanceId,
              sessionId: recipient.sessionId,
              generation: recipient.generation,
              bindingKey: recipientJournalKey,
            })
          )
            return undefined;
          value = observation.work;
        } else value = collector!(target, ctx);
        const work = {
          sessionBusy: value?.sessionBusy,
          targetWork: value?.targetWork,
          deliveryPending: value?.deliveryPending,
          unknown: value?.unknown,
        };
        if (
          !isDeepStrictEqual(target, request.binding.target) ||
          Object.values(work).some((flag) => typeof flag !== "boolean")
        )
          throw new Error(
            "Live-rebind work sample is unavailable or changed target.",
          );
        assertCanonical();
        if (cleanupMode) {
          const targetProtected = protection.call(threads, expected);
          const prepared = ThreadReconciler.prepareLiveRebindThreadCleanup({
            operationId: request.operationId,
            oldTarget: request.binding.target,
            recipientTarget: request.target,
            leaderEpoch: executor.leaderEpoch,
            targetProtected,
            work,
          });
          assertCanonical();
          return prepared;
        }
        return {
          status: "observed" as const,
          operationId: request.operationId,
          recipient: {
            instanceId,
            sessionId,
            generation: String(generation),
            bindingKey: journalBindingKey,
          },
          sourceUpdateIds: [...request.source.updateIds],
          oldTarget: { ...request.binding.target },
          work,
        };
      };
      if (!current()) return undefined;
      if (issueMode) {
        // One admission spans the fresh sample, durable issue marker, single deletion and terminal record.
        const execute = async (): Promise<TelegramLiveRebindCleanupIssue | undefined> => {
            const prepared = await sample();
            if (
              !prepared ||
              prepared.status !== "prepared" ||
              !current() ||
              protection.call(threads, expected) !== false
            ) {
              return { status: "not-ready" };
            }
            const authority = {
              executor: structuredClone(executor),
              operatorUserId: expected.operatorUserId,
              isCurrent: current,
            };
            const grant = store.advanceLiveRebind(
              expected,
              "issue-cleanup",
              authority,
            );
            if (!grant) {
              return undefined;
            }
            const assertGranted = () => assertCanonical(grant);
            const cleanup = await ThreadReconciler.issueLiveRebindThreadCleanup(
              prepared,
              {
                assertCurrent: assertGranted,
                deleteTopic: (target) => callApi!(
                  "deleteForumTopic",
                  { chat_id: target.chatId, message_thread_id: target.threadId },
                  { maxAttempts: 1, assertAuthority: assertGranted },
                ),
                classifyFailure: classifyLiveRebindCleanupFailure,
              },
            );
            let recorded = false;
            try {
              recorded = !!store.advanceLiveRebind(grant, cleanup, authority);
            } catch (error) {
              deps.recordRuntimeEvent?.("routing", error, {
                phase: "live-rebind-cleanup-terminal",
              });
            }
            return {
              status: "finished",
              operationId: request.operationId,
              cleanup,
              recorded,
            };
        };
        // Pre-dispatch calls are private to the chooser callback already holding the same profile admission/gate.
        return admittedOrigin ? await execute() : await run({
          operationId: `live-${mode}-${randomBytes(16).toString("hex")}`,
          operationKind: "workspace.live-rebind-cleanup", assertCurrent, scopes: [{ kind: "profile" }],
        }, execute);
      }
      const observation = await run(
        {
          operationId: `live-${mode}-${randomBytes(16).toString("hex")}`,
          operationKind: "workspace.live-rebind-observe", assertCurrent,
          scopes: [{ kind: "profile" }],
        },
        async () => sample(),
      );
      assertCanonical();
      // Admission release is an await too. Recollect for refusal only; the returned candidate retains no lease or issuance authority.
      return cleanupMode && observation ? await sample() : observation;
    } catch (error) {
      try {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: issueMode
            ? "live-rebind-cleanup-issuance"
            : cleanupMode
              ? "live-rebind-cleanup-preparation"
              : "live-rebind-work-observation",
        });
      } catch {
        /* Diagnostics cannot turn missing work evidence into idle or an effect grant. */
      }
      return undefined;
    }
  }

  return {
    inspectLiveRebindRecipient,
  };
}

interface TelegramLiveRebindSelectionContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
> {
  readonly deps: RebindDeps<TContext>;
  readonly classifyLocalLiveRebindCommand: (
    command: Commands.ParsedTelegramCommand | undefined,
  ) => LocalLiveRebindCommand | undefined;
  readonly links: RebindPorts<TMessage, TContext>;
  readonly inspectLiveRebindRecipient: ReturnType<
    typeof createTelegramLiveRebindRecipientInspection<TContext, TMessage>
  >["inspectLiveRebindRecipient"];
}

function createTelegramLiveRebindSelectionPreparation<
  TContext,
  TMessage extends TelegramRoutedMessage,
>(
  context: TelegramLiveRebindSelectionContext<TContext, TMessage>,
) {
  const {
    deps,
    classifyLocalLiveRebindCommand,
    links,
    inspectLiveRebindRecipient,
  } = context;
  const local = () => {
    if (!("commandHandler" in links) || !deps.telegramQueueStore) throw new Error("Local Pi rebind ports unavailable.");
    return { ...links, queue: deps.telegramQueueStore };
  };
  const prepareLiveSelection = async (
    selection: TelegramLiveRebindSelection<TMessage>,
    selectedTarget: Queue.TelegramQueueTarget & { threadId: number },
    ctx: TContext,
  ): Promise<
    ReturnType<typeof createTelegramLiveRebindCoordinator> | undefined
  > => {
    const target = { ...selectedTarget };
    const ports = deps.workspaceRestoreRecipient,
      threads = deps.threadStore,
      store = deps.getWorkspaceRestoreStore?.();
    const instanceId = deps.getCurrentInstanceId?.(),
      epoch = deps.getCurrentLeaderEpoch?.();
    const operatorUserId = deps.configStore.getAllowedUserId(),
      journalBindingKey = deps.getAdmissionJournalBinding?.();
    const generation = deps.getSessionGeneration?.(),
      scope = deps.getAdmissionScope?.();
    const callerSessionId = ports?.getSessionId(ctx),
      callerCwd = ports?.getCwd(ctx);
    if (
      !ports ||
      !threads ||
      !store ||
      !instanceId ||
      epoch === undefined ||
      !callerSessionId ||
      !callerCwd ||
      operatorUserId === undefined ||
      !journalBindingKey ||
      generation === undefined ||
      !scope ||
      !selection.isCurrent?.()
    )
      return undefined;
    const bindings = threads
      .listWorkspaceBindings()
      .filter((value) =>
        isDeepStrictEqual(value.target, selection.record.target),
      );
    const binding = bindings.length === 1 ? bindings[0] : undefined;
    if (!binding?.sessionId || !binding.slot) return undefined;
    const isLeader =
      selection.record.owner?.kind === "leader" &&
      selection.record.instanceId === instanceId;
    const selectedFollower =
      selection.record.owner?.kind === "manual-follower" &&
      selection.record.instanceId
        ? ports.followerRegistry.get(selection.record.instanceId)
        : undefined;
    const follower = selectedFollower && structuredClone(selectedFollower);
    const liveFollower = ports.liveFollower,
      followerRun = liveFollower?.run,
      followerJournal = liveFollower?.getJournalBindingKey;
    const { choice } = selection;
    // The Worker can coordinate a peer plan, never classify or execute a local Pi action.
    const transportOnly = !("commandHandler" in links);
    if (transportOnly && (isLeader || (choice.kind !== "prompt" && choice.kind !== "follower") ||
        !follower || !deps.runWorkspaceOperation || !deps.canUsePreDispatchRebind?.({
      kind: "follower", instanceId: follower.instanceId, sessionId: binding.sessionId, generation: follower.registrationGeneration!,
    }))) return undefined;
    const heldSelected = !isLeader && choice.kind !== "prompt"
      ? { name: choice.command.name, target: { ...target } }
      : undefined;
    const polling = transportOnly && heldSelected ? selection.pollingChooser : undefined;
    // Apply rotates the registration. The displayed action must still identify its original incarnation.
    const displayed = polling?.choices, callback = selection.pollingCallback, incarnation = follower?.registrationIncarnation;
    const displayedCurrent = () => !!displayed && !!callback && !!incarnation && !!heldSelected &&
      polling?.choices === displayed && selection.pollingCallback === callback &&
      displayed.matchesCommandRestore(callback, heldSelected.name, binding.target.threadId, incarnation);
    if (transportOnly && heldSelected && (!polling || polling.commandReference || !displayedCurrent())) return undefined;
    const slot = polling && transportOnly ? links.pollingChoosers.get(polling.chooser.messageId) : undefined;
    const deadline = slot?.expiresAtMs;
    let savedReference: TelegramLiveRebindSelectedCommandReference | undefined;
    const commandAvailability = liveFollower?.isSelectedCommandAvailable;
    const recipientJournalKey = isLeader
      ? journalBindingKey
      : follower && liveFollower?.getJournalBindingKey(follower);
    if (
      isLeader
        ? !deps.setCurrentLeaderIdentity ||
          callerSessionId !== binding.sessionId ||
          WorkspaceIdentity.normalizeTelegramWorkspacePath(callerCwd) !==
            binding.cwd
        : !follower?.registrationGeneration ||
          !follower.profileKey ||
          follower.profileKey !== selection.record.profileKey ||
          follower.instanceId !== selection.record.instanceId ||
          follower.sessionId !== binding.sessionId ||
          !follower.cwd ||
          WorkspaceIdentity.normalizeTelegramWorkspacePath(follower.cwd) !==
            binding.cwd ||
          follower.slot !== binding.slot ||
          !follower.busSocketPath ||
          !recipientJournalKey ||
          recipientJournalKey === follower.profileKey ||
          (transportOnly && recipientJournalKey !== journalBindingKey) ||
          !liveFollower
    )
      return undefined;
    const request: Threads.TelegramWorkspaceRestoreRequest = {
      operationId: `live-${randomBytes(16).toString("hex")}`,
      binding: structuredClone(binding),
      owner: structuredClone(selection.record),
      target: { ...target },
      source: {
        journalBindingKey,
        updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(
          selection.messages,
        ),
      },
    };
    // Detached command replies retain recipient lifetime, never the chooser lease or completed source.
    const recipientLifetime = () =>
      deps.hasWorkspaceLiveRebindAuthority?.() === true &&
      deps.isContextActive?.(ctx) === true &&
      deps.getSessionGeneration?.() === generation &&
      deps.getCurrentInstanceId?.() === instanceId &&
      deps.getCurrentLeaderEpoch?.() === epoch &&
      deps.getAdmissionScope?.() === scope &&
      deps.getAdmissionJournalBinding?.() === journalBindingKey &&
      deps.configStore.getAllowedUserId() === operatorUserId &&
      deps.getWorkspaceRestoreStore?.() === store &&
      ports.getSessionId(ctx) === callerSessionId &&
      ports.getCwd(ctx) === callerCwd;
    let extensionRegistrationCurrent: (() => void) | undefined;
    const registrationCurrent = () => {
      try {
        extensionRegistrationCurrent?.();
        return true;
      } catch {
        return false;
      }
    };
    const choiceCurrent = () => {
      if (choice.kind === "prompt") return true;
      if (selection.messages.length !== 1) return false;
      const command = Commands.parseTelegramOperatorCommand(selection.messages);
      return choice.kind === "follower"
        ? isDeepStrictEqual(command, choice.command)
        : isDeepStrictEqual(classifyLocalLiveRebindCommand(command), choice);
    };
    const current = () =>
      (!polling || (transportOnly && displayedCurrent() && selection.pollingChooser === polling && slot?.view === polling &&
        links.pollingChoosers.get(polling.chooser.messageId) === slot && deadline !== undefined &&
        slot.expiresAtMs === deadline && Date.now() < deadline &&
        polling.chooser.chatId === target.chatId && polling.chooser.threadId === target.threadId &&
        polling.selected === binding.target.threadId && polling.sources.length === 1 &&
        polling.sources[0]?.updateId === request.source.updateIds[0] &&
        isDeepStrictEqual(polling.commandReference, savedReference))) &&
      selection.isCurrent?.() === true &&
      recipientLifetime() &&
      registrationCurrent() &&
      choiceCurrent();
    const recipient = {
      kind: isLeader ? ("leader" as const) : ("follower" as const),
      instanceId: isLeader ? instanceId : follower!.instanceId,
      sessionId: binding.sessionId,
      generation: isLeader
        ? String(generation)
        : follower!.registrationGeneration!,
      bindingKey: recipientJournalKey!,
    };
    const followerCurrent = () => {
      if (isLeader) return true;
      const live = ports.followerRegistry.get(follower!.instanceId);
      if (heldSelected) {
        if (
          !commandAvailability ||
          ports.liveFollower !== liveFollower ||
          liveFollower?.run !== followerRun ||
          liveFollower?.getJournalBindingKey !== followerJournal ||
          liveFollower?.isSelectedCommandAvailable !== commandAvailability ||
          !live
        )
          return false;
        try {
          if (
            commandAvailability.call(
              liveFollower,
              structuredClone(live),
              heldSelected.name,
            ) !== true
          )
            return false;
        } catch {
          return false;
        }
        if (
          ports.liveFollower !== liveFollower ||
          liveFollower?.run !== followerRun ||
          liveFollower?.getJournalBindingKey !== followerJournal ||
          liveFollower?.isSelectedCommandAvailable !== commandAvailability
        )
          return false;
      }
      return (
        !!live &&
        live.registrationIncarnation === follower!.registrationIncarnation &&
        Bus.isSameTelegramBusFollowerRegistration(live, follower!) &&
        [
          ...Bus.TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES,
          ...(heldSelected ? Bus.getTelegramBusHeldCommandCapabilities(heldSelected.name) : []),
        ].every((cap) => Bus.hasTelegramBusCapability(live.protocol, cap)) &&
        !!live.target &&
        live.target.chatId === binding.target.chatId &&
        (live.target.threadId === binding.target.threadId ||
          live.target.threadId === target.threadId) &&
        liveFollower!.getJournalBindingKey(live) === recipientJournalKey
      );
    };
    const getRecipient = (
      snapshot?: Readonly<
        Pick<Threads.TelegramTopicTargetFile, "threads" | "workspaceBindings">
      >,
    ) => {
      if (!recipientLifetime() || !followerCurrent()) return undefined;
      const live = (
        snapshot?.workspaceBindings ?? threads.listWorkspaceBindings()
      ).filter((value) => value.bindingKey === binding.bindingKey);
      const row = live[0];
      const owners = (snapshot?.threads ?? threads.list()).filter(
        (value) =>
          value.status === "active" &&
          (value.slot === binding.slot ||
            (row && isDeepStrictEqual(value.target, row.target))),
      );
      const owner = owners[0];
      return live.length === 1 &&
        row?.sessionId === binding.sessionId &&
        row.cwd === binding.cwd &&
        row.slot === binding.slot &&
        row.workspaceKey === binding.workspaceKey &&
        row.inactiveSinceMs === undefined &&
        (isDeepStrictEqual(row.target, binding.target) ||
          isDeepStrictEqual(row.target, target)) &&
        owners.length === 1 &&
        owner?.instanceId === recipient.instanceId &&
        owner.slot === binding.slot &&
        owner.profileKey === request.owner.profileKey &&
        isDeepStrictEqual(owner.owner, request.owner.owner) &&
        isDeepStrictEqual(owner.target, row.target)
        ? recipient
        : undefined;
    };
    const isApplied = () => {
      const local = ports.getLeaderIdentity();
      return (
        current() &&
        !!local &&
        local.slot === binding.slot &&
        isDeepStrictEqual(local.target, target)
      );
    };
    if (!current() || !getRecipient()) return undefined;
    let commandCurrent: (() => boolean) | undefined;
    const useLiveRecipientSnapshot =
      choice.kind === "name" || choice.kind === "confirmation" || choice.kind === "extension";
    const assertRecipientCurrent = () => {
      let confirmed = false;
      if (isLeader && recipientLifetime()) {
        const intent = store
          .listLiveRebindings()
          .find((value) => value.request.operationId === request.operationId);
        if (
          intent && Threads.isTelegramLiveRebindInputAuthorized(intent) &&
          isDeepStrictEqual(intent.request, request) &&
          intent.operatorUserId === operatorUserId &&
          isDeepStrictEqual(intent.executor, {
            instanceId,
            leaderEpoch: String(epoch),
          }) &&
          isDeepStrictEqual(intent.recipient, {
            kind: recipient.kind,
            instanceId: recipient.instanceId,
            sessionId: recipient.sessionId,
            generation: recipient.generation,
          })
        )
          (useLiveRecipientSnapshot
            ? threads.withWorkspaceLiveRebindSnapshot
            : threads.withWorkspaceRestoreSnapshot)(intent, (snapshot) => {
            const local = ports.getLeaderIdentity();
            confirmed =
              recipientLifetime() &&
              !!getRecipient(snapshot) &&
              !!local &&
              local.slot === binding.slot &&
              isDeepStrictEqual(local.target, target) &&
              snapshot.workspaceBindings?.some(
                (value) =>
                  value.bindingKey === binding.bindingKey &&
                  isDeepStrictEqual(value.target, target),
              ) === true;
          });
      }
      if (!confirmed || !recipientLifetime())
        throw new Error(
          "Live-rebind detached menu recipient authority changed.",
        );
    };
    const original = selection.messages[0],
      originalSnapshots = selection.messages.map(
        Updates.inspectTelegramDeferredSourceSnapshot,
      );
    if (
      originalSnapshots.some((snapshot) => !snapshot) ||
      (heldSelected &&
        (originalSnapshots.length !== 1 ||
          !Commands.isTelegramSelectedHeldOriginal(
            originalSnapshots[0]?.update,
            target,
            operatorUserId,
            heldSelected.name,
          )))
    )
      return undefined;
    let source = originalSnapshots[0]?.source;
    // Each selected owner gets a fresh fenced copy of the original, retargeted to the new Thread. These stay
    // closures because `source` is reassigned after a held selection is frozen.
    const retargetedOriginal = () => [
      Updates.carryTelegramUpdateExecutionFence(
        original,
        (original.message_thread_id === target.threadId
          ? { ...original, message_thread_id: target.threadId }
          : Media.stripCrossTabTelegramReplyContext({
              ...original,
              message_thread_id: target.threadId,
              message_id: 0,
            })) as TMessage,
      ),
    ];
    const selectedPorts = (label: string) => ({
      assertSourceCurrent() {
        if (!commandCurrent?.())
          throw new Error(
            `Live-rebind selected ${label} source authority changed.`,
          );
      },
      assertRecipientCurrent,
      reportCompleted: () =>
        Updates.reportTelegramUpdateCompleted(original, source),
    });
    const sourceFence =
      original && Updates.getTelegramUpdateExecutionFence(original);
    let releaseSelectedSource: (() => void) | undefined;
    const finishSelectedSource = () => {
      const release = releaseSelectedSource;
      releaseSelectedSource = undefined;
      release?.();
    };
    const originalUnchanged = () =>
      Updates.getTelegramUpdateExecutionFence(original) === sourceFence &&
      sourceFence?.isCurrent() === true &&
      isDeepStrictEqual(
        Updates.inspectTelegramDeferredSource(original),
        source,
      );
    const reportSelectedCompleted = () => {
      try {
        return Updates.reportTelegramUpdateCompleted(original, source);
      } finally {
        finishSelectedSource();
      }
    };
    const prepareName = (command: Commands.ParsedTelegramCommand) =>
      (command.args.trim()
        ? local().commandHandler.prepareSelectedNameCommand
        : local().commandHandler.prepareSelectedNameDialogCommand)(
        command,
        retargetedOriginal(),
        ctx,
        {
          assertSourceCurrent() {
            // Owner awaits may outlive chooser admission, but never the exact held original or its worker fence.
            if (
              !releaseSelectedSource ||
              !recipientLifetime() ||
              !choiceCurrent()
            )
              throw new Error(
                "Live-rebind selected name source authority changed (lifetime or syntax).",
              );
            if (
              Updates.getTelegramUpdateExecutionFence(original) !==
                sourceFence ||
              sourceFence?.isCurrent() !== true
            )
              throw new Error(
                "Live-rebind selected name source authority changed (execution).",
              );
            if (
              !isDeepStrictEqual(
                Updates.inspectTelegramDeferredSource(original),
                source,
              )
            )
              throw new Error(
                "Live-rebind selected name source authority changed (original).",
              );
          },
          assertRecipientCurrent,
          reportCompleted: reportSelectedCompleted,
        },
      );
    const captureConfirmationRecipient =
      deps.captureThreadNameRecipientAuthority;
    let confirmationRecipient: (() => void) | undefined;
    const prepareConfirmation = (command: Commands.ParsedTelegramCommand) =>
      (command.name === "new"
        ? local().commandHandler.prepareSelectedNewCommand
        : local().commandHandler.prepareSelectedCompactCommand)(
        command,
        retargetedOriginal(),
        ctx,
        {
          assertSourceCurrent() {
            if (
              !releaseSelectedSource ||
              !recipientLifetime() ||
              !choiceCurrent() ||
              !originalUnchanged()
            )
              throw new Error(
                "Live-rebind selected confirmation source authority changed.",
              );
          },
          assertRecipientCurrent() {
            assertRecipientCurrent();
            if (!confirmationRecipient)
              throw new Error(
                "Live-rebind confirmation recipient capture is unavailable.",
              );
            confirmationRecipient();
            assertRecipientCurrent();
          },
          reportCompleted: reportSelectedCompleted,
        },
      );
    const prepareLocalCommand = () => {
      if (!isLeader || !source) return undefined;
      switch (choice.kind) {
        case "menu":
          return local().commandHandler.prepareSelectedMenuCommand(choice.command, retargetedOriginal(), ctx, selectedPorts("menu"));
        case "abort": case "next": case "stop":
          return local().commandHandler.prepareSelectedCommand(choice.command, retargetedOriginal(), ctx, selectedPorts(choice.kind));
        case "help": {
          const prepare = choice.command.name === "start" ? local().commandHandler.prepareSelectedStartCommand : local().commandHandler.prepareSelectedHelpCommand;
          return prepare(choice.command, retargetedOriginal(), ctx, selectedPorts("help/start"));
        }
        case "name": return prepareName(choice.command);
        case "confirmation": return prepareConfirmation(choice.command);
      }
    };
    let completeCommand: (() => Promise<unknown>) | undefined = prepareLocalCommand();
    let extensionIssued = false,
      extensionRecipient: (() => void) | undefined;
    let generated:
      | {
          continue(
            messages: readonly TMessage[],
            isCurrent: () => boolean,
          ): Promise<boolean>;
          observe(): boolean;
        }
      | undefined;
    if (choice.kind === "extension") {
      // Establish authenticated preparation and execution owners before any source freeze or binding effect.
      if (!isLeader || !source || !deps.captureThreadNameRecipientAuthority)
        return undefined;
      const preparationRecipient = deps.captureThreadNameRecipientAuthority(
        { ...binding.target },
        ctx,
      );
      if (!preparationRecipient) return undefined;
      const assertExtensionSource = () => {
        if (
          !(extensionIssued
            ? !!releaseSelectedSource && recipientLifetime() && choiceCurrent()
            : current()) ||
          !originalUnchanged()
        )
          throw new Error(
            "Live-rebind selected extension source authority changed.",
          );
      };
      const assertExtensionRecipient = () => {
        if (!extensionIssued) {
          if (!current() || !getRecipient())
            throw new Error(
              "Live-rebind extension preparation recipient changed.",
            );
          preparationRecipient();
          if (!current() || !getRecipient())
            throw new Error(
              "Live-rebind extension preparation recipient changed.",
            );
          return;
        }
        assertRecipientCurrent();
        if (!extensionRecipient)
          throw new Error(
            "Live-rebind extension recipient capture is unavailable.",
          );
        extensionRecipient();
        assertRecipientCurrent();
      };
      const prepared = await Commands.prepareTelegramSelectedExtensionCommand(
        choice.command,
        {
          assertSourceCurrent: assertExtensionSource,
          assertRecipientCurrent: assertExtensionRecipient,
        },
      );
      if (!prepared) return undefined;
      extensionRegistrationCurrent = prepared.assertRegistrationCurrent;
      selection.extensionKind = prepared.plan.kind;
      if (prepared.plan.kind === "command-only") {
        completeCommand = local().commandHandler.prepareSelectedExtensionCommand(
          prepared,
          retargetedOriginal(),
          ctx,
          {
            assertSourceCurrent: assertExtensionSource,
            assertRecipientCurrent: assertExtensionRecipient,
            reportCompleted: reportSelectedCompleted,
          },
        );
      } else {
        const receiptOwner =
            Updates.prepareTelegramDeferredQueueAdmission(original),
          preparedSource = { ...source };
        if (!receiptOwner?.isCurrent()) return undefined;
        const plan = prepared.plan;
        let admittedTurn: Queue.PendingTelegramTurn | undefined;
        generated = {
          async continue(messages, isCurrent) {
            await local().continueLiveRebindInput(messages, ctx, target, isCurrent, {
              prompt: plan.prompt,
              assertRegistrationCurrent: prepared.assertRegistrationCurrent,
              onQueued(turn) {
                admittedTurn = structuredClone(turn);
              },
            });
            return generated!.observe();
          },
          observe() {
            try {
              if (!admittedTurn || !current() || !receiptOwner.isCurrent())
                return false;
              prepared.assertRegistrationCurrent();
              assertRecipientCurrent();
              const receipt = admittedTurn.admissionReceipts?.[0];
              const matches = local().queue
                .getQueuedItems()
                .filter(
                  (item) =>
                    item.kind === "prompt" &&
                    item.admissionReceipts?.some((value) =>
                      isDeepStrictEqual(value, receipt),
                    ),
                );
              const turn = matches[0];
              if (
                !receipt ||
                matches.length !== 1 ||
                !turn ||
                turn.kind !== "prompt" ||
                turn.chatId !== admittedTurn.chatId ||
                turn.replyToMessageId !== admittedTurn.replyToMessageId ||
                turn.historyText !== admittedTurn.historyText ||
                !isDeepStrictEqual(turn.target, admittedTurn.target) ||
                !isDeepStrictEqual(turn.content, admittedTurn.content) ||
                !isDeepStrictEqual(
                  turn.sourceMessageIds,
                  admittedTurn.sourceMessageIds,
                ) ||
                !isDeepStrictEqual(
                  turn.admissionReceipts,
                  admittedTurn.admissionReceipts,
                )
              )
                return false;
              const proof = receiptOwner.inspectReceipt(receipt);
              if (
                !proof ||
                !isDeepStrictEqual(proof.source, preparedSource) ||
                proof.receipt.queueKind !== "prompt" ||
                proof.receipt.receiptId !== receipt.receiptId ||
                !isDeepStrictEqual(
                  proof.receipt.sourceUpdateIds,
                  request.source.updateIds,
                ) ||
                proof.receipt.queueOwner.instanceId !== recipient.instanceId ||
                proof.receipt.queueOwner.sessionGeneration !== generation
              )
                return false;
              assertRecipientCurrent();
              return current() && receiptOwner.isCurrent();
            } catch {
              return false;
            }
          },
        };
      }
      if ((!completeCommand && !generated) || !current() || !getRecipient())
        return undefined;
    }
    const queuedCommand = choice.kind === "continue" || choice.kind === "template" ? choice.command : undefined;
    if (isLeader && choice.kind !== "prompt" && !queuedCommand && !completeCommand && !generated)
      return undefined;
    const heldLocalCompletion = useLiveRecipientSnapshot && !!completeCommand;
    const preDispatchCleanup =
      deps.runWorkspaceOperation !== undefined && deps.canUsePreDispatchRebind?.(recipient) === true;
    if (polling && !preDispatchCleanup) return undefined;
    const createCoordinator = () =>
      createTelegramLiveRebindCoordinator({
        enterState: deps.enterState,
        lateAdmission: polling ? deps.runWorkspaceOperation : undefined,
        request,
        messages: selection.messages,
        restoreStore: store,
        threadStore: threads,
        // Same title as Workspace Restore: the display-mode title of the restored binding on its new tab.
        retitle: deps.callApi
          ? async (isCurrent) => {
              if (!isCurrent()) return;
              const expected = threads.getWorkspaceBindingByTarget(target, binding.sessionId);
              if (!expected || expected.bindingKey !== binding.bindingKey || expected.slot !== binding.slot)
                throw new Error("Live-rebind title binding is unavailable.");
              const callApi = deps.callApi!;
              const slot = binding.slot ?? "";
              const resolveTitle = () => deps.getDisplayTitle?.(expected.target) ??
                ThreadNaming.getTelegramTopicTitleForThreadName(ThreadNaming.getTelegramRestoredThreadName(request.owner, slot), slot);
              const title = resolveTitle();
              const bindingCurrent = (frame: Threads.TelegramWorkspaceThreadBinding) =>
                isCurrent() && deps.callApi === callApi &&
                isDeepStrictEqual(threads.getWorkspaceBindingByTarget(frame.target, frame.sessionId), frame);
              const assertTitle = () => {
                if (!bindingCurrent(expected) || resolveTitle() !== title)
                  throw new Error("Live-rebind title authority changed.");
              };
              assertTitle();
              const renamed = await callApi.call(deps, "editForumTopic", {
                chat_id: expected.target.chatId,
                message_thread_id: expected.target.threadId,
                name: title,
              }, { maxAttempts: 1, assertAuthority: assertTitle });
              assertTitle();
              if (renamed !== true || !threads.setWorkspaceDisplayTitle(expected, title))
                throw new Error("Live-rebind title acknowledgement is unconfirmed.");
              const acknowledged = { ...expected, displayTitle: title };
              await threads.persist(() => bindingCurrent(acknowledged));
              if (!bindingCurrent(acknowledged))
                throw new Error("Live-rebind title publication authority changed.");
            }
          : undefined,
        authority: {
          executor: { instanceId, leaderEpoch: String(epoch) },
          operatorUserId,
          isCurrent: () => current() && (!preDispatchCleanup || deps.canUsePreDispatchRebind?.(recipient) === true),
        },
        getRecipient,
        ...(preDispatchCleanup ? {
          async cleanupBeforeRelease(intent: Threads.TelegramWorkspaceLiveRebindIntent, isCurrent: () => boolean) {
            if (polling) {
              const reference = coordinator?.selectedCommandReference();
              if (!reference || !isCurrent()) return false;
              savedReference = reference;
              polling.commandReference = structuredClone(reference);
            }
            const delay = deps.liveRebindCleanupSchedule?.delaysMs[0] ?? 1_000;
            await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); timer.unref?.(); });
            if (!isCurrent()) return false;
            const result = await inspectLiveRebindRecipient(intent, ctx, isLeader ? "issue" : "follower-issue", isCurrent);
            if (!isCurrent()) return false;
            // A session-replacing producer cannot retain an old-session cleanup grant across its gateway.
            if (result?.status === "not-ready" && choice.kind === "confirmation" && choice.command.name === "new")
              return !!store.advanceLiveRebind(intent, "protect-old-target", { executor: intent.executor, operatorUserId, isCurrent });
            return result?.status === "not-ready" || result?.status === "finished" && result.recorded;
          },
        } : {}),
        follower: isLeader
          ? undefined
          : {
              ...(heldSelected ? { selectedCommand: heldSelected } : {}),
              async run(action) {
                const observation = await (
                  heldSelected ? followerRun! : liveFollower!.run
                ).call(liveFollower, action);
                if (
                  observation?.status === "applied" &&
                  current() &&
                  getRecipient() &&
                  "target" in observation &&
                  observation.operationId === request.operationId &&
                  observation.slot === binding.slot &&
                  isDeepStrictEqual(observation.target, target) &&
                  isDeepStrictEqual(
                    observation.sourceUpdateIds,
                    request.source.updateIds,
                  ) &&
                  isDeepStrictEqual(observation.recipient, {
                    instanceId: recipient.instanceId,
                    sessionId: recipient.sessionId,
                    generation: recipient.generation,
                    bindingKey: recipient.bindingKey,
                  })
                ) {
                  // Read the applied intent and rotate its registration in one State frame.
                  // Follower admission can replace the physical envelope immediately after Apply.
                  const sample = threads.observeBoundedWorkspaceSnapshot, snapshot = threads.withWorkspaceLiveRebindSnapshot;
                  const list = store.listLiveRebindings;
                  const proofCurrent = () => action.isCurrent() && threads.observeBoundedWorkspaceSnapshot === sample &&
                    threads.withWorkspaceLiveRebindSnapshot === snapshot && store.listLiveRebindings === list;
                  let confirmed = false;
                  const waiting = sample.call(threads, () => {
                    if (!proofCurrent()) return;
                    const intent = list.call(store).find(value => value.request.operationId === request.operationId);
                    if (
                      intent &&
                      isDeepStrictEqual(intent.request, request) &&
                      intent.operatorUserId === operatorUserId &&
                      isDeepStrictEqual(intent.executor, {
                        instanceId,
                        leaderEpoch: String(epoch),
                      }) &&
                      (!intent.cleanup || intent.inputRelease !== undefined && intent.cleanup !== "issued") &&
                      (intent.phase === "rebound" || intent.phase === "released" ||
                        intent.phase === "finished" && intent.inputRelease !== undefined) &&
                      isDeepStrictEqual(intent.recipient, {
                        kind: recipient.kind,
                        instanceId: recipient.instanceId,
                        sessionId: recipient.sessionId,
                        generation: recipient.generation,
                      })
                    )
                      snapshot.call(threads, intent, (view) => {
                        if (!proofCurrent() || !getRecipient(view))
                          return;
                        const row = view.workspaceBindings?.find(
                          (value) => value.bindingKey === binding.bindingKey,
                        );
                        const live = ports.followerRegistry.get(
                          recipient.instanceId,
                        );
                        if (!live || !row || !isDeepStrictEqual(row.target, target) || !proofCurrent()) return;
                        if (!isDeepStrictEqual(live.target, target)) {
                          // Only this operation's own canonical publication may replace its captured registration.
                          const applied = ports.followerRegistry.register({ ...live, target: { ...target } }, live.lastHeartbeatMs);
                          follower!.registrationIncarnation = applied.registrationIncarnation;
                        }
                        confirmed = true;
                      });
                  }, proofCurrent);
                  if (waiting) await waiting;
                  if (!confirmed || !proofCurrent()) return undefined;
                }
                return observation;
              },
            },
        leader: isLeader
          ? {
              async apply(intent, mode, isCurrent) {
                threads.withWorkspaceRestoreSnapshot(intent, (snapshot) => {
                  if (!isCurrent() || !getRecipient(snapshot)) return;
                  const row = snapshot.workspaceBindings?.find(
                      (value) => value.bindingKey === binding.bindingKey,
                    ),
                    local = ports.getLeaderIdentity();
                  if (
                    !row ||
                    !isDeepStrictEqual(row.target, target) ||
                    !local ||
                    local.slot !== binding.slot ||
                    (!isDeepStrictEqual(local.target, binding.target) &&
                      !isDeepStrictEqual(local.target, target))
                  )
                    return;
                  if (
                    mode === "apply" &&
                    !isDeepStrictEqual(local.target, target) &&
                    intent.phase === "rebound" &&
                    isCurrent()
                  )
                    deps.setCurrentLeaderIdentity!({
                      target: { ...target },
                      slot: binding.slot,
                      threadName: request.owner.threadName,
                    });
                });
              },
              isApplied,

              ...(completeCommand
                ? {
                    complete(
                      _messages: readonly unknown[],
                      isCurrent: () => boolean,
                    ) {
                      commandCurrent = isCurrent;
                      if (heldLocalCompletion) {
                        if (!isCurrent())
                          throw new Error(
                            "Live-rebind selected command issuance authority changed.",
                          );
                        if (choice.kind === "extension") {
                          extensionRecipient =
                            deps.captureThreadNameRecipientAuthority?.(
                              { ...target },
                              ctx,
                            );
                          if (!extensionRecipient)
                            throw new Error(
                              "Live-rebind extension recipient capture is unavailable.",
                            );
                          extensionRecipient();
                          if (!isCurrent())
                            throw new Error(
                              "Live-rebind selected extension issuance authority changed.",
                            );
                          extensionIssued = true;
                        }
                        if (choice.kind === "confirmation") {
                          // Reuse only root recipient identity capture, never naming input/publication semantics.
                          confirmationRecipient =
                            captureConfirmationRecipient?.({ ...target }, ctx);
                          if (!confirmationRecipient)
                            throw new Error(
                              "Live-rebind confirmation recipient capture is unavailable.",
                            );
                          confirmationRecipient();
                          if (!isCurrent())
                            throw new Error(
                              "Live-rebind selected confirmation issuance authority changed.",
                            );
                        }
                        releaseSelectedSource =
                          Updates.acquireTelegramUpdateRouting(original);
                      }
                      void completeCommand()
                        .catch((error) => {
                          try {
                            deps.recordRuntimeEvent?.("routing", error, {
                              phase: `live-rebind-selected-${choice.kind === "help" || choice.kind === "confirmation" ? choice.command.name : choice.kind}`,
                            });
                          } catch {
                            /* Diagnostics cannot replay the issued command or reject detached work. */
                          }
                        })
                        .finally(() => {
                          if (heldLocalCompletion) finishSelectedSource();
                        });
                    },
                  }
                : generated
                  ? {
                      continue: (
                        messages: readonly unknown[],
                        isCurrent: () => boolean,
                      ) =>
                        generated.continue(messages as TMessage[], isCurrent),
                      observeAdmission: generated.observe,
                    }
                  : queuedCommand
                    ? {
                        continue(
                          messages: readonly unknown[],
                          isCurrent: () => boolean,
                        ) {
                          queueCurrent = isCurrent;
                          if (
                            !selectedQueue ||
                            messages.length !== selection.messages.length ||
                            messages.some(
                              (message, index) =>
                                message !== selection.messages[index],
                            )
                          )
                            return Promise.resolve(false);
                          return selectedQueue.execute();
                        },
                      }
                    : {
                        continue: (
                          messages: readonly unknown[],
                          isCurrent: () => boolean,
                        ) =>
                          local().continueLiveRebindInput(
                            messages as TMessage[],
                            ctx,
                            target,
                            isCurrent,
                          ),
                      }),
            }
          : undefined,
        recordRuntimeEvent: deps.recordRuntimeEvent,
      });
    let coordinator:
      ReturnType<typeof createTelegramLiveRebindCoordinator> | undefined;
    let selectedQueue:
        | ReturnType<TelegramLiveRebindRuntimePorts<TMessage, TContext>["commandHandler"]["prepareSelectedQueueCommand"]>
        | undefined,
      queueCurrent: (() => boolean) | undefined;
    return {
      operationId: request.operationId,
      selectedCommandReference: () => coordinator?.selectedCommandReference(),
      observeCommandCompletion: () => coordinator?.observeCommandCompletion(),
      observeLateCommand: async () => coordinator?.observeLateCommand() ?? false,
      async advance() {
        if (!coordinator) {
          if (!current() || !getRecipient()) return "protected";
          // Selection may change only worker-owned clock metadata, never the prepared original payload.
          const selected = selection.messages.map(
            Updates.inspectTelegramDeferredSourceSnapshot,
          );
          if (
            !current() ||
            selected.length !== originalSnapshots.length ||
            selected.some(
              (snapshot, index) =>
                !snapshot ||
                snapshot.source.updateId !==
                  originalSnapshots[index]!.source.updateId ||
                snapshot.source.journalBindingKey !==
                  originalSnapshots[index]!.source.journalBindingKey ||
                JSON.stringify(snapshot.update) !==
                  JSON.stringify(originalSnapshots[index]!.update),
            )
          )
            return "protected";
          source = selected[0]!.source;
          if (isLeader && queuedCommand) {
            selectedQueue = local().commandHandler.prepareSelectedQueueCommand(
              queuedCommand,
              selection.messages,
              ctx,
              {
                target,
                assertSourceCurrent() {
                  if (!queueCurrent?.() || !current())
                    throw new Error(
                      "Live-rebind selected queue source authority changed.",
                    );
                },
                assertRecipientCurrent,
              },
            );
            if (!selectedQueue) return "protected";
          }
          coordinator = createCoordinator();
        }
        return coordinator.advance();
      },
    };
  };

  return {
    prepareLiveSelection,
  };
}

export function createTelegramLiveRebindRuntime<
  TContext,
  TMessage extends TelegramRoutedMessage,
>(
  deps: RebindDeps<TContext>,
  links: RebindPorts<TMessage, TContext>,
) {
  const { restoreSettlementTasks } = links;
  const classifyStagedMenu = (action: Commands.TelegramCommandAction): "menu" | "help" | undefined => {
    if (action.kind === "help") return "help";
    if (action.kind === "settings" && !deps.openSettingsMenu) return;
    if (Commands.getTelegramSelectedMenuName(action)) return "menu";
  };
  const classifyLocalLiveRebindCommand = (command: Commands.ParsedTelegramCommand | undefined): LocalLiveRebindCommand | undefined => {
    if (!command) return undefined;
    const action = Commands.buildTelegramCommandAction(command.name);
    const menu = classifyStagedMenu(action);
    if (menu) return { kind: menu, command };
    switch (action.kind) {
      case "abort": case "next": case "continue":
        return { kind: action.kind, command };
      case "stop":
        return deps.cancelNextDispatchAnnouncement ? { kind: "stop", command } : undefined;
      case "name": {
        const args = command.args.trim();
        const available = args ? deps.renameCurrentThread
          : deps.sendInteractiveMessage && deps.captureThreadNameRecipientAuthority;
        return available ? { kind: "name", command } : undefined;
      }
      case "compact": case "new":
        return deps.sendInteractiveMessage && deps.captureThreadNameRecipientAuthority ? { kind: "confirmation", command } : undefined;
      case "ignore": {
        const extension = Commands.findTelegramExtensionCommand(command.name);
        if (extension) return extension.selected ? { kind: "extension", command } : undefined;
        try {
          if (!("expandPromptTemplateCommand" in links)) return undefined;
          const expanded = links.expandPromptTemplateCommand(command.name, command.args);
          return expanded === undefined ? undefined
            : { kind: "template", command, expandedSha256: createHash("sha256").update(expanded).digest("hex") };
        } catch {
          return undefined;
        }
      }
    }
  };
  const chooseLiveRebind = (pending: TelegramLiveRebindPendingView<TMessage>, record: Threads.TelegramTopicTargetRecord): LiveRebindChoice | undefined => {
    const follower = record.owner?.kind === "manual-follower";
    const command = Commands.parseTelegramOperatorCommand(pending.messages);
    // An older follower may still advertise the retired shortcut.
    if (command?.name === Commands.RETIRED_STATUS_COMMAND) return undefined;
    // A grouped producer cannot borrow prompt admission, and a follower command needs one exact original.
    if (pending.messages.length > 1 && command &&
      (follower || Commands.findTelegramExtensionCommand(command.name))) return undefined;
    if (pending.messages.length === 1 && command) {
      if (pending.dispatchKind === "command" && "commandHandler" in links) {
        // Keep any local digest/port checks even for a held follower command. They never grant peer execution.
        const local = classifyLocalLiveRebindCommand(command);
        if (local) return local;
      }
      // The leader's registry does not decide which command a follower can execute.
      if (follower) return { kind: "follower", command };
    }
    return pending.dispatchKind === "prompt" ? { kind: "prompt" } : undefined;
  };
  const {
    inspectLiveRebindRecipient,
  } = createTelegramLiveRebindRecipientInspection<TContext, TMessage>({
    deps,
    links,
  });
  const {
    prepareLiveSelection,
  } = createTelegramLiveRebindSelectionPreparation<TContext, TMessage>({
    deps,
    classifyLocalLiveRebindCommand,
    links,
    inspectLiveRebindRecipient,
  });
  const observeLiveRebindLeaderWork = (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ) => inspectLiveRebindRecipient(intent, ctx, "work");
  const prepareLiveRebindLeaderCleanup = (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ) => inspectLiveRebindRecipient(intent, ctx, "cleanup");
  const prepareLiveRebindFollowerCleanup = (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ) => inspectLiveRebindRecipient(intent, ctx, "follower-cleanup");
  const issueLiveRebindLeaderCleanup = (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ) => inspectLiveRebindRecipient(intent, ctx, "issue");
  const issueLiveRebindFollowerCleanup = (
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ) => inspectLiveRebindRecipient(intent, ctx, "follower-issue");
  // One pacing chain per operation: a waiting timer or a running attempt; repeated choices never start another.
  const liveRebindCleanupChains = new Map<
    string,
    ReturnType<typeof setTimeout> | "running"
  >();
  // One hint slot per existing leader chain; a running attempt retains at most one coalesced recheck.
  const liveRebindCleanupWakers = new Map<string, (reason: "session-settled" | "delivery-drained") => void>();
  const captureLiveRebindCleanupScope = (ctx: TContext): (() => boolean) => {
    try {
      const generation = deps.getSessionGeneration?.(), instanceId = deps.getCurrentInstanceId?.(),
        epoch = deps.getCurrentLeaderEpoch?.(), store = deps.getWorkspaceRestoreStore?.(),
        operator = deps.configStore.getAllowedUserId();
      return () => {
        try {
          return deps.isContextActive?.(ctx) === true && deps.getSessionGeneration?.() === generation &&
            deps.getCurrentInstanceId?.() === instanceId && deps.getCurrentLeaderEpoch?.() === epoch &&
            deps.getWorkspaceRestoreStore?.() === store && deps.configStore.getAllowedUserId() === operator;
        } catch { return false; }
      };
    } catch { return () => false; }
  };
  /** End an unissued attempt honestly under fresh admission and current operator authority; no executor grant is borrowed. */
  const terminalizeUnissuedLiveRebindCleanup = async (
    expected: Threads.TelegramWorkspaceLiveRebindIntent,
    current: () => boolean,
  ): Promise<void> => {
    const run = deps.runWorkspaceOperation, enter = deps.enterState,
      store = deps.getWorkspaceRestoreStore?.();
    const instanceId = deps.getCurrentInstanceId?.(),
      epoch = deps.getCurrentLeaderEpoch?.(),
      operatorUserId = deps.configStore.getAllowedUserId();
    if (
      !run ||
      !store ||
      !instanceId ||
      epoch === undefined ||
      operatorUserId === undefined
    )
      return;
    const valid = () => current() && deps.runWorkspaceOperation === run && deps.enterState === enter;
    const assertCurrent = () => {
      if (!valid()) throw new Error("Live-rebind cleanup expiry authority changed.");
    };
    await run(
      {
        operationId: `live-cleanup-expiry-${randomBytes(16).toString("hex")}`,
        assertCurrent,
        operationKind: "workspace.live-rebind-cleanup",
        scopes: [{ kind: "profile" }],
      },
      async () => {
        assertCurrent();
        const intent = store
          .listLiveRebindings()
          .find((value) => value.request.operationId === expected.request.operationId);
        if (
          !current() ||
          !isDeepStrictEqual(intent, expected) ||
          intent?.phase !== "released" ||
          intent.cleanup !== undefined ||
          intent.operatorUserId !== operatorUserId
        )
          return;
        const publish = (stateLoan?: Threads.TelegramWorkspaceRestoreAuthority["stateLoan"]) => {
          if (!valid()) return;
          store.advanceLiveRebind(intent, "not-issued", {
            executor: { instanceId, leaderEpoch: String(epoch) },
            operatorUserId,
            isCurrent: valid,
            stateLoan,
          });
        };
        return enter ? enter(publish, valid) : publish();
      },
    );
  };
  /**
   * Bounded best-effort pacing after a confirmed release. Each attempt is a fresh `issue*` call; `not-ready` waits,
   * a finished outcome or an inactive session stops, and the window ends in `not-issued` so no released row becomes a
   * permanent rebinding blocker. Waiting timers never join settlement; only a running attempt does.
   */
  const scheduleLiveRebindCleanup = (
    operationId: string,
    role: "leader" | "follower",
    ctx: TContext,
    startedAtMs = Date.now(),
    attempt = 0,
    current = captureLiveRebindCleanupScope(ctx),
  ): void => {
    const pacing = deps.liveRebindCleanupSchedule;
    const chain = liveRebindCleanupChains.get(operationId);
    if (
      !pacing ||
      (attempt === 0 ? chain !== undefined : chain !== "running") ||
      !current()
    ) {
      if (attempt > 0 && chain === "running") {
        liveRebindCleanupChains.delete(operationId);
        liveRebindCleanupWakers.delete(operationId);
      }
      return;
    }
    let pendingWake: "session-settled" | "delivery-drained" | undefined;
    const wake = (reason: "session-settled" | "delivery-drained") => {
      if (!current()) return;
      if (liveRebindCleanupChains.get(operationId) === "running") {
        pendingWake = reason; return;
      }
      if (liveRebindCleanupChains.get(operationId) !== timer) return;
      if (reason === "delivery-drained") {
        let idle: unknown;
        try { idle = deps.isIdle?.(ctx); } catch { /* A missing idle observation is not a reason to hurry cleanup. */ }
        if (idle !== true) {
          // A streamed technical task can drain between deltas while Pi still runs. Keep one hint, not a polling loop.
          pendingWake = reason;
          return;
        }
      }
      clearTimeout(timer);
      attemptNow();
    };
    const attemptNow = () => {
      if (liveRebindCleanupChains.get(operationId) !== timer) return;
      pendingWake = undefined; // This fresh timer/settlement attempt consumes any previously deferred hint.
      liveRebindCleanupChains.set(operationId, "running");
      if (role === "leader") liveRebindCleanupWakers.set(operationId, wake);
      let continued = false;
      const task = (async () => {
        if (!current()) return;
        const intent = deps
          .getWorkspaceRestoreStore?.()
          ?.listLiveRebindings()
          .find((value) => value.request.operationId === operationId);
        if (intent?.phase !== "released" || intent.cleanup !== undefined)
          return;
        const result =
          role === "leader"
            ? await issueLiveRebindLeaderCleanup(intent, ctx)
            : await issueLiveRebindFollowerCleanup(intent, ctx);
        if (
          result?.status === "finished" ||
          !current()
        )
          return;
        if (Date.now() - startedAtMs >= pacing.windowMs) {
          return terminalizeUnissuedLiveRebindCleanup(intent, current);
        }
        continued = true;
        scheduleLiveRebindCleanup(
          operationId,
          role,
          ctx,
          startedAtMs,
          attempt + 1,
          current,
        );
        if (pendingWake) liveRebindCleanupWakers.get(operationId)?.(pendingWake);
      })()
        .catch((error) =>
          deps.recordRuntimeEvent?.("routing", error, {
            phase: "live-rebind-cleanup-schedule",
          }),
        )
        .finally(() => {
          if (
            !continued &&
            liveRebindCleanupChains.get(operationId) === "running"
          ) {
            liveRebindCleanupChains.delete(operationId);
            liveRebindCleanupWakers.delete(operationId);
          }
        });
      restoreSettlementTasks.add(task);
      void task.finally(() => restoreSettlementTasks.delete(task));
    };
    const timer = setTimeout(
      attemptNow,
      pacing.delaysMs[attempt] ?? pacing.intervalMs,
    );
    timer.unref?.();
    liveRebindCleanupChains.set(operationId, timer);
    // The first delay stays whole: a detached command reply still needs the released, cleanup-free row.
    if (role === "leader" && attempt > 0) liveRebindCleanupWakers.set(operationId, wake);
  };
  const wakeLiveRebindCleanup = (ctx: TContext, reason: "session-settled" | "delivery-drained"): void => {
    if (deps.isContextActive?.(ctx) !== true) return;
    for (const wake of [...liveRebindCleanupWakers.values()]) wake(reason);
  };

  return {
    classifyStagedMenu,
    chooseLiveRebind,
    prepareLiveSelection,
    observeLiveRebindLeaderWork,
    prepareLiveRebindLeaderCleanup,
    prepareLiveRebindFollowerCleanup,
    issueLiveRebindLeaderCleanup,
    issueLiveRebindFollowerCleanup,
    scheduleLiveRebindCleanup,
    wakeLiveRebindCleanup,
  };
}
