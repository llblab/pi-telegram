/**
 * Workspace slot rotation
 * Zones: telegram, workspace identity, lifecycle
 * Owns fail-closed protection, demand-driven pressure retirement, exact-intent admission,
 * successor recovery, and one-shot cleanup independent of durable slot release.
 */

import { isDeepStrictEqual } from "node:util";
import { resolveTelegramSessionJournalPath } from "./paths.ts";

import {
  isTelegramSessionRecipientMissing,
  type TelegramJournalNamespaceInspection,
  type TelegramUpdateJournalDeadQueueOwnerRecoveryInput,
  type TelegramUpdateJournalStore,
  type TelegramUpdateJournalDeadQueueOwnerRecoveryResult,
  type TelegramUpdateJournalEntry,
  type TelegramUpdateJournalQueueOwnerIdentity,
} from "./journal.ts";
import {
  areTelegramTargetsEqual as sameTarget,
  type TelegramTarget,
} from "./target.ts";
import {
  getTelegramApiErrorRequestTarget,
  isTelegramApiRequestRejected,
  type TelegramWorkspaceThreadDeletionTransport,
} from "./telegram-api.ts";
import {
  isTelegramTopicDeletionConfirmed,
} from "./thread-reconciler.ts";
import {
  getTelegramThreadOwnerFromProfileKey,
  getTelegramThreadOwnerKey,
  type TelegramTopicTargetStore,
  type TelegramWorkspaceExternalProtectionEvidence,
  type TelegramWorkspaceJournalSource,
  type TelegramWorkspaceProtectionState,
  type TelegramWorkspaceRetirementIntent,
  type TelegramWorkspaceRevokedWriter,
  type TelegramWorkspaceThreadBinding,
} from "./threads.ts";
import {
  createTelegramWorkspaceAdmissionOperationId,
  isTelegramWorkspaceRetirementFence,
  readTelegramWorkspaceAllocationFence,
  runWithTelegramWorkspaceAdmissionsAsync,
  settleTelegramWorkspaceFence,
  type TelegramWorkspaceAdmissionLedger,
  type TelegramWorkspaceAdmissionScope,
  type TelegramWorkspaceDeletionPermit,
  type TelegramWorkspaceRetirementFence,
} from "./workspace-admission.ts";
import {
  compareTelegramWorkspaceEligibleVictims,
  TELEGRAM_WORKSPACE_INACTIVITY_MS,
  planTelegramWorkspaceSlotAllocation,
  TelegramWorkspaceSlotUnavailableError,
  type TelegramWorkspaceSlotOccupancy,
  type TelegramWorkspaceSlotTargetIdentity,
} from "./workspace-slots.ts";

export interface TelegramWorkspaceOperationGate {
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
}

export function createTelegramWorkspaceOperationGate(): TelegramWorkspaceOperationGate {
  let tail: Promise<void> = Promise.resolve();
  return {
    runExclusive<T>(operation: () => Promise<T>): Promise<T> {
      const run = tail.then(operation);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

export type TelegramWorkspaceOperationRunner = <T>(
  input: {
    assertCurrent?: () => void;
    operationId: string;
    operationKind: string;
    scopes: readonly TelegramWorkspaceAdmissionScope[];
  },
  operation: () => Promise<T>,
) => Promise<T>;

export interface TelegramWorkspaceOperationRuntime extends TelegramWorkspaceOperationGate {
  run: TelegramWorkspaceOperationRunner;
}

export function createTelegramWorkspaceOperationRuntime(
  input: {
    gate?: TelegramWorkspaceOperationGate;
    getWorkspaceAdmission?: () =>
      | Pick<
          TelegramWorkspaceAdmissionLedger,
          "acquireAdmission" | "releaseAdmission"
        >
      | undefined;
    onReleaseError?: (error: unknown, operationKind: string) => void;
  } = {},
): TelegramWorkspaceOperationRuntime {
  const gate = input.gate ?? createTelegramWorkspaceOperationGate();
  const run: TelegramWorkspaceOperationRunner = (metadata, operation) => {
    const { assertCurrent } = metadata;
    const gated = () => gate.runExclusive(() => {
      assertCurrent?.();
      return operation();
    });
    if (!input.getWorkspaceAdmission) return gated();
    const admission = input.getWorkspaceAdmission();
    if (!admission) {
      throw new Error("Telegram Workspace admission authority is unavailable.");
    }
    return runWithTelegramWorkspaceAdmissionsAsync({
      ledger: admission,
      ...metadata,
      operation: gated,
      onReleaseError(error) {
        input.onReleaseError?.(error, metadata.operationKind);
      },
    });
  };
  return { run, runExclusive: gate.runExclusive };
}

export interface TelegramWorkspaceJournalProtectionCapture {
  sources: TelegramWorkspaceJournalProtectionSource[];
  complete: boolean;
}

type TelegramWorkspaceProtectionEntry = { update: unknown } & Partial<
  Pick<TelegramUpdateJournalEntry, "queueHandoff" | "queueOwner">
>;

interface TelegramWorkspaceJournalReader {
  recoveryKey?: string;
  journal: {
    read: () => { entries: readonly TelegramWorkspaceProtectionEntry[] };
  };
  readForProtection?: () => { entries: readonly TelegramWorkspaceProtectionEntry[] };
}

export function captureTelegramWorkspaceJournalProtectionSources(input: {
  binding: TelegramWorkspaceThreadBinding;
  resolveLeader: () => TelegramWorkspaceJournalReader | undefined;
  createFollowerResolver: (
    journalBindingKey: string,
  ) => () => TelegramWorkspaceJournalReader | undefined;
  createSessionResolver?: (
    recipientBindingKey: string,
    sessionId: string,
  ) => () => TelegramWorkspaceJournalReader | undefined;
  withJournalReference?: <T>(
    binding: TelegramWorkspaceJournalReader,
    operation: () => T,
  ) => T;
  namespace?: TelegramJournalNamespaceInspection;
  discovery?: {
    paths: readonly string[];
    complete: boolean;
    createResolver: (
      path: string,
    ) => () => TelegramWorkspaceJournalReader | undefined;
  };
  /** Snapshot-scoped reuse of binding-independent (shared/discovered) source reads. */
  sharedSourceReads?: Map<string, TelegramWorkspaceJournalProtectionSource>;
}): TelegramWorkspaceJournalProtectionCapture {
  const sources: TelegramWorkspaceJournalProtectionSource[] = [];
  let complete =
    input.binding.journalBindingsComplete === true ||
    input.discovery?.complete === true;
  const capture = (
    scope: TelegramWorkspaceJournalProtectionSource["scope"],
    resolve: () => TelegramWorkspaceJournalReader | undefined,
  ): void => {
    const sharedKey = getSharedSourceScopeKey(scope);
    let source =
      sharedKey === undefined
        ? undefined
        : input.sharedSourceReads?.get(sharedKey);
    if (!source) {
      source = readSource(scope, resolve);
      if (sharedKey !== undefined)
        input.sharedSourceReads?.set(sharedKey, source);
    }
    if (source.kind === "unknown") complete = false;
    sources.push(source);
  };
  const readSource = (
    scope: TelegramWorkspaceJournalProtectionSource["scope"],
    resolve: () => TelegramWorkspaceJournalReader | undefined,
  ): TelegramWorkspaceJournalProtectionSource => {
    try {
      const binding = resolve();
      if (!binding) return { kind: "unknown", scope };
      if (scope.kind === "binding" && scope.sessionId !== undefined && binding.recoveryKey && input.namespace &&
          isTelegramSessionRecipientMissing(input.namespace, scope.sessionId, scope.journalBindingKey, binding.recoveryKey)) {
        return { kind: "missing-session", scope };
      }
      const read = binding.readForProtection ?? binding.journal.read;
      const snapshot = input.withJournalReference
        ? input.withJournalReference(binding, read)
        : read();
      return {
        kind: "available",
        scope,
        entries: snapshot.entries,
      };
    } catch {
      return { kind: "unknown", scope };
    }
  };
  capture({ kind: "shared" }, input.resolveLeader);
  for (const journalBindingKey of input.binding.journalBindingKeys ?? []) {
    capture(
      {
        kind: "binding",
        bindingKey: input.binding.bindingKey,
        journalBindingKey,
      },
      input.createFollowerResolver(journalBindingKey),
    );
  }
  for (const source of input.binding.journalSources ?? []) {
    capture(
      {
        kind: "binding",
        bindingKey: input.binding.bindingKey,
        journalBindingKey: source.recipientBindingKey,
        sessionId: source.sessionId,
      },
      input.createSessionResolver?.(
        source.recipientBindingKey,
        source.sessionId,
      ) ?? (() => undefined),
    );
  }
  for (const path of input.discovery?.paths ?? []) {
    capture(
      { kind: "discovered", path },
      input.discovery!.createResolver(path),
    );
  }
  return { sources, complete };
}

function getSharedSourceScopeKey(
  scope: TelegramWorkspaceJournalProtectionSource["scope"],
): string | undefined {
  if (scope.kind === "shared") return "shared";
  if (scope.kind === "discovered") return `discovered:${scope.path}`;
  return undefined;
}

export type TelegramWorkspaceJournalProtectionSource =
  | {
      kind: "available";
      scope:
        | { kind: "shared" }
        | {
            kind: "binding";
            bindingKey: string;
            journalBindingKey: string;
            sessionId?: string;
          }
        | { kind: "discovered"; path: string };
      entries: readonly TelegramWorkspaceProtectionEntry[];
    }
  | {
      kind: "unknown" | "missing-session";
      scope:
        | { kind: "shared" }
        | {
            kind: "binding";
            bindingKey: string;
            journalBindingKey: string;
            sessionId?: string;
          }
        | { kind: "discovered"; path: string };
    };

function getJournalUpdateTarget(
  update: unknown,
): { chatId: number; threadId?: number } | undefined {
  if (!update || typeof update !== "object" || Array.isArray(update))
    return undefined;
  const record = update as Record<string, unknown>;
  if (record.message_reaction !== undefined) return undefined;
  const direct =
    record.message ?? record.edited_message ?? record.guest_message;
  const callback = record.callback_query;
  const message =
    direct ??
    (callback && typeof callback === "object" && !Array.isArray(callback)
      ? (callback as Record<string, unknown>).message
      : undefined);
  if (!message || typeof message !== "object" || Array.isArray(message))
    return undefined;
  const messageRecord = message as Record<string, unknown>;
  const chat = messageRecord.chat;
  if (!chat || typeof chat !== "object" || Array.isArray(chat))
    return undefined;
  const chatId = (chat as Record<string, unknown>).id;
  if (typeof chatId !== "number") return undefined;
  const threadId = messageRecord.message_thread_id;
  return {
    chatId,
    ...(typeof threadId === "number" ? { threadId } : {}),
  };
}

/** Pure negative custody test shared by the reclaimer and read-only prefilter. */
function isTelegramWorkspaceDeadQueueEntryReclaimable(
  entry: unknown,
): entry is TelegramUpdateJournalEntry & {
  state: "queued";
  queueKind: "prompt" | "control";
  queueReceiptId: string;
  queueOwner: NonNullable<TelegramUpdateJournalEntry["queueOwner"]>;
  queueHandoff?: undefined;
} {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    return false;
  const record = entry as Record<string, unknown>;
  const owner = record.queueOwner as TelegramUpdateJournalEntry["queueOwner"];
  return (
    record.state === "queued" &&
    (record.queueKind === "prompt" || record.queueKind === "control") &&
    typeof record.queueReceiptId === "string" &&
    record.queueReceiptId.length > 0 &&
    !!owner &&
    // The original target is not authority to reclaim a transferred receipt.
    owner.handoffId === undefined &&
    !record.queueHandoff
  );
}

function hasTelegramWorkspaceDeadQueueReclaimCandidate(
  binding: TelegramWorkspaceThreadBinding,
  capture: TelegramWorkspaceJournalProtectionCapture,
): boolean {
  if (!capture.complete) return false;
  let found = false;
  for (const source of capture.sources) {
    if (source.kind !== "available") return false;
    if (
      source.scope.kind === "binding" &&
      source.scope.bindingKey !== binding.bindingKey
    )
      continue;
    const bindingScoped = source.scope.kind === "binding";
    for (const entry of source.entries) {
      const target = getJournalUpdateTarget(entry.update);
      if (!target || !sameTarget(target, binding.target)) {
        if (bindingScoped) return false;
        continue;
      }
      if (!isTelegramWorkspaceDeadQueueEntryReclaimable(entry)) return false;
      found = true;
    }
  }
  return found;
}

type TelegramWorkspaceHandoffTargetResolver = (
  owner: TelegramUpdateJournalQueueOwnerIdentity,
) => TelegramTarget | undefined;

interface TelegramWorkspaceJournalTargetIndex {
  entries: readonly TelegramWorkspaceProtectionEntry[];
  entryCount: number;
  targets: Map<number, Set<number | undefined>>;
  unknown: boolean;
  cursor: number;
}
type TelegramWorkspaceJournalTargetIndexCache = Map<
  readonly TelegramWorkspaceProtectionEntry[],
  TelegramWorkspaceJournalTargetIndex
>;

function getTelegramJournalTargetIndex(
  entries: readonly TelegramWorkspaceProtectionEntry[],
  cache: TelegramWorkspaceJournalTargetIndexCache | undefined,
): TelegramWorkspaceJournalTargetIndex {
  const cached = cache?.get(entries);
  if (cached) return cached;
  const index: TelegramWorkspaceJournalTargetIndex = {
    entries,
    entryCount: entries.length,
    targets: new Map(),
    unknown: false,
    cursor: 0,
  };
  cache?.set(entries, index);
  return index;
}

function journalSourceProtectsTarget(
  index: TelegramWorkspaceJournalTargetIndex,
  target: TelegramTarget,
  resolveHandoffTarget?: TelegramWorkspaceHandoffTargetResolver,
): boolean {
  const chatId = target.chatId;
  const threadId = target.threadId;
  if (
    !Number.isNaN(chatId) &&
    !Number.isNaN(threadId) &&
    (index.targets.get(chatId)?.has(threadId) ?? false)
  )
    return true;
  const record = (extracted: TelegramTarget | undefined): boolean => {
    if (!extracted) {
      index.unknown = true;
      return false;
    }
    let threads = index.targets.get(extracted.chatId);
    if (!threads) {
      threads = new Set();
      index.targets.set(extracted.chatId, threads);
    }
    threads.add(extracted.threadId);
    return sameTarget(extracted, target);
  };
  while (index.cursor < index.entryCount) {
    const entry = index.entries[index.cursor]!;
    const originalMatches = record(getJournalUpdateTarget(entry.update));
    // Acceptance clears the offer but leaves its digest on the new owner in the
    // donor journal. Neither form persists the recipient's Workspace address.
    const offered = entry.queueHandoff?.recipientOwner;
    const offeredMatches = offered ? record(resolveHandoffTarget?.(offered)) : false;
    const accepted = entry.queueOwner?.handoffId ? entry.queueOwner : undefined;
    const acceptedMatches = accepted ? record(resolveHandoffTarget?.(accepted)) : false;
    index.cursor++;
    if (originalMatches || offeredMatches || acceptedMatches) return true;
  }
  return false;
}

function resolveAcceptedWorkProtectionWithCache(
  input: {
    binding: TelegramWorkspaceThreadBinding;
    localAcceptedTargets: readonly { chatId: number; threadId?: number }[];
    journalSources: readonly TelegramWorkspaceJournalProtectionSource[];
    sourcesComplete: boolean;
  },
  targetCache?: TelegramWorkspaceJournalTargetIndexCache,
  resolveHandoffTarget?: TelegramWorkspaceHandoffTargetResolver,
): TelegramWorkspaceProtectionState {
  let bindingTarget: TelegramTarget | undefined;
  const getBindingTarget = (): TelegramTarget => {
    if (!bindingTarget) {
      const { target } = input.binding;
      bindingTarget = { chatId: target.chatId, threadId: target.threadId };
    }
    return bindingTarget;
  };
  if (
    input.localAcceptedTargets.some((target) =>
      sameTarget(target, getBindingTarget()),
    )
  ) {
    return "protected";
  }
  let unknown = !input.sourcesComplete;
  for (const source of input.journalSources) {
    const relevant =
      source.scope.kind !== "binding" ||
      source.scope.bindingKey === input.binding.bindingKey;
    if (!relevant) continue;
    if (source.kind !== "available") {
      // A missing file is not an empty journal. Only pressure pruning may retire its metadata.
      unknown = true;
      continue;
    }
    if (source.scope.kind === "binding") {
      if (source.entries.length > 0) return "protected";
      continue;
    }
    const index = getTelegramJournalTargetIndex(source.entries, targetCache);
    if (index.entryCount === 0) continue;
    if (journalSourceProtectsTarget(index, getBindingTarget(), resolveHandoffTarget))
      return "protected";
    if (index.unknown) unknown = true;
  }
  return unknown ? "unknown" : "clear";
}

export function resolveTelegramWorkspaceAcceptedWorkProtection(input: {
  binding: TelegramWorkspaceThreadBinding;
  localAcceptedTargets: readonly { chatId: number; threadId?: number }[];
  journalSources: readonly TelegramWorkspaceJournalProtectionSource[];
  sourcesComplete: boolean;
}): TelegramWorkspaceProtectionState {
  return resolveAcceptedWorkProtectionWithCache(input);
}

export type TelegramWorkspaceJournalPruneResult =
  | {
      kind: "committed";
      binding: TelegramWorkspaceThreadBinding;
      removedKeys: string[];
      removedSources?: TelegramWorkspaceJournalSource[];
    }
  | {
      kind: "blocked";
      reason:
        | "incomplete-evidence"
        | "writer-not-quiescent"
        | "state-changed"
        | "publication-refused";
    };

type TelegramWorkspaceJournalPruneSelection =
  | {
      kind: "selected";
      removedKeys: string[];
      removedSources: TelegramWorkspaceJournalSource[];
    }
  | { kind: "blocked"; reason: "incomplete-evidence" | "writer-not-quiescent" };

function selectTelegramWorkspaceJournalPrune(input: {
  binding: TelegramWorkspaceThreadBinding;
  capture: TelegramWorkspaceJournalProtectionCapture;
  getJournalWriterProtection: (
    journalBindingKey: string,
  ) => TelegramWorkspaceProtectionState;
}): TelegramWorkspaceJournalPruneSelection {
  const address = (key: string, sessionId?: string) =>
    JSON.stringify([sessionId ?? null, key]);
  const keys = input.binding.journalBindingKeys ?? [];
  const sessions = input.binding.journalSources ?? [];
  const expected = [
    ...keys.map((key) => address(key)),
    ...sessions.map((source) =>
      address(source.recipientBindingKey, source.sessionId),
    ),
  ];
  const shared = input.capture.sources.filter(
    (source) => source.scope.kind === "shared",
  );
  const bindingSources = input.capture.sources.filter(
    (source) =>
      source.scope.kind === "binding" &&
      source.scope.bindingKey === input.binding.bindingKey,
  );
  const sourceByAddress = new Map(
    bindingSources.flatMap((source) =>
      source.scope.kind === "binding"
        ? [
            [
              address(source.scope.journalBindingKey, source.scope.sessionId),
              source,
            ] as const,
          ]
        : [],
    ),
  );
  const canPruneMissingSession = input.binding.inactiveSinceMs !== undefined &&
    input.binding.journalBindingsComplete === true;
  if (
    !input.capture.complete ||
    shared.length !== 1 ||
    shared[0]?.kind !== "available" ||
    bindingSources.length !== expected.length ||
    sourceByAddress.size !== expected.length ||
    expected.some((key) => {
      const source = sourceByAddress.get(key);
      return source?.kind !== "available" && !(
        canPruneMissingSession && source?.kind === "missing-session" &&
        source.scope.kind === "binding" && source.scope.sessionId !== undefined
      );
    })
  ) {
    return { kind: "blocked", reason: "incomplete-evidence" };
  }
  const empty = new Set(
    expected.filter((key) => {
      const source = sourceByAddress.get(key);
      return source?.kind === "missing-session" ||
        (source?.kind === "available" && source.entries.length === 0);
    }),
  );
  const emptyWriterKeys = new Set([
    ...keys.filter((key) => empty.has(address(key))),
    ...sessions
      .filter((source) =>
        empty.has(address(source.recipientBindingKey, source.sessionId)),
      )
      .map((source) => source.recipientBindingKey),
  ]);
  const quiescent = new Set(
    [...emptyWriterKeys].filter(
      (key) => input.getJournalWriterProtection(key) === "clear",
    ),
  );
  if (sessions.some(source =>
    sourceByAddress.get(address(source.recipientBindingKey, source.sessionId))?.kind === "missing-session" &&
    !quiescent.has(source.recipientBindingKey)
  )) return { kind: "blocked", reason: "writer-not-quiescent" };
  const removedKeys = keys.filter(
    (key) => empty.has(address(key)) && quiescent.has(key),
  );
  const removedSources = sessions.filter(
    (source) =>
      empty.has(address(source.recipientBindingKey, source.sessionId)) &&
      quiescent.has(source.recipientBindingKey),
  );
  if (
    empty.size > 0 &&
    removedKeys.length === 0 &&
    removedSources.length === 0
  ) {
    return { kind: "blocked", reason: "writer-not-quiescent" };
  }
  return { kind: "selected", removedKeys, removedSources };
}

export async function pruneTelegramWorkspaceJournalEvidence(input: {
  store: Pick<
    TelegramTopicTargetStore,
    "commitWorkspaceJournalEvidence" | "persistWorkspaceJournalEvidence"
  >;
  binding: TelegramWorkspaceThreadBinding;
  /** Capture fresh source evidence after admission, not a snapshot taken before the lease. */
  capture: () => TelegramWorkspaceJournalProtectionCapture;
  runExclusive: TelegramWorkspaceOperationGate["runExclusive"];
  getJournalWriterProtection: (
    journalBindingKey: string,
  ) => TelegramWorkspaceProtectionState;
  getLeaderEpoch: () => number | string | undefined;
  getProfileKey: () => string;
  admission: Pick<
    TelegramWorkspaceAdmissionLedger,
    "acquireAdmission" | "releaseAdmission"
  >;
  isCurrent?: () => boolean;
  onAdmissionReleaseError?: (error: unknown) => void;
}): Promise<TelegramWorkspaceJournalPruneResult> {
  const leaderEpoch = input.getLeaderEpoch();
  const profileKey = input.getProfileKey();
  const isCurrent = () =>
    leaderEpoch !== undefined &&
    input.getLeaderEpoch() === leaderEpoch &&
    input.getProfileKey() === profileKey &&
    input.isCurrent?.() !== false;
  const assertCurrent = () => {
    if (!isCurrent())
      throw new Error("Telegram Workspace journal pruning requires current leader authority.");
  };
  const operation = async (): Promise<TelegramWorkspaceJournalPruneResult> => {
    assertCurrent();
    let capture: TelegramWorkspaceJournalProtectionCapture;
    try {
      capture = input.capture();
    } catch {
      return { kind: "blocked", reason: "incomplete-evidence" };
    }
    const selection = selectTelegramWorkspaceJournalPrune({
      binding: input.binding,
      capture,
      getJournalWriterProtection: input.getJournalWriterProtection,
    });
    if (selection.kind === "blocked") return selection;
    const keys = input.binding.journalBindingKeys ?? [];
    const sessions = input.binding.journalSources ?? [];
    const { removedKeys, removedSources } = selection;
    const retainedKeys = keys.filter((key) => !removedKeys.includes(key));
    const retainedSources = sessions.filter(
      (source) => !removedSources.includes(source),
    );
    if (!isCurrent()) {
      throw new Error(
        "Telegram Workspace journal pruning lost leader authority.",
      );
    }
    const binding = input.store.commitWorkspaceJournalEvidence(
      input.binding,
      retainedKeys,
      input.binding.journalBindingsComplete === true,
      retainedSources,
    );
    if (!binding) return { kind: "blocked", reason: "state-changed" };
    if (removedKeys.length > 0 || removedSources.length > 0) {
      const published = await input.store.persistWorkspaceJournalEvidence(
        binding,
        isCurrent,
      );
      if (!isCurrent())
        throw new Error(
          "Telegram Workspace journal pruning lost leader authority.",
        );
      if (!published) return { kind: "blocked", reason: "publication-refused" };
    }
    if (!isCurrent()) {
      throw new Error(
        "Telegram Workspace journal pruning lost leader authority.",
      );
    }
    return {
      kind: "committed",
      binding,
      removedKeys,
      ...(removedSources.length
        ? { removedSources: removedSources.map((source) => ({ ...source })) }
        : {}),
    };
  };
  const result = await runWithTelegramWorkspaceAdmissionsAsync({
    ledger: input.admission,
    assertCurrent,
    operationId: createTelegramWorkspaceAdmissionOperationId(),
    operationKind: "workspace.prune-journal-evidence",
    scopes: [{ kind: "target", target: input.binding.target }],
    operation: () => input.runExclusive(operation),
    onReleaseError(error) {
      input.onAdmissionReleaseError?.(error);
    },
  });
  assertCurrent();
  return result;
}

export function captureTelegramWorkspaceExternalProtection(input: {
  binding: TelegramWorkspaceThreadBinding;
  getLiveOwnerProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceProtectionState;
  getLocalAcceptedTargets: (binding: TelegramWorkspaceThreadBinding) => {
    targets: readonly TelegramTarget[];
    complete: boolean;
  };
  captureJournalSources: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceJournalProtectionCapture;
  getDeliveryAuthorityProtection?: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceProtectionState;
}): TelegramWorkspaceExternalProtectionEvidence {
  return captureTelegramWorkspaceExternalProtectionWithCache(input);
}

function captureTelegramWorkspaceExternalProtectionWithCache(
  input: Parameters<typeof captureTelegramWorkspaceExternalProtection>[0],
  targetCache?: TelegramWorkspaceJournalTargetIndexCache,
  resolveHandoffTarget?: TelegramWorkspaceHandoffTargetResolver,
): TelegramWorkspaceExternalProtectionEvidence {
  let liveOwner: TelegramWorkspaceProtectionState = "unknown";
  let acceptedWork: TelegramWorkspaceProtectionState = "unknown";
  let deliveryAuthority: TelegramWorkspaceProtectionState = "unknown";
  try {
    liveOwner = input.getLiveOwnerProtection(input.binding);
  } catch {
    // Unavailable registry/process evidence must not clear a binding.
  }
  try {
    const journals = input.captureJournalSources(input.binding);
    const local = input.getLocalAcceptedTargets(input.binding);
    acceptedWork = resolveAcceptedWorkProtectionWithCache(
      {
        binding: input.binding,
        localAcceptedTargets: local.targets,
        journalSources: journals.sources,
        sourcesComplete: journals.complete && local.complete,
      },
      targetCache,
      resolveHandoffTarget,
    );
  } catch {
    // Unavailable queue or journal evidence must not clear accepted work.
  }
  try {
    deliveryAuthority =
      input.getDeliveryAuthorityProtection?.(input.binding) ?? "unknown";
  } catch {
    // Unavailable delivery evidence must not clear a binding.
  }
  return { liveOwner, acceptedWork, deliveryAuthority };
}

interface TelegramWorkspaceProtectionObserverDeps {
  listFollowers: () => readonly {
    target?: TelegramTarget;
    instanceId?: string;
    profileKey?: string;
    pid?: number;
    processBirthId?: string;
    sessionGeneration?: number;
  }[];
  getActiveTurnTarget: () => TelegramTarget | undefined;
  getQueuedItems: () => readonly { chatId: number; target?: TelegramTarget }[];
  resolveLeaderJournal: () => TelegramWorkspaceJournalReader | undefined;
  createFollowerJournalResolver: (
    journalBindingKey: string,
  ) => () => TelegramWorkspaceJournalReader | undefined;
  createSessionJournalResolver?: (
    recipientBindingKey: string,
    sessionId: string,
  ) => () => TelegramWorkspaceJournalReader | undefined;
  discoverFollowerJournals?: () => {
    paths: readonly string[];
    complete: boolean;
  };
  /** Strict read-only namespace evidence; it never substitutes for writer closure. */
  inspectJournalNamespace?: () => TelegramJournalNamespaceInspection;
  createJournalPathResolver?: (
    path: string,
  ) => () => TelegramWorkspaceJournalReader | undefined;
  withJournalReference?: <T>(
    binding: TelegramWorkspaceJournalReader,
    operation: () => T,
  ) => T;
  getJournalWriterProtection?: (
    journalBindingKey: string,
  ) => TelegramWorkspaceProtectionState;
  getDeliveryAuthorityProtection?: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceProtectionState;
}

export interface TelegramWorkspaceProtectionObserver {
  capture: ((
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence) & {
    withSnapshot?: <T>(capture: () => T) => T;
    captureForColdDetach?: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    /** Selection only: caller must hold exclusive revocation admission and independently
     * validate the exact pruned registration, custody, and delivery before detaching. */
    getPrunedWriterProtection?: (
      binding: TelegramWorkspaceThreadBinding,
      writer: TelegramWorkspaceRevokedWriter,
    ) => TelegramWorkspaceProtectionState;
    captureJournalSources?: (
      binding: TelegramWorkspaceThreadBinding,
    ) => TelegramWorkspaceJournalProtectionCapture;
    getJournalWriterProtection?: (
      journalBindingKey: string,
    ) => TelegramWorkspaceProtectionState;
  };
  captureJournalSources: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceJournalProtectionCapture;
  getJournalWriterProtection: (
    journalBindingKey: string,
  ) => TelegramWorkspaceProtectionState;
}

/** Shared read-only observer: protection and metadata pruning use the same scoped evidence path. */
export function createTelegramWorkspaceProtectionObserver(
  deps: TelegramWorkspaceProtectionObserverDeps,
): TelegramWorkspaceProtectionObserver {
  // One occupancy snapshot probes every binding synchronously; namespace and shared/discovered
  // journal reads are binding-independent, so read them once per snapshot instead of per binding.
  // Never widen this beyond one synchronous capture: post-fence rechecks need fresh evidence.
  let snapshot:
    | {
        namespace?: { value?: TelegramJournalNamespaceInspection; error?: unknown };
        reads: Map<string, TelegramWorkspaceJournalProtectionSource>;
        targets: TelegramWorkspaceJournalTargetIndexCache;
        resolveHandoffTarget?: TelegramWorkspaceHandoffTargetResolver;
      }
    | undefined;
  const inspectNamespace = (): TelegramJournalNamespaceInspection | undefined => {
    if (!snapshot) return deps.inspectJournalNamespace?.();
    if (!snapshot.namespace) {
      try {
        snapshot.namespace = { value: deps.inspectJournalNamespace?.() };
      } catch (error) {
        snapshot.namespace = { error };
      }
    }
    if ("error" in snapshot.namespace) throw snapshot.namespace.error;
    return snapshot.namespace.value;
  };
  const withSnapshot = <T>(run: () => T): T => {
    if (snapshot) return run();
    snapshot = { reads: new Map(), targets: new Map() };
    try {
      return run();
    } finally {
      snapshot = undefined;
    }
  };
  const captureJournalSources: TelegramWorkspaceProtectionObserver["captureJournalSources"] =
    (candidate) => {
      const namespace = inspectNamespace();
      if (
        deps.inspectJournalNamespace &&
        (!namespace ||
          namespace.sources.filter((source) => source.role === "polling")
            .length !== 1)
      )
        throw new Error(
          "Telegram strict namespace evidence is unavailable or incomplete.",
        );
      // An archived, never-routed waiting text has no recipient. Its chooser
      // remains protected; any live copy or ambiguous origin still blocks globally.
      const unconfirmed = namespace?.retainedInputs?.filter(original => original.state !== "committed");
      if (namespace && unconfirmed?.length) {
        const polling = namespace.sources.find(source => source.role === "polling");
        const active = new Set<number>();
        for (const { evidence } of namespace.sources)
          if (evidence.kind === "present") for (const entry of evidence.file.entries) active.add(entry.updateId);
        if (unconfirmed.some(original => {
          const address = original.waitingTextAddress;
          return !address || !polling || original.journalPath !== polling.path ||
            active.has(original.updateId) || address.chatId !== candidate.target.chatId ||
            address.threadId === candidate.target.threadId || candidate.target.threadId === undefined;
        })) throw new Error("Telegram namespace contains unresolved private retention evidence.");
      }
      const discovery = namespace
        ? {
            paths: namespace.sources
              .filter(
                (source) =>
                  source.role !== "polling" &&
                  source.evidence.kind === "present",
              )
              .map((source) => source.path),
            complete: true,
          }
        : candidate.journalBindingsComplete === true
          ? undefined
          : deps.discoverFollowerJournals?.();
      if (namespace && !deps.createJournalPathResolver)
        throw new Error(
          "Telegram strict namespace protection requires discovered source resolution.",
        );
      return captureTelegramWorkspaceJournalProtectionSources({
        binding: candidate,
        resolveLeader: deps.resolveLeaderJournal,
        createFollowerResolver: deps.createFollowerJournalResolver,
        ...(namespace ? { namespace } : {}),
        ...(deps.createSessionJournalResolver
          ? { createSessionResolver: deps.createSessionJournalResolver }
          : {}),
        ...(deps.withJournalReference
          ? { withJournalReference: deps.withJournalReference }
          : {}),
        ...(discovery && deps.createJournalPathResolver
          ? {
              discovery: {
                ...discovery,
                createResolver: deps.createJournalPathResolver,
              },
            }
          : {}),
        ...(snapshot ? { sharedSourceReads: snapshot.reads } : {}),
      });
    };
  const createHandoffTargetResolver = (): TelegramWorkspaceHandoffTargetResolver => {
    const key = (owner: TelegramUpdateJournalQueueOwnerIdentity) => JSON.stringify([
      owner.instanceId, owner.processId, owner.processBirthId, owner.sessionGeneration,
    ]);
    let targets: Map<string, TelegramTarget | undefined> | undefined;
    return (owner) => {
      if (!targets) {
        const registrations = new Map<string, TelegramTarget | undefined>();
        for (const follower of deps.listFollowers()) {
          const { instanceId, pid, processBirthId, sessionGeneration, target } = follower;
          if (!instanceId || pid === undefined || !processBirthId || sessionGeneration === undefined)
            continue;
          const id = key({ instanceId, processId: pid, processBirthId, sessionGeneration });
          const previous = registrations.get(id);
          const unambiguous = !registrations.has(id) ||
            (previous && target && sameTarget(previous, target));
          registrations.set(id, unambiguous && target?.threadId !== undefined
            ? { ...target }
            : undefined);
        }
        targets = registrations;
      }
      // A replacement registration cannot conclusively locate cold custody.
      return targets.get(key(owner));
    };
  };
  const getJournalWriterProtection =
    deps.getJournalWriterProtection ?? (() => "unknown");
  const getLiveOwnerProtection = (
    binding: TelegramWorkspaceThreadBinding,
    writer?: TelegramWorkspaceRevokedWriter,
    requireExact = false,
  ): TelegramWorkspaceProtectionState => {
    const owner = writer && getTelegramThreadOwnerFromProfileKey(writer.profileKey);
    // The manual owner key identifies the original role, not the Pi runtime registration.
    const exact = writer && owner?.kind === "manual-follower" &&
      owner.instanceId && getTelegramThreadOwnerKey(owner) === writer.profileKey && writer.instanceId &&
      writer.registrationGeneration && writer.registrationIncarnation &&
      writer.bindingKey === binding.bindingKey && writer.sessionId === binding.sessionId &&
      writer.target.threadId !== undefined && sameTarget(writer.target, binding.target) &&
      binding.journalBindingsComplete === true &&
      binding.journalSources?.some(source =>
        source.sessionId === writer.sessionId && source.recipientBindingKey === writer.profileKey)
      ? writer
      : undefined;
    if (deps.listFollowers().some(follower =>
      (follower.target && sameTarget(follower.target, binding.target)) ||
      (exact && (follower.instanceId === exact.instanceId || follower.profileKey === exact.profileKey))))
      return "protected";
    if (!deps.getJournalWriterProtection || (requireExact && !exact)) return "unknown";
    let unknown = binding.journalBindingsComplete !== true;
    // Keep an unqualified reference or another session with the same writer key in
    // the ordinary liveness check. Exact revocation is never key-wide closure.
    const writerKeys = new Set([
      ...(binding.journalBindingKeys ?? []),
      ...(binding.journalSources ?? [])
        .filter(source => !exact || source.sessionId !== exact.sessionId ||
          source.recipientBindingKey !== exact.profileKey)
        .map(source => source.recipientBindingKey),
    ]);
    for (const key of writerKeys) {
      const protection = getJournalWriterProtection(key);
      if (protection === "protected") return "protected";
      if (protection === "unknown") unknown = true;
    }
    if (exact && !writerKeys.has(exact.profileKey) &&
      getJournalWriterProtection(exact.profileKey) === "unknown") unknown = true;
    return unknown ? "unknown" : "clear";
  };
  const captureOne = function (
    binding: TelegramWorkspaceThreadBinding,
    coldDetach = false,
  ): TelegramWorkspaceExternalProtectionEvidence {
    return captureTelegramWorkspaceExternalProtectionWithCache(
      {
        binding,
        getLiveOwnerProtection(candidate) {
          return getLiveOwnerProtection(candidate, candidate.inactiveSinceMs !== undefined
            ? candidate.eviction?.revokedWriter
            : undefined);
        },
        getLocalAcceptedTargets(candidate) {
          const items = deps.getQueuedItems();
          const targets: TelegramTarget[] = [];
          const activeTarget = deps.getActiveTurnTarget();
          if (activeTarget) targets.push(activeTarget);
          let complete = true;
          for (const item of items) {
            if (item.target) targets.push(item.target);
            else if (item.chatId === candidate.target.chatId) complete = false;
          }
          return { targets, complete };
        },
        captureJournalSources: coldDetach ? (candidate) => {
          const capture = captureJournalSources(candidate);
          // Detachment keeps every reference. Only the subsequent pressure CAS may
          // forget a missing family; writer, local work and delivery checks still apply.
          if (!capture.complete || candidate.journalBindingsComplete !== true) return capture;
          return { ...capture, sources: capture.sources.filter(source => source.kind !== "missing-session") };
        } : captureJournalSources,
        ...(deps.getDeliveryAuthorityProtection
          ? {
              getDeliveryAuthorityProtection:
                deps.getDeliveryAuthorityProtection,
            }
          : {}),
      },
      snapshot?.targets,
      snapshot
        ? (snapshot.resolveHandoffTarget ??= createHandoffTargetResolver())
        : createHandoffTargetResolver(),
    );
  };
  return {
    capture: Object.assign((binding: TelegramWorkspaceThreadBinding) => captureOne(binding), {
      captureForColdDetach: (binding: TelegramWorkspaceThreadBinding) => captureOne(binding, true),
      withSnapshot,
      getPrunedWriterProtection(
        binding: TelegramWorkspaceThreadBinding,
        writer: TelegramWorkspaceRevokedWriter,
      ): TelegramWorkspaceProtectionState {
        if (binding.eviction || binding.inactiveSinceMs !== undefined) return "unknown";
        try {
          return getLiveOwnerProtection(binding, writer, true);
        } catch {
          return "unknown";
        }
      },
      captureJournalSources,
      getJournalWriterProtection,
    }),
    captureJournalSources,
    getJournalWriterProtection,
  };
}

/** Callable protection view retained for callers that need no metadata observation ports. */
export function createTelegramWorkspaceExternalProtectionCapture(
  deps: TelegramWorkspaceProtectionObserverDeps,
): TelegramWorkspaceProtectionObserver["capture"] {
  return createTelegramWorkspaceProtectionObserver(deps).capture;
}

export function createTelegramWorkspaceJournalEvidencePruner(
  deps: TelegramWorkspaceOperationGate & {
    store: TelegramTopicTargetStore;
    getAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
    getLeaderEpoch: () => number | string | undefined;
    protection: Pick<
      TelegramWorkspaceProtectionObserver,
      "captureJournalSources" | "getJournalWriterProtection"
    >;
  },
): (
  binding: TelegramWorkspaceThreadBinding,
  isCurrent: () => boolean,
) => Promise<TelegramWorkspaceJournalPruneResult> {
  return async (binding, isCurrent) => {
    const admission = deps.getAdmission();
    if (!admission) return { kind: "blocked", reason: "state-changed" };
    const profileKey = admission.getProfileKey();
    return pruneTelegramWorkspaceJournalEvidence({
      store: deps.store,
      binding,
      admission,
      runExclusive: deps.runExclusive,
      capture: () => deps.protection.captureJournalSources(binding),
      getJournalWriterProtection: deps.protection.getJournalWriterProtection,
      getLeaderEpoch: deps.getLeaderEpoch,
      getProfileKey: () => deps.getAdmission()?.getProfileKey() ?? "",
      isCurrent: () =>
        isCurrent() && deps.getAdmission()?.getProfileKey() === profileKey,
    });
  };
}

export function isCurrentTelegramWorkspaceBinding(
  store: Pick<TelegramTopicTargetStore, "listWorkspaceBindings">,
  expected: TelegramWorkspaceThreadBinding,
): boolean {
  return store
    .listWorkspaceBindings()
    .some((binding) => isDeepStrictEqual(binding, expected));
}

export interface TelegramWorkspaceDeadQueueJournalBinding {
  recoveryKey?: string;
  readForProtection?: () => { entries: readonly TelegramUpdateJournalEntry[] };
  journal: Pick<TelegramUpdateJournalStore, "recoverDeadQueueOwner">;
}

export type TelegramWorkspaceDeadQueueReclamation =
  | { kind: "not-needed" }
  | { kind: "recovered"; receipts: number; updateIds: number[] }
  | {
      kind: "blocked";
      reason:
        | "authority-changed"
        | "live-owner"
        | "local-work"
        | "incomplete-source"
        | "unsupported-custody"
        | "owner-alive"
        | "owner-unverifiable"
        | "mutation-refused"
        | "protection-retained";
    };

/**
 * Demand-only preparation for pressure retirement. Every removed group is still
 * owned by the journal's exact dead-owner CAS; this function never clears local
 * queue memory or turns unknown evidence into deletion authority.
 */
export function createTelegramWorkspaceDeadOwnerQueueReclaimer(deps: {
  getExternalProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence;
  getActiveTurnTarget: () => TelegramTarget | undefined;
  getQueuedItems: () => readonly { chatId: number; target?: TelegramTarget }[];
  resolveLeaderJournal: () =>
    TelegramWorkspaceDeadQueueJournalBinding | undefined;
  createFollowerJournalResolver: (
    journalBindingKey: string,
  ) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
  createSessionJournalResolver?: (
    recipientBindingKey: string,
    sessionId: string,
  ) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
  discoverFollowerJournals?: () => {
    paths: readonly string[];
    complete: boolean;
  };
  createJournalPathResolver?: (
    path: string,
  ) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
  withJournalReference?: <T>(
    binding: TelegramWorkspaceDeadQueueJournalBinding,
    operation: () => T,
  ) => T;
  getRecoveryOwner: () => TelegramUpdateJournalQueueOwnerIdentity;
  getQueueOwnerLiveness: (owner: {
    processId: number;
    processBirthId: string;
  }) => "alive" | "dead" | "unverifiable";
  isBindingCurrent: (binding: TelegramWorkspaceThreadBinding) => boolean;
  onMutationError?: (error: unknown) => void;
}): (
  binding: TelegramWorkspaceThreadBinding,
  isCurrent: () => boolean,
) => Promise<TelegramWorkspaceDeadQueueReclamation> {
  const localProtection = (
    binding: TelegramWorkspaceThreadBinding,
  ): "clear" | "protected" | "unknown" => {
    const active = deps.getActiveTurnTarget();
    if (active && sameTarget(active, binding.target)) return "protected";
    let unknown = false;
    for (const item of deps.getQueuedItems()) {
      if (item.target && sameTarget(item.target, binding.target))
        return "protected";
      if (!item.target && item.chatId === binding.target.chatId) unknown = true;
    }
    return unknown ? "unknown" : "clear";
  };
  return async (binding, isCurrent) => {
    if (!isCurrent() || !deps.isBindingCurrent(binding)) {
      return { kind: "blocked", reason: "authority-changed" };
    }
    // Session addresses require exact resolution; never substitute a flat same-hash journal.
    if (binding.journalSources?.length && !deps.createSessionJournalResolver)
      return { kind: "blocked", reason: "incomplete-source" };
    const initial = deps.getExternalProtection(binding);
    if (
      initial.liveOwner !== "clear" ||
      initial.deliveryAuthority !== "clear"
    ) {
      return { kind: "blocked", reason: "live-owner" };
    }
    if (localProtection(binding) !== "clear") {
      return { kind: "blocked", reason: "local-work" };
    }
    if (initial.acceptedWork === "clear") return { kind: "not-needed" };

    const discovery =
      binding.journalBindingsComplete === true
        ? undefined
        : deps.discoverFollowerJournals?.();
    let complete =
      binding.journalBindingsComplete === true || discovery?.complete === true;
    const sources: Array<{
      scope: "shared" | "binding" | "discovered";
      binding: TelegramWorkspaceDeadQueueJournalBinding;
      entries: readonly TelegramUpdateJournalEntry[];
    }> = [];
    const recoveryKeys = new Set<string>();
    const capture = (
      scope: "shared" | "binding" | "discovered",
      resolve: () => TelegramWorkspaceDeadQueueJournalBinding | undefined,
    ): void => {
      try {
        const source = resolve();
        if (!source?.recoveryKey || !source.readForProtection) {
          complete = false;
          return;
        }
        if (recoveryKeys.has(source.recoveryKey)) return;
        const snapshot = deps.withJournalReference
          ? deps.withJournalReference(source, source.readForProtection)
          : source.readForProtection();
        recoveryKeys.add(source.recoveryKey);
        sources.push({ scope, binding: source, entries: snapshot.entries });
      } catch {
        complete = false;
      }
    };
    capture("shared", deps.resolveLeaderJournal);
    for (const key of binding.journalBindingKeys ?? []) {
      capture("binding", deps.createFollowerJournalResolver(key));
    }
    for (const source of binding.journalSources ?? []) {
      capture(
        "binding",
        deps.createSessionJournalResolver!(
          source.recipientBindingKey,
          source.sessionId,
        ),
      );
    }
    for (const path of discovery?.paths ?? []) {
      if (!deps.createJournalPathResolver) {
        complete = false;
        break;
      }
      capture("discovered", deps.createJournalPathResolver(path));
    }
    if (!complete) return { kind: "blocked", reason: "incomplete-source" };

    const plans: Array<{
      source: TelegramWorkspaceDeadQueueJournalBinding;
      recovery: TelegramUpdateJournalDeadQueueOwnerRecoveryInput;
    }> = [];
    for (const source of sources) {
      const relevant =
        source.scope === "binding"
          ? [...source.entries]
          : source.entries.filter((entry) => {
              const target = getJournalUpdateTarget(entry.update);
              return !!target && sameTarget(target, binding.target);
            });
      if (
        source.scope === "binding" &&
        relevant.some((entry) => {
          const target = getJournalUpdateTarget(entry.update);
          return !target || !sameTarget(target, binding.target);
        })
      )
        return { kind: "blocked", reason: "unsupported-custody" };
      const seen = new Set<string>();
      for (const entry of relevant) {
        if (!isTelegramWorkspaceDeadQueueEntryReclaimable(entry)) {
          return { kind: "blocked", reason: "unsupported-custody" };
        }
        if (seen.has(entry.queueReceiptId)) continue;
        const receiptEntries = source.entries.filter(
          (candidate) => candidate.queueReceiptId === entry.queueReceiptId,
        );
        if (
          !receiptEntries.length ||
          receiptEntries.some((candidate) => {
            const target = getJournalUpdateTarget(candidate.update);
            return (
              candidate.state !== "queued" ||
              candidate.queueKind !== entry.queueKind ||
              !candidate.queueOwner ||
              candidate.queueHandoff !== undefined ||
              candidate.queueOwner.handoffId !== undefined ||
              !isDeepStrictEqual(candidate.queueOwner, entry.queueOwner) ||
              !target ||
              !sameTarget(target, binding.target)
            );
          })
        )
          return { kind: "blocked", reason: "unsupported-custody" };
        seen.add(entry.queueReceiptId);
        plans.push({
          source: source.binding,
          recovery: {
            queueKind: entry.queueKind,
            receiptId: entry.queueReceiptId,
            sourceUpdateIds: receiptEntries
              .map((candidate) => candidate.updateId)
              .sort((a, b) => a - b),
            deadOwner: entry.queueOwner,
            recoveryOwner: deps.getRecoveryOwner(),
          },
        });
      }
    }
    if (!plans.length)
      return { kind: "blocked", reason: "protection-retained" };
    for (const plan of plans) {
      let liveness: "alive" | "dead" | "unverifiable" = "unverifiable";
      try {
        liveness = deps.getQueueOwnerLiveness(plan.recovery.deadOwner);
      } catch {
        /* Unknown process evidence is never destructive authority. */
      }
      if (liveness === "alive")
        return { kind: "blocked", reason: "owner-alive" };
      if (liveness !== "dead")
        return { kind: "blocked", reason: "owner-unverifiable" };
    }

    const recoveredIds: number[] = [];
    for (const plan of plans) {
      if (!isCurrent() || !deps.isBindingCurrent(binding)) {
        return { kind: "blocked", reason: "authority-changed" };
      }
      const current = deps.getExternalProtection(binding);
      if (
        current.liveOwner !== "clear" ||
        current.deliveryAuthority !== "clear"
      ) {
        return { kind: "blocked", reason: "live-owner" };
      }
      if (localProtection(binding) !== "clear") {
        return { kind: "blocked", reason: "local-work" };
      }
      let result: TelegramUpdateJournalDeadQueueOwnerRecoveryResult;
      try {
        const recover = () => plan.source.journal.recoverDeadQueueOwner(plan.recovery);
        result = deps.withJournalReference ? deps.withJournalReference(plan.source, recover) : recover();
      } catch (error) {
        try {
          deps.onMutationError?.(error);
        } catch {
          /* Diagnostics are fail-open. */
        }
        return { kind: "blocked", reason: "mutation-refused" };
      }
      if (result.status === "owner-alive") {
        return { kind: "blocked", reason: "owner-alive" };
      }
      if (result.status === "owner-unverifiable") {
        return { kind: "blocked", reason: "owner-unverifiable" };
      }
      recoveredIds.push(...result.recoveredUpdateIds);
    }
    if (!isCurrent() || !deps.isBindingCurrent(binding)) {
      return { kind: "blocked", reason: "authority-changed" };
    }
    const after = deps.getExternalProtection(binding);
    if (
      after.liveOwner !== "clear" ||
      after.acceptedWork !== "clear" ||
      after.deliveryAuthority !== "clear"
    ) {
      return { kind: "blocked", reason: "protection-retained" };
    }
    return {
      kind: "recovered",
      receipts: plans.length,
      updateIds: recoveredIds.sort((a, b) => a - b),
    };
  };
}

export type TelegramWorkspaceRetirementAdoption =
  | { kind: "adopted"; intent: TelegramWorkspaceRetirementIntent }
  | {
      kind: "blocked";
      reason:
        | "intent-conflict"
        | "profile-changed"
        | "binding-changed"
        | "protection-changed"
        | "commit-rejected";
    };

export async function adoptTelegramWorkspaceRetirementIntent(input: {
  store: Pick<
    TelegramTopicTargetStore,
    | "captureWorkspaceSlotOccupancy"
    | "listWorkspaceBindings"
    | "listWorkspaceRetirementIntents"
    | "replaceWorkspaceRetirementIntent"
  >;
  intent: TelegramWorkspaceRetirementIntent;
  getExternalProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence;
  getLeaderEpoch: () => number | string | undefined;
  getProfileKey: () => string;
  isCurrent?: () => boolean;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
}): Promise<TelegramWorkspaceRetirementAdoption> {
  return input.runExclusive(async () => {
    const leaderEpoch = input.getLeaderEpoch();
    const profileKey = input.getProfileKey();
    const isCurrent = () =>
      leaderEpoch !== undefined &&
      input.getLeaderEpoch() === leaderEpoch &&
      input.getProfileKey() === profileKey &&
      input.isCurrent?.() !== false;
    if (!isCurrent())
      throw new Error(
        "Telegram Workspace retirement adoption requires current leader authority.",
      );
    const intents = input.store.listWorkspaceRetirementIntents();
    if (intents.length !== 1 || !isDeepStrictEqual(intents[0], input.intent)) {
      return { kind: "blocked", reason: "intent-conflict" };
    }
    if (input.intent.profileKey !== profileKey) {
      return { kind: "blocked", reason: "profile-changed" };
    }
    const binding = input.store
      .listWorkspaceBindings()
      .find(
        (candidate) => candidate.bindingKey === input.intent.binding.bindingKey,
      );
    if (!binding || !isDeepStrictEqual(binding, input.intent.binding)) {
      return { kind: "blocked", reason: "binding-changed" };
    }
    const eligible =
      input.store
        .captureWorkspaceSlotOccupancy(input.getExternalProtection, {
          expectedRetirement: input.intent,
        })
        .bindings.find(
          (candidate) => candidate.bindingKey === binding.bindingKey,
        )?.protection === "eligible";
    if (!eligible) return { kind: "blocked", reason: "protection-changed" };
    const replacement = { ...input.intent, leaderEpoch: leaderEpoch! };
    if (!isCurrent())
      throw new Error(
        "Telegram Workspace retirement adoption lost leader authority.",
      );
    if (
      !(await input.store.replaceWorkspaceRetirementIntent(
        input.intent,
        replacement,
        isCurrent,
      ))
    )
      return { kind: "blocked", reason: "commit-rejected" };
    return { kind: "adopted", intent: replacement };
  });
}

function isTelegramWorkspaceDeletionConfirmedAbsent(
  target: { chatId: number },
  error: unknown,
): boolean {
  if (!(error instanceof Error)) return false;
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  return status === 400 && isTelegramTopicDeletionConfirmed(target, error);
}

export type TelegramWorkspaceRetirementExecution =
  | { kind: "retired"; bindingKey: string; slot: string }
  | { kind: "cancelled"; reason: "delete-rejected" }
  | {
      kind: "retained";
      reason:
        | "stale-intent"
        | "protection-changed"
        | "admission-active"
        | "fence-conflict"
        | "permit-unavailable"
        | "authority-changed"
        | "commit-rejected"
        | "fence-release-unconfirmed";
    };

function matchesTelegramWorkspaceRetirementFence(
  fence: TelegramWorkspaceRetirementFence,
  intent: TelegramWorkspaceRetirementIntent,
): boolean {
  return (
    fence.retirementIntentId === intent.id &&
    fence.profileKey === intent.profileKey &&
    fence.bindingKey === intent.binding.bindingKey &&
    fence.slot === intent.binding.slot &&
    fence.target.chatId === intent.binding.target.chatId &&
    fence.target.threadId === intent.binding.target.threadId &&
    fence.retirementRequestedAtMs === intent.requestedAtMs
  );
}

async function cancelRejectedTelegramWorkspaceRetirement(
  input: Pick<
    Parameters<typeof executeTelegramWorkspaceRetirement>[0],
    "store" | "admission" | "getLeaderEpoch" | "getProfileKey" | "isCurrent"
  >,
  retained: TelegramWorkspaceRetirementFence,
): Promise<Exclude<TelegramWorkspaceRetirementExecution, { kind: "retired" }>> {
  const epoch = input.getLeaderEpoch();
  const isCurrent = () =>
    epoch !== undefined &&
    input.getLeaderEpoch() === epoch &&
    input.getProfileKey() === retained.profileKey &&
    input.isCurrent?.() !== false;
  if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
  if (
    retained.phase !== "deletion-rejected" ||
    (retained.destructiveKind ?? "pressure-retirement") !==
      "pressure-retirement"
  ) {
    return { kind: "retained", reason: "fence-conflict" };
  }
  const owner = input.admission.getOwner();
  const fence =
    retained.leaderEpoch === epoch && isDeepStrictEqual(retained.owner, owner)
      ? retained
      : input.admission.adoptRetirementFence(retained, {
          owner,
          leaderEpoch: epoch!,
        });
  if (fence.phase !== "deletion-rejected")
    return { kind: "retained", reason: "fence-conflict" };
  const bindingRetained = () =>
    input.store
      .listWorkspaceBindings()
      .some(
        (binding) =>
          binding.bindingKey === fence.bindingKey &&
          binding.slot === fence.slot &&
          sameTarget(binding.target, fence.target),
      );
  const intents = input.store.listWorkspaceRetirementIntents();
  if (
    !bindingRetained() ||
    intents.length > 1 ||
    (intents[0] && !matchesTelegramWorkspaceRetirementFence(fence, intents[0]))
  ) {
    return { kind: "retained", reason: "stale-intent" };
  }
  if (intents[0] && !input.store.removeWorkspaceRetirementIntent(intents[0])) {
    return { kind: "retained", reason: "commit-rejected" };
  }
  // Publish even after a same-store retry whose failed write left only a dirty
  // in-memory withdrawal. The rejection fence protects both commit prefixes.
  await input.store.persist();
  if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
  if (
    input.store.listWorkspaceRetirementIntents().length ||
    !bindingRetained()
  ) {
    return { kind: "retained", reason: "commit-rejected" };
  }
  try {
    await settleTelegramWorkspaceFence(input.admission, "completeRejectedRetirementFence", fence, isCurrent);
  } catch {
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
    if (input.admission.read().fence)
      return { kind: "retained", reason: "fence-release-unconfirmed" };
  }
  return { kind: "cancelled", reason: "delete-rejected" };
}

export async function executeTelegramWorkspaceRetirement(input: {
  store: Pick<
    TelegramTopicTargetStore,
    | "captureWorkspaceSlotOccupancy"
    | "listWorkspaceBindings"
    | "listWorkspaceRetirementIntents"
    | "commitWorkspaceRetirement"
    | "removeWorkspaceRetirementIntent"
    | "markStaleByTarget"
    | "persist"
  >;
  admission: Pick<
    TelegramWorkspaceAdmissionLedger,
    | "getOwner"
    | "read"
    | "acquireRetirementFence"
    | "acquireFenceWhenCurrent"
    | "settlementPhase"
    | "adoptRetirementFence"
    | "issueDeletionPermit"
    | "completeReleasedSlot"
    | "completeRejectedRetirementFence"
    | "releaseUnissuedRetirementFence"
    | "completeRetirementFence"
  >;
  intent: TelegramWorkspaceRetirementIntent;
  getExternalProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence;
  getLeaderEpoch: () => number | string | undefined;
  getProfileKey: () => string;
  isCurrent?: () => boolean;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  deleteForumTopic: (
    permit: TelegramWorkspaceDeletionPermit,
    body: { chat_id: number; message_thread_id: number },
    options: { maxAttempts: 1 },
  ) => Promise<unknown>;
  onCleanup?: (outcome: "confirmed" | "rejected" | "unconfirmed", target: TelegramTarget) => void;
}): Promise<TelegramWorkspaceRetirementExecution> {
  input = { ...input, intent: structuredClone(input.intent) };
  return input.runExclusive(async () => {
    const isCurrent = () =>
      input.getLeaderEpoch() === input.intent.leaderEpoch &&
      input.getProfileKey() === input.intent.profileKey &&
      input.isCurrent?.() !== false;
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
    if (
      !input.intent.binding.slot ||
      !/^[A-Z]$/u.test(input.intent.binding.slot)
    ) {
      return { kind: "retained", reason: "stale-intent" };
    }
    const owner = input.admission.getOwner();
    const storedFence = input.admission.read().fence;
    if (storedFence && !isTelegramWorkspaceRetirementFence(storedFence)) {
      return { kind: "retained", reason: "fence-conflict" };
    }
    let fence: TelegramWorkspaceRetirementFence | undefined = storedFence;
    if (
      fence &&
      ((fence.destructiveKind ?? "pressure-retirement") !== "pressure-retirement" ||
        !matchesTelegramWorkspaceRetirementFence(fence, input.intent))
    ) {
      return { kind: "retained", reason: "fence-conflict" };
    }
    if (
      fence &&
      (fence.leaderEpoch !== input.intent.leaderEpoch ||
        fence.owner.processId !== owner.processId ||
        fence.owner.processBirthId !== owner.processBirthId)
    ) {
      fence = input.admission.adoptRetirementFence(fence, {
        owner,
        leaderEpoch: input.intent.leaderEpoch,
      });
    }
    if (fence?.phase === "deletion-rejected") {
      return cancelRejectedTelegramWorkspaceRetirement(
        { ...input, isCurrent },
        fence,
      );
    }
    const intent = input.store
      .listWorkspaceRetirementIntents()
      .find((candidate) => isDeepStrictEqual(candidate, input.intent));
    const binding = input.store
      .listWorkspaceBindings()
      .find(
        (candidate) => candidate.bindingKey === input.intent.binding.bindingKey,
      );
    if (
      !intent ||
      !binding ||
      !isDeepStrictEqual(binding, input.intent.binding)
    ) {
      return { kind: "retained", reason: "stale-intent" };
    }
    if (fence?.phase === "commit-ready") {
      // Exact confirmed absence retires any same-target routing record that
      // survived the deletion attempt. The fence prevents replacement target
      // publication while this stale local projection is removed.
      input.store.markStaleByTarget(binding.target, "deleted");
    }
    const eligible = () =>
      input.store
        .captureWorkspaceSlotOccupancy(input.getExternalProtection, {
          expectedRetirement: input.intent,
        })
        .bindings.find(
          (candidate) =>
            candidate.bindingKey === input.intent.binding.bindingKey,
        )?.protection === "eligible";
    if (!eligible()) return { kind: "retained", reason: "protection-changed" };
    if (!fence) {
      const request = {
        // A fresh attempt after proven rejection must not revive an old permit.
        operationId: createTelegramWorkspaceAdmissionOperationId(),
        retirementIntentId: input.intent.id,
        bindingKey: binding.bindingKey,
        slot: binding.slot!,
        target: binding.target,
        leaderEpoch: input.intent.leaderEpoch,
        retirementRequestedAtMs: input.intent.requestedAtMs,
      };
      const acquired = input.admission.acquireFenceWhenCurrent
        ? await input.admission.acquireFenceWhenCurrent(request, isCurrent)
        : input.admission.acquireRetirementFence(request);
      if (!acquired) return { kind: "retained", reason: "authority-changed" };
      if (acquired.kind === "blocked") {
        return {
          kind: "retained",
          reason:
            acquired.reason === "admission-active"
              ? "admission-active"
              : "fence-conflict",
        };
      }
      fence = acquired.fence;
      if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
      // A fresh lease check cannot certify the binding observed before the State wait.
      if (!input.store.listWorkspaceRetirementIntents().some(row => isDeepStrictEqual(row, intent)) ||
          !input.store.listWorkspaceBindings().some(row => isDeepStrictEqual(row, binding))) {
        await settleTelegramWorkspaceFence(input.admission, "releaseUnissuedRetirementFence", fence, isCurrent);
        return { kind: "retained", reason: "stale-intent" };
      }
    }
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
    if (fence.phase === "fenced" && !eligible()) {
      await settleTelegramWorkspaceFence(input.admission, "releaseUnissuedRetirementFence", fence, isCurrent);
      return { kind: "retained", reason: "protection-changed" };
    }
    // Spend the single cleanup permit before publication. A crash on either side of
    // the local commit may strand a tab, never authorize a second deletion.
    let permit: TelegramWorkspaceDeletionPermit | undefined;
    if (fence.phase === "fenced") {
      const issued = input.admission.issueDeletionPermit(fence);
      if (issued.kind !== "issued") return { kind: "retained", reason: "permit-unavailable" };
      fence = issued.fence;
      permit = issued.permit;
    }
    if (fence.phase !== "deletion-issued" && fence.phase !== "commit-ready")
      return { kind: "retained", reason: "fence-conflict" };
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
    if (!eligible()) return { kind: "retained", reason: "protection-changed" };
    const issuedAt = fence.phase === "deletion-issued" ? fence.deletionIssuedAtMs : undefined;
    if (!await input.store.commitWorkspaceRetirement(input.intent, isCurrent, issuedAt))
      return { kind: "retained", reason: "commit-rejected" };
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };

    // The transport synchronously checks the still-held fence at issuance. Only
    // diagnostics can follow the await; a late result cannot mutate any binding.
    if (permit) {
      const report = (outcome: "confirmed" | "rejected" | "unconfirmed") => {
        try { if (isCurrent()) input.onCleanup?.(outcome, binding.target); } catch { /* diagnostic only */ }
      };
      const cleanup = async (issued: TelegramWorkspaceDeletionPermit) => {
        try {
          await input.deleteForumTopic(issued, {
            chat_id: binding.target.chatId, message_thread_id: binding.target.threadId,
          }, { maxAttempts: 1 });
          report("confirmed");
        } catch (error) {
          const target = getTelegramApiErrorRequestTarget(error);
          const exact = target && sameTarget(target, binding.target) &&
            isTelegramApiRequestRejected(error, "deleteForumTopic");
          report(!exact ? "unconfirmed" :
            isTelegramWorkspaceDeletionConfirmedAbsent(binding.target, error) ? "confirmed" : "rejected");
        }
      };
      void cleanup(permit);
    }
    if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
    try {
      await settleTelegramWorkspaceFence(input.admission,
        fence.phase === "deletion-issued" ? "completeReleasedSlot" : "completeRetirementFence", fence, isCurrent);
    } catch {
      if (!isCurrent()) return { kind: "retained", reason: "authority-changed" };
      if (input.admission.read().fence)
        return { kind: "retained", reason: "fence-release-unconfirmed" };
    }
    return {
      kind: "retired",
      bindingKey: binding.bindingKey,
      slot: binding.slot!,
    };
  });
}

export type TelegramWorkspaceRetirementPreparation =
  | { kind: "ready"; intent: TelegramWorkspaceRetirementIntent }
  | { kind: "not-needed"; reason: "free-capacity" }
  | {
      kind: "blocked";
      reason:
        | "invalid-state"
        | "protected-capacity"
        | "recent-activity"
        | "state-changed"
        | "existing-intent-conflict"
        | "stale-intent";
    };

export interface TelegramWorkspaceRetirementExpectedVictim {
  bindingKey: string;
  slot: string;
  target: TelegramWorkspaceSlotTargetIdentity;
}

function matchesTelegramWorkspaceRetirementExpectedVictim(
  expected: TelegramWorkspaceRetirementExpectedVictim,
  victim: {
    bindingKey: string;
    slot?: string | null;
    target: TelegramTarget;
  },
): boolean {
  return (
    typeof expected.slot === "string" &&
    typeof victim.slot === "string" &&
    expected.bindingKey === victim.bindingKey &&
    expected.slot.toLowerCase() === victim.slot.toLowerCase() &&
    sameTarget(expected.target, victim.target)
  );
}

export interface TelegramWorkspaceRetirementPreparationDeps {
  store: Pick<
    TelegramTopicTargetStore,
    | "captureWorkspaceSlotOccupancy"
    | "listWorkspaceBindings"
    | "listWorkspaceRetirementIntents"
    | "upsertWorkspaceRetirementIntent"
    | "removeWorkspaceRetirementIntent"
    | "persist"
  >;
  getExternalProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence;
  getLeaderEpoch: () => number | string | undefined;
  getProfileKey: () => string;
  isCurrent?: () => boolean;
  getNowMs?: () => number;
  expectedVictim?: TelegramWorkspaceRetirementExpectedVictim;
}

export function canResetPressureJournal(
  listBindings: () => readonly TelegramWorkspaceThreadBinding[],
  listFollowers: () => readonly { slot?: string }[],
  getProfileName: () => string | undefined,
  path: string,
): boolean {
  const profile = getProfileName();
  const owners = listBindings().filter(binding => binding.journalSources?.some(source =>
    resolveTelegramSessionJournalPath(source.sessionId, source.recipientBindingKey, undefined, profile) === path));
  const binding = owners.length === 1 ? owners[0] : undefined;
  const now = Date.now();
  return !!binding?.slot && binding.journalBindingsComplete === true &&
    isTelegramWorkspaceDetachedPressureAgeMet(getTelegramWorkspaceDetachedVictimRankMs(binding, now), now) &&
    !listFollowers().some(row => row.slot === binding.slot);
}

export function isTelegramWorkspaceDetachedPressureAgeMet(signalMs: number | undefined, nowMs: number): boolean {
  return signalMs !== undefined && Number.isFinite(signalMs) && signalMs >= 0 &&
    Number.isFinite(nowMs) && nowMs - signalMs >= TELEGRAM_WORKSPACE_INACTIVITY_MS;
}

/** Detachment does not refresh genuine slot-use history. */
export function getTelegramWorkspaceDetachedVictimRankMs(
  binding: TelegramWorkspaceThreadBinding,
  nowMs: number,
): number | undefined {
  const inactive = binding.inactiveSinceMs;
  if (inactive === undefined || !Number.isFinite(inactive) || inactive < 0 || inactive > nowMs)
    return undefined;
  const rank = binding.lastMeaningfulUseAtMs ?? inactive;
  return Number.isFinite(rank) && rank >= 0 && rank <= nowMs ? rank : undefined;
}

function planDetachedWorkspaceSlotAllocation(
  snapshot: Parameters<typeof planTelegramWorkspaceSlotAllocation>[0],
  bindings: readonly TelegramWorkspaceThreadBinding[],
) {
  const byKey = new Map(bindings.map((binding) => [binding.bindingKey, binding]));
  return planTelegramWorkspaceSlotAllocation({
    ...snapshot,
    bindings: snapshot.bindings.map((entry) => {
      if (entry.protection !== "eligible") return entry;
      const binding = byKey.get(entry.bindingKey);
      if (!binding || binding.inactiveSinceMs !== entry.inactiveSinceMs ||
          binding.slot?.toLowerCase() !== entry.slot)
        return { ...entry, protection: "unknown" };
      return {
        ...entry,
        inactiveSinceMs: getTelegramWorkspaceDetachedVictimRankMs(binding, snapshot.nowMs),
        pressureDeferred: !isTelegramWorkspaceDetachedPressureAgeMet(getTelegramWorkspaceDetachedVictimRankMs(binding, snapshot.nowMs), snapshot.nowMs),
      };
    }),
  });
}

function findEligibleCandidate(
  occupancy: readonly TelegramWorkspaceSlotOccupancy[],
  reservedSlots: readonly string[],
  nowMs: number,
  bindings: readonly TelegramWorkspaceThreadBinding[],
):
  | { kind: "candidate"; candidate: TelegramWorkspaceSlotOccupancy }
  | Exclude<TelegramWorkspaceRetirementPreparation, { kind: "ready" }> {
  const allocation = planDetachedWorkspaceSlotAllocation({
    bindings: occupancy,
    reservedSlots,
    nowMs,
  }, bindings);
  if (allocation.kind === "free") {
    return { kind: "not-needed", reason: "free-capacity" };
  }
  if (allocation.kind === "blocked") return allocation;
  return { kind: "candidate", candidate: allocation.candidate };
}

export async function prepareTelegramWorkspaceRetirement(
  deps: TelegramWorkspaceRetirementPreparationDeps,
): Promise<TelegramWorkspaceRetirementPreparation> {
  const getNowMs = deps.getNowMs ?? Date.now;
  const leaderEpoch = deps.getLeaderEpoch();
  const profileKey = deps.getProfileKey();
  const isCurrent = () =>
    leaderEpoch !== undefined &&
    deps.getLeaderEpoch() === leaderEpoch &&
    deps.getProfileKey() === profileKey &&
    deps.isCurrent?.() !== false;
  if (!isCurrent())
    throw new Error(
      "Telegram Workspace retirement requires current leader authority.",
    );

  const existing = deps.store.listWorkspaceRetirementIntents();
  if (existing.length > 1) {
    return { kind: "blocked", reason: "existing-intent-conflict" };
  }
  if (existing.length === 1) {
    const intent = existing[0]!;
    if (
      deps.expectedVictim &&
      !matchesTelegramWorkspaceRetirementExpectedVictim(
        deps.expectedVictim,
        intent.binding,
      )
    ) {
      return { kind: "blocked", reason: "existing-intent-conflict" };
    }
    const binding = deps.store
      .listWorkspaceBindings()
      .find((candidate) => candidate.bindingKey === intent.binding.bindingKey);
    const snapshot = deps.store.captureWorkspaceSlotOccupancy(
      deps.getExternalProtection,
      { expectedRetirement: intent },
    );
    const candidate = snapshot.bindings.find(
      (entry) => entry.bindingKey === intent.binding.bindingKey,
    );
    if (
      intent.profileKey !== profileKey ||
      intent.leaderEpoch !== leaderEpoch ||
      !binding ||
      !isDeepStrictEqual(binding, intent.binding) ||
      candidate?.protection !== "eligible"
    ) {
      return { kind: "blocked", reason: "stale-intent" };
    }
    if (!isCurrent())
      throw new Error("Telegram Workspace retirement lost leader authority.");
    await deps.store.persist();
    if (!isCurrent())
      throw new Error("Telegram Workspace retirement lost leader authority.");
    return { kind: "ready", intent };
  }

  const nowMs = getNowMs();
  const snapshot = deps.store.captureWorkspaceSlotOccupancy(
    deps.getExternalProtection,
  );
  const bindings = deps.store.listWorkspaceBindings();
  const selection = findEligibleCandidate(
    snapshot.bindings,
    snapshot.reservedSlots,
    nowMs,
    bindings,
  );
  if (selection.kind !== "candidate") return selection;
  const selected = selection.candidate;
  const binding = bindings.find((candidate) => candidate.bindingKey === selected.bindingKey);
  if (
    !binding?.slot ||
    binding.slot.toLowerCase() !== selected.slot ||
    getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs) !== selected.inactiveSinceMs
  ) {
    return { kind: "blocked", reason: "state-changed" };
  }
  if (
    deps.expectedVictim &&
    !matchesTelegramWorkspaceRetirementExpectedVictim(
      deps.expectedVictim,
      binding,
    )
  ) {
    return { kind: "blocked", reason: "state-changed" };
  }
  const intent: TelegramWorkspaceRetirementIntent = {
    id: `workspace-retirement:pressure:${binding.bindingKey}:${binding.slot}:${binding.inactiveSinceMs}`,
    reason: "pressure",
    profileKey,
    binding,
    leaderEpoch: leaderEpoch!,
    requestedAtMs: nowMs,
  };
  if (!isCurrent())
    throw new Error("Telegram Workspace retirement lost leader authority.");
  if (!deps.store.upsertWorkspaceRetirementIntent(intent)) {
    return { kind: "blocked", reason: "state-changed" };
  }
  const rechecked = deps.store
    .captureWorkspaceSlotOccupancy(deps.getExternalProtection, {
      expectedRetirement: intent,
    })
    .bindings.find((candidate) => candidate.bindingKey === binding.bindingKey);
  if (rechecked?.protection !== "eligible" ||
      rechecked.inactiveSinceMs !== binding.inactiveSinceMs ||
      !isTelegramWorkspaceDetachedPressureAgeMet(selected.inactiveSinceMs, getNowMs()) || !isCurrent()) {
    deps.store.removeWorkspaceRetirementIntent(intent);
    if (!isCurrent())
      throw new Error("Telegram Workspace retirement lost leader authority.");
    return { kind: "blocked", reason: "state-changed" };
  }
  await deps.store.persist();
  if (!isCurrent())
    throw new Error("Telegram Workspace retirement lost leader authority.");
  return { kind: "ready", intent };
}

export type TelegramWorkspaceRetirementLifecycleResult =
  | TelegramWorkspaceRetirementExecution
  | Extract<TelegramWorkspaceRetirementPreparation, { kind: "not-needed" }>
  | {
      kind: "blocked";
      stage: "preparation" | "adoption";
      reason: string;
    };

export async function runTelegramWorkspaceRetirementLifecycle(input: {
  store: TelegramWorkspaceRetirementPreparationDeps["store"] &
    Pick<
      TelegramTopicTargetStore,
      | "replaceWorkspaceRetirementIntent"
      | "commitWorkspaceRetirement"
      | "isRetiredWorkspaceTarget"
      | "markStaleByTarget"
    >;
  getExternalProtection: (
    binding: TelegramWorkspaceThreadBinding,
  ) => TelegramWorkspaceExternalProtectionEvidence;
  getLeaderEpoch: () => number | string | undefined;
  getProfileKey: () => string;
  isCurrent?: () => boolean;
  getNowMs?: () => number;
  expectedVictim?: TelegramWorkspaceRetirementExpectedVictim;
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  admission: Parameters<
    typeof executeTelegramWorkspaceRetirement
  >[0]["admission"];
  deleteForumTopic: Parameters<
    typeof executeTelegramWorkspaceRetirement
  >[0]["deleteForumTopic"];
  onCleanup?: Parameters<typeof executeTelegramWorkspaceRetirement>[0]["onCleanup"];
}): Promise<TelegramWorkspaceRetirementLifecycleResult> {
  let intent = input.store.listWorkspaceRetirementIntents()[0];
  const retainedFence = input.admission.read().fence;
  if (
    input.expectedVictim &&
    ((intent &&
      !matchesTelegramWorkspaceRetirementExpectedVictim(
        input.expectedVictim,
        intent.binding,
      )) ||
      (!intent &&
        retainedFence &&
        isTelegramWorkspaceRetirementFence(retainedFence) &&
        !matchesTelegramWorkspaceRetirementExpectedVictim(
          input.expectedVictim,
          retainedFence,
        )))
  ) {
    return {
      kind: "blocked",
      stage: "adoption",
      reason: "existing-intent-conflict",
    };
  }
  if (
    retainedFence &&
    isTelegramWorkspaceRetirementFence(retainedFence) &&
    retainedFence.phase === "deletion-rejected"
  ) {
    return input.runExclusive(() =>
      cancelRejectedTelegramWorkspaceRetirement(input, retainedFence),
    );
  }
  if (
    !intent &&
    retainedFence &&
    isTelegramWorkspaceRetirementFence(retainedFence) &&
    (retainedFence.destructiveKind ?? "pressure-retirement") ===
      "pressure-retirement" &&
    (retainedFence.phase === "commit-ready" || retainedFence.phase === "deletion-issued")
  ) {
    return input.runExclusive(async () => {
      const epoch = input.getLeaderEpoch();
      if (
        epoch === undefined ||
        input.getProfileKey() !== retainedFence.profileKey ||
        input.isCurrent?.() === false
      )
        return { kind: "retained", reason: "authority-changed" };
      if (
        input.store.listWorkspaceRetirementIntents().length ||
        input.store
          .listWorkspaceBindings()
          .some(binding => binding.bindingKey === retainedFence.bindingKey ||
            binding.slot === retainedFence.slot || sameTarget(binding.target, retainedFence.target)) ||
        (retainedFence.phase === "deletion-issued" &&
          !input.store.isRetiredWorkspaceTarget(retainedFence.target, retainedFence.deletionIssuedAtMs))
      ) {
        return { kind: "retained", reason: "stale-intent" };
      }
      const owner = input.admission.getOwner();
      const fence =
        retainedFence.leaderEpoch === epoch &&
        isDeepStrictEqual(retainedFence.owner, owner)
          ? retainedFence
          : input.admission.adoptRetirementFence(retainedFence, {
              owner,
              leaderEpoch: epoch,
            });
      if (fence.slot === null)
        return { kind: "retained", reason: "stale-intent" };
      const current = () => input.getLeaderEpoch() === epoch && input.getProfileKey() === fence.profileKey && input.isCurrent?.() !== false;
      await settleTelegramWorkspaceFence(input.admission,
        fence.phase === "deletion-issued" ? "completeReleasedSlot" : "completeRetirementFence", fence, current);
      return {
        kind: "retired",
        bindingKey: fence.bindingKey,
        slot: fence.slot,
      };
    });
  }
  if (intent) {
    if (
      retainedFence &&
      isTelegramWorkspaceRetirementFence(retainedFence) &&
      retainedFence.phase === "commit-ready" &&
      matchesTelegramWorkspaceRetirementFence(retainedFence, intent)
    ) {
      const resumed = await input.runExclusive(async () => {
        const epoch = input.getLeaderEpoch();
        const profileKey = input.getProfileKey();
        const isCurrent = () =>
          epoch !== undefined &&
          input.getLeaderEpoch() === epoch &&
          input.getProfileKey() === profileKey &&
          input.isCurrent?.() !== false;
        if (!isCurrent() || intent!.profileKey !== profileKey) return undefined;
        const intents = input.store.listWorkspaceRetirementIntents();
        const binding = input.store
          .listWorkspaceBindings()
          .find(
            (candidate) => candidate.bindingKey === intent!.binding.bindingKey,
          );
        if (
          intents.length !== 1 ||
          !isDeepStrictEqual(intents[0], intent) ||
          !binding ||
          !isDeepStrictEqual(binding, intent.binding)
        )
          return undefined;
        if (intent!.leaderEpoch === epoch) return intent;
        const replacement = { ...intent!, leaderEpoch: epoch! };
        return (await input.store.replaceWorkspaceRetirementIntent(
          intent!,
          replacement,
          isCurrent,
        ))
          ? replacement
          : undefined;
      });
      if (!resumed)
        return {
          kind: "blocked",
          stage: "adoption",
          reason: "commit-rejected",
        };
      intent = resumed;
    } else {
      const adoption = await adoptTelegramWorkspaceRetirementIntent({
        store: input.store,
        intent,
        getExternalProtection: input.getExternalProtection,
        getLeaderEpoch: input.getLeaderEpoch,
        getProfileKey: input.getProfileKey,
        isCurrent: input.isCurrent,
        runExclusive: input.runExclusive,
      });
      if (adoption.kind !== "adopted") {
        return { kind: "blocked", stage: "adoption", reason: adoption.reason };
      }
      intent = adoption.intent;
    }
  } else {
    const preparation = await prepareTelegramWorkspaceRetirement({
      store: input.store,
      getExternalProtection: input.getExternalProtection,
      getLeaderEpoch: input.getLeaderEpoch,
      getProfileKey: input.getProfileKey,
      isCurrent: input.isCurrent,
      getNowMs: input.getNowMs,
      expectedVictim: input.expectedVictim,
    });
    if (preparation.kind === "not-needed") return preparation;
    if (preparation.kind === "blocked") {
      return {
        kind: "blocked",
        stage: "preparation",
        reason: preparation.reason,
      };
    }
    intent = preparation.intent;
  }
  return executeTelegramWorkspaceRetirement({
    store: input.store,
    intent,
    getExternalProtection: input.getExternalProtection,
    getLeaderEpoch: input.getLeaderEpoch,
    getProfileKey: input.getProfileKey,
    isCurrent: input.isCurrent,
    runExclusive: input.runExclusive,
    admission: input.admission,
    deleteForumTopic: input.deleteForumTopic,
    onCleanup: input.onCleanup,
  });
}

export type TelegramWorkspaceCapacityRunner = <T>(
  operation: () => Promise<T>,
) => Promise<T>;

export interface TelegramWorkspaceSlotRotationPorts extends TelegramWorkspaceOperationGate {
  getAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
  deleteThread: TelegramWorkspaceThreadDeletionTransport;
  /** Best effort after durable release; cannot block admission of its replacement. */
  settleReleasedJournalSources?: (isCurrent: () => boolean) => Promise<void>;
  shouldDeleteReleasedThread?: () => Promise<boolean> | boolean;
  recoverDamagedJournal?: (isCurrent: () => boolean) => Promise<boolean>;
  /** Returns the exact revoked victim; undefined leaves ordinary detached rotation in charge. */
  selectAndRevokePrunedWriter?: (
    isCurrent: () => boolean,
  ) => Promise<TelegramWorkspaceRetirementExpectedVictim | undefined>;
  pruneJournalEvidence?: (
    binding: TelegramWorkspaceThreadBinding,
    isCurrent: () => boolean,
  ) => Promise<TelegramWorkspaceJournalPruneResult>;
  reclaimDeadOwnerQueuedWork?: (
    binding: TelegramWorkspaceThreadBinding,
    isCurrent: () => boolean,
  ) => Promise<TelegramWorkspaceDeadQueueReclamation>;
}

/** Retry allocation once, only after the failed operation released all ordinary leases. */
export function createTelegramWorkspaceSlotRotation(
  input: TelegramWorkspaceSlotRotationPorts & {
    getSessionGeneration?: () => number;
    onReleaseError?: (error: unknown, operationKind: string) => void;
    store: TelegramTopicTargetStore;
    getLeaderEpoch: () => number | string | undefined;
    /** Live occupancy may refuse a fresh rotation before any journal recovery. */
    assertLiveCapacityAllowsRotation?: () => void;
    releaseInactiveAssignment?: (isCurrent: () => boolean) => Promise<TelegramTarget | "free" | undefined>;
    getExternalProtection: TelegramWorkspaceProtectionObserver["capture"];
    recordEvent: (message: string, details: Record<string, unknown>) => void;
  },
): TelegramWorkspaceCapacityRunner {
  const requests = createTelegramWorkspaceOperationGate();
  // Recovery takes ordinary admission before the shared gate. Retirement itself uses only its destructive fence.
  const recovery = createTelegramWorkspaceOperationRuntime({
    gate: input,
    getWorkspaceAdmission: input.getAdmission,
    onReleaseError: input.onReleaseError,
  });
  return async (operation) => {
    const admission = input.getAdmission();
    const epoch = input.getLeaderEpoch();
    if (!admission || epoch === undefined) return operation();
    const profileKey = admission.getProfileKey(), generation = input.getSessionGeneration?.();
    const isCurrent = () =>
      input.getSessionGeneration?.() === generation && input.getLeaderEpoch() === epoch &&
      input.getAdmission()?.getProfileKey() === profileKey;
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error("Telegram Workspace rotation lost leader authority.");
    };
    return requests.runExclusive(async () => {
      if (!isCurrent())
        throw new Error("Telegram Workspace allocation lost leader authority.");
      const rotate = async (expectedVictim?: TelegramWorkspaceRetirementExpectedVictim) => {
        const result = await input.runExclusive(async () => {
          if (!isCurrent())
            throw new Error(
              "Telegram Workspace rotation lost leader authority.",
            );
          await input.store.load();
          if (!isCurrent())
            throw new Error(
              "Telegram Workspace rotation lost leader authority.",
            );
          return runTelegramWorkspaceRetirementLifecycle({
            store: input.store,
            admission,
            getExternalProtection: input.getExternalProtection,
            getLeaderEpoch: input.getLeaderEpoch,
            getProfileKey: () => profileKey,
            isCurrent,
            expectedVictim,
            // This entire lifecycle already owns the shared gate, without an admission lease.
            runExclusive: async (action) => action(),
            onCleanup(outcome, target) {
              input.recordEvent("Retired Workspace Thread cleanup.", { phase: "pressure-cleanup", outcome, threadId: target.threadId });
            },
            deleteForumTopic(permit, body) {
              let spent = false;
              return input.deleteThread(() => {
                if (spent) throw new Error("Telegram Workspace deletion permit was already consumed.");
                spent = true;
                const fence = admission.read().fence;
                if (
                  !isCurrent() ||
                  !fence ||
                  !isTelegramWorkspaceRetirementFence(fence) ||
                  (fence.destructiveKind ?? "pressure-retirement") !==
                    "pressure-retirement" ||
                  (permit.destructiveKind ?? "pressure-retirement") !==
                    "pressure-retirement" ||
                  fence.phase !== "deletion-issued" ||
                  !isDeepStrictEqual(fence.owner, admission.getOwner()) ||
                  fence.profileKey !== permit.profileKey ||
                  fence.leaderEpoch !== permit.leaderEpoch ||
                  fence.operationId !== permit.operationId ||
                  fence.retirementIntentId !== permit.retirementIntentId ||
                  fence.bindingKey !== permit.bindingKey ||
                  fence.slot !== permit.slot ||
                  fence.deletionIssuedAtMs !== permit.issuedAtMs ||
                  !sameTarget(fence.target, permit.target) ||
                  body.chat_id !== permit.target.chatId ||
                  body.message_thread_id !== permit.target.threadId
                ) {
                  throw new Error(
                    "Telegram Workspace deletion permit is stale.",
                  );
                }
                return { ...permit.target };
              });
            },
          });
        });
        if (
          result.kind !== "retired" &&
          result.kind !== "not-needed" &&
          result.kind !== "cancelled"
        ) {
          if (result.reason === "recent-activity") {
            throw new Error(`Telegram Workspace slots A-Z are full; retry after ${TELEGRAM_WORKSPACE_INACTIVITY_MS / 1000} seconds without activity on an eligible slot.`);
          }
          throw new Error(
            `Telegram Workspace slots A-Z are unavailable; rotation blocked (${result.reason}).`,
          );
        }
        if (result.kind === "retired") {
          try {
            input.recordEvent("Telegram Workspace slot rotated.", {
              slot: result.slot,
            });
          } catch {
            /* Diagnostics cannot turn completed retirement into another attempt. */
          }
        }
        if (!isCurrent())
          throw new Error("Telegram Workspace rotation lost leader authority.");
        return result;
      };
      const pending = await input.runExclusive(async () => {
        await input.store.load();
        if (!isCurrent())
          throw new Error(
            "Telegram Workspace allocation lost leader authority.",
          );
        return input.store.listWorkspaceRetirementIntents().length > 0;
      });
      const fence = readTelegramWorkspaceAllocationFence(admission, assertCurrent);
      if (
        pending ||
        (fence &&
          isTelegramWorkspaceRetirementFence(fence) &&
          (fence.destructiveKind ?? "pressure-retirement") ===
            "pressure-retirement")
      ) {
        const recovered = await rotate();
        if (recovered.kind !== "cancelled") return operation();
      }
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof TelegramWorkspaceSlotUnavailableError))
          throw error;
        if (input.releaseInactiveAssignment) {
          const retired = await input.releaseInactiveAssignment(isCurrent);
          if (!retired) throw new Error("All 26 Telegram Workspace slots are in use. No inactive slot is available.");
          if (retired === "free") {
            assertCurrent();
            return operation();
          }
          try {
            assertCurrent();
            return await operation();
          } finally {
            if (isCurrent() && input.settleReleasedJournalSources) {
              void input.settleReleasedJournalSources(isCurrent).catch(() => {
                try { input.recordEvent("Retired Workspace journal cleanup deferred.", { phase: "pressure-journal-cleanup" }); }
                catch { /* Cleanup cannot change reassignment. */ }
              });
            }
            const { chatId, threadId } = retired;
            if (threadId !== undefined && isCurrent() && input.shouldDeleteReleasedThread) {
              void Promise.resolve().then(async () => {
                if (!isCurrent() || !await input.shouldDeleteReleasedThread!()) return;
                // A released letter is never fenced again. Exclude competing operations
                // on the old target only until the single transport attempt is issued.
                const cleanup = await runWithTelegramWorkspaceAdmissionsAsync({
                  ledger: admission, operationId: createTelegramWorkspaceAdmissionOperationId(),
                  operationKind: "workspace.delete-released-thread", assertCurrent,
                  scopes: [{ kind: "target", target: { chatId, threadId } }],
                  operation: assertLease => input.runExclusive(async () => {
                    assertCurrent();
                    await input.store.load();
                    assertCurrent();
                    let spent = false;
                    const response = input.deleteThread(() => {
                      assertLease?.();
                      if (spent || !isCurrent() || !input.store.isRetiredWorkspaceTarget(retired) ||
                          input.store.listWorkspaceBindings().some(row => sameTarget(row.target, retired)) ||
                          input.store.list().some(row => sameTarget(row.target, retired)) ||
                          input.store.listPendingProvisions().some(row => row.target && sameTarget(row.target, retired)))
                        throw new Error("Released Workspace Thread cleanup lost its exact target.");
                      spent = true;
                      return { chatId, threadId };
                    });
                    // Observe rejection even if asynchronous lease release fails.
                    void response.catch(() => {});
                    return { response };
                  }),
                });
                await cleanup.response;
              }).catch(() => {
                try { input.recordEvent("Released Workspace Thread cleanup unconfirmed.", { phase: "pressure-cleanup" }); }
                catch { /* No retry after an ambiguous delete. */ }
              });
            }
          }
        }
        const assertLiveCapacity = input.assertLiveCapacityAllowsRotation;
        if (assertLiveCapacity) await input.runExclusive(async () => {
          assertCurrent();
          await input.store.load();
          assertCurrent();
          assertLiveCapacity();
        });
        if (input.recoverDamagedJournal && isCurrent()) {
          const reset = await recovery.run({
            operationId: createTelegramWorkspaceAdmissionOperationId(),
            operationKind: "workspace.recover-journal", assertCurrent, scopes: [{ kind: "profile" }],
          }, input.recoverDamagedJournal.bind(input, isCurrent));
          if (!isCurrent()) throw new Error("Telegram Workspace rotation lost leader authority.");
          if (reset) {
            try {
              input.recordEvent("Damaged recipient journal reset before Workspace rotation.", {
                phase: "journal-auto-recovery", recoveryKind: "reset",
              });
            } catch { /* Diagnostics do not authorize retirement. */ }
          }
        }
        if (input.selectAndRevokePrunedWriter) {
          if (!isCurrent())
            throw new Error("Telegram Workspace rotation lost leader authority.");
          // Revocation acquires its own admission and shared gate.
          const victim = await input.selectAndRevokePrunedWriter(isCurrent);
          if (!isCurrent())
            throw new Error("Telegram Workspace rotation lost leader authority.");
          if (victim) {
            const result = await rotate({ ...victim, target: { ...victim.target } });
            if (result.kind !== "retired")
              throw new Error(`Telegram Workspace pinned retirement did not complete (${result.kind}).`);
            return operation();
          }
        }
        if (input.pruneJournalEvidence || input.reclaimDeadOwnerQueuedWork) {
          const withSnapshot =
            input.getExternalProtection.withSnapshot ??
            (<T>(capture: () => T) => capture());
          const candidates = await input.runExclusive(async () => {
            await input.store.load();
            if (!isCurrent())
              throw new Error(
                "Telegram Workspace reclamation lost leader authority.",
              );
            return withSnapshot(() => {
              const snapshot = input.store.captureWorkspaceSlotOccupancy(
                input.getExternalProtection,
              );
              const nowMs = Date.now();
              const bindings = input.store.listWorkspaceBindings();
              const allocation = planDetachedWorkspaceSlotAllocation({
                ...snapshot,
                nowMs,
              }, bindings);
              if (
                allocation.kind === "free" ||
                (allocation.kind === "blocked" &&
                  allocation.reason === "invalid-state")
              )
                return [];
              const captureJournalSources =
                input.getExternalProtection.captureJournalSources;
              const getJournalWriterProtection =
                input.getExternalProtection.getJournalWriterProtection;
              const journalCaptures = new Map<
                string,
                TelegramWorkspaceJournalProtectionCapture | null
              >();
              const captureForPrefilter = (
                binding: TelegramWorkspaceThreadBinding,
              ): TelegramWorkspaceJournalProtectionCapture | undefined => {
                if (!captureJournalSources) return undefined;
                const cached = journalCaptures.get(binding.bindingKey);
                if (cached !== undefined) return cached ?? undefined;
                try {
                  const capture = captureJournalSources(binding);
                  journalCaptures.set(binding.bindingKey, capture);
                  return capture;
                } catch {
                  journalCaptures.set(binding.bindingKey, null);
                  return undefined;
                }
              };
              // A slotless binding holds no letter, so pruning it cannot release capacity.
              const ordered = bindings.flatMap((binding) => {
                const inactiveSinceMs = getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs);
                return binding.slot && inactiveSinceMs !== undefined &&
                  isTelegramWorkspaceDetachedPressureAgeMet(inactiveSinceMs, nowMs)
                  ? [{ binding, bindingKey: binding.bindingKey, inactiveSinceMs }]
                  : [];
              }).sort(compareTelegramWorkspaceEligibleVictims);
              const selected: Array<{
                binding: TelegramWorkspaceThreadBinding;
                prune: boolean;
                reclaim: boolean;
              }> = [];
              for (const { binding } of ordered) {
                const needsPrune = (() => {
                  if (
                    !input.pruneJournalEvidence ||
                    !captureJournalSources ||
                    !getJournalWriterProtection
                  )
                    return false;
                  const capture = captureForPrefilter(binding);
                  if (!capture) return false;
                  try {
                    const selection = selectTelegramWorkspaceJournalPrune({
                      binding,
                      capture,
                      getJournalWriterProtection,
                    });
                    return (
                      selection.kind === "selected" &&
                      selection.removedKeys.length +
                        selection.removedSources.length >
                        0
                    );
                  } catch {
                    return false;
                  }
                })();
                const needsReclaim = (() => {
                  if (!input.reclaimDeadOwnerQueuedWork) return false;
                  try {
                    const evidence = input.getExternalProtection(binding);
                    if (
                      evidence.liveOwner !== "clear" ||
                      evidence.acceptedWork !== "protected" ||
                      evidence.deliveryAuthority !== "clear"
                    )
                      return false;
                    if (!captureJournalSources) return true;
                    const capture = captureForPrefilter(binding);
                    return (
                      !!capture &&
                      hasTelegramWorkspaceDeadQueueReclaimCandidate(
                        binding,
                        capture,
                      )
                    );
                  } catch {
                    return false;
                  }
                })();
                if (needsPrune || needsReclaim)
                  selected.push({ binding, prune: needsPrune, reclaim: needsReclaim });
                // Recover older slots first, but never touch a younger one past a ready victim.
                if (allocation.kind === "reclaim" && binding.bindingKey === allocation.candidate.bindingKey) break;
              }
              return selected;
            });
          });
          for (const selected of candidates) {
            if (!isCurrent())
              throw new Error(
                "Telegram Workspace reclamation lost leader authority.",
              );
            let binding = selected.binding;
            let permitReclaim = selected.reclaim;
            let progressed = false;
            let stop = false;
            if (selected.prune && input.pruneJournalEvidence) {
              const pruned = await input.pruneJournalEvidence(
                binding,
                isCurrent,
              );
              if (!isCurrent())
                throw new Error(
                  "Telegram Workspace pruning lost leader authority.",
                );
              if (pruned.kind !== "committed") {
                permitReclaim = false;
                if (pruned.reason === "publication-refused") stop = true;
              } else {
                binding = pruned.binding;
                const removed =
                  pruned.removedKeys.length +
                  (pruned.removedSources?.length ?? 0);
                if (removed > 0) {
                  progressed = true;
                  try {
                    input.recordEvent(
                      "Telegram Workspace journal evidence pruned.",
                      { slot: binding.slot, removed },
                    );
                  } catch {
                    /* Diagnostics cannot revoke a published metadata subset. */
                  }
                }
              }
            }
            if (permitReclaim && input.reclaimDeadOwnerQueuedWork) {
              const reclaimed = await recovery.run({
                operationId: createTelegramWorkspaceAdmissionOperationId(),
                operationKind: "workspace.reclaim-dead-owner-queue", assertCurrent,
                scopes: [{ kind: "target", target: binding.target }],
              }, input.reclaimDeadOwnerQueuedWork.bind(input, binding, isCurrent));
              if (!isCurrent())
                throw new Error(
                  "Telegram Workspace reclamation lost leader authority.",
                );
              if (reclaimed.kind === "recovered") {
                progressed = true;
                try {
                  input.recordEvent(
                    "Telegram Workspace dead-owner queue reclaimed.",
                    {
                      slot: binding.slot,
                      receipts: reclaimed.receipts,
                      updateCount: reclaimed.updateIds.length,
                    },
                  );
                } catch {
                  /* Diagnostics cannot revoke journal-owned recovery. */
                }
              } else if (
                reclaimed.kind === "blocked" &&
                (reclaimed.reason === "authority-changed" ||
                  reclaimed.reason === "mutation-refused" ||
                  reclaimed.reason === "protection-retained")
              ) {
                stop = true;
              }
            }
            if (stop || progressed) break;
          }
        }
        await rotate();
        return operation();
      }
    });
  };
}
