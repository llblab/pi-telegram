/**
 * Telegram runtime storage housekeeping
 * Zones: filesystem diagnostics, unclean-shutdown recovery
 * Owns best-effort removal of obsolete recovery folders and orphaned session journal families
 */

import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { captureTelegramJournalSweepCheck, createTelegramUpdateJournalBotIdentity, discardRetiredTelegramSessionJournal,
  getTelegramSessionGuardSnapshotName, retireTelegramSessionJournalFamily,
  type TelegramUpdateJournalBotIdentity, type createTelegramJournalSourceSerialization } from "./journal.ts";
import { TelegramFileTransactionBusyError, type TelegramLockContext, type TelegramLockRuntime } from "./locks.ts";

import {
  decodeTelegramSessionDirectoryName,
  getTelegramProfilePathSuffix,
} from "./paths.ts";
import type { TelegramTopicTargetStore, TelegramWorkspaceJournalSource } from "./threads.ts";

/**
 * Remove recovery folders written by earlier releases (runtime root and session folders).
 * Current releases delete damaged files instead of quarantining them; nothing reads these copies.
 */
export function removeTelegramLegacyRecoveryStorage(
  runtimeDir: string,
): string[] {
  const removed: string[] = [];
  const remove = (path: string): void => {
    try {
      if (!lstatSync(path).isDirectory()) return;
      rmSync(path, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
      removed.push(path);
    } catch {
      // Best-effort housekeeping; a later startup retries.
    }
  };
  remove(join(runtimeDir, "recovery"));
  let sessions: string[] = [];
  try {
    sessions = readdirSync(join(runtimeDir, "sessions"));
  } catch {
    /* no sessions yet */
  }
  for (const session of sessions)
    remove(join(runtimeDir, "sessions", session, "recovery"));
  return removed;
}

export function createTelegramRetiredJournalCleanup(deps: {
  store: Pick<TelegramTopicTargetStore, "load" | "listRetiredWorkspaceJournalSources" |
    "isRetiredWorkspaceJournalSource" | "acknowledgeRetiredWorkspaceJournalSources">;
  runExclusive: <T>(run: () => Promise<T>) => Promise<T>;
  serialize: ReturnType<typeof createTelegramJournalSourceSerialization>;
  getDirectory: () => string;
  resolveJournalPath: (source: TelegramWorkspaceJournalSource, profile: string | undefined) => string;
  getProfileName: () => string | undefined;
  getProfileKey: () => string | undefined;
  getBotToken: () => string | undefined;
  getBotId: () => number | undefined;
  getLeaderEpoch: () => string | number | undefined;
  getGeneration: () => number;
  onError: () => void;
}) {
  let cursor = 0, lastSweep = 0;
  const settle = (isCurrent: () => boolean) => deps.runExclusive(async () => {
    if (!isCurrent()) return;
    const profileKey = deps.getProfileKey(), token = deps.getBotToken(), botId = deps.getBotId();
    if (!profileKey || !token) return;
    const current = () => isCurrent() && deps.getBotToken() === token && deps.getBotId() === botId && deps.getProfileKey() === profileKey;
    const sources = deps.store.listRetiredWorkspaceJournalSources(profileKey);
    if (!sources.length) return;
    const start = cursor % sources.length;
    const batch = Array.from({ length: Math.min(16, sources.length) }, (_, index) => sources[(start + index) % sources.length]!);
    cursor = start + batch.length;
    await deps.store.load();
    if (!current()) return;
    const directory = deps.getDirectory(), profile = deps.getProfileName();
    const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: token, botId });
    const cleared = batch.filter(source => current() && discardRetiredTelegramSessionJournal({
      directory, path: deps.resolveJournalPath(source, profile), botIdentity, serialize: deps.serialize,
      stillRetired: () => current() && deps.store.isRetiredWorkspaceJournalSource(source, profileKey),
    }));
    if (cleared.length) await deps.store.acknowledgeRetiredWorkspaceJournalSources(cleared, profileKey, current);
  });
  return {
    settle,
    afterFollowerPrune() {
      const epoch = deps.getLeaderEpoch(), generation = deps.getGeneration(), now = Date.now();
      if (epoch === undefined || now - lastSweep < 60_000) return;
      lastSweep = now;
      void settle(() => deps.getLeaderEpoch() === epoch && deps.getGeneration() === generation).catch(() => {
        try { deps.onError(); } catch { /* Diagnostics cannot change a released assignment. */ }
      });
    },
  };
}

const TELEGRAM_SESSION_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

type SweepCheck = NonNullable<ReturnType<typeof captureTelegramJournalSweepCheck>>;

export interface TelegramSessionFolderSweeperDeps {
  withOwnedTransport: TelegramLockRuntime<TelegramLockContext>["withOwnedTransport"];
  serialize: ReturnType<typeof createTelegramJournalSourceSerialization>;
  getSessionsDir: () => string;
  getBotIdentity: () => TelegramUpdateJournalBotIdentity | undefined;
  getProfileName: () => string | undefined;
  /** Sessions holding a Workspace slot binding, live registrations and this process's own session. */
  getKeptSessionIds: (protectPending: (path: string) => void, recentSinceMs: number) => Iterable<string | undefined>;
  /** Private opt-in whole-sweep hold; unknown history cannot be classified by a missing marker. */
  preserveJournalFamilies?: true;
  getNowMs?: () => number;
  intervalMs?: number;
}

/**
 * Leader housekeeping (operator policy): a session without a Workspace slot loses its
 * current-profile journal family; the folder disappears once no profile uses it.
 */
export function createTelegramSessionFolderSweeper(
  deps: TelegramSessionFolderSweeperDeps,
): { sweep: () => string[] } {
  const preserveJournalFamilies = deps.preserveJournalFamilies;
  if (preserveJournalFamilies !== undefined && preserveJournalFamilies !== true)
    throw new Error("Telegram session journal preservation must be true or omitted.");
  const getNowMs = deps.getNowMs ?? Date.now;
  const intervalMs = deps.intervalMs ?? TELEGRAM_SESSION_SWEEP_INTERVAL_MS;
  let lastSweepAtMs: number | undefined;
  return {
    sweep() {
      if (preserveJournalFamilies) return [];
      const now = getNowMs();
      if (lastSweepAtMs !== undefined && now - lastSweepAtMs < intervalMs)
        return [];
      lastSweepAtMs = now;
      const sessionsDir = deps.getSessionsDir(), profile = deps.getProfileName();
      if (resolve(sessionsDir) !== sessionsDir || basename(sessionsDir) !== "sessions" ||
          (profile !== undefined && !/^[a-z0-9]{1,32}$/u.test(profile))) return [];
      const { serialize } = deps;
      const assertRoot = serialize.assertRoot;
      if (!assertRoot) throw new Error("Session sweep requires rooted journal serialization.");
      assertRoot(dirname(sessionsDir));
      if (!lstatSync(sessionsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
      try {
        const identity = deps.getBotIdentity();
        if (!identity) return [];
        const sample = () => {
          const pending = new Set<string>();
          const kept = new Set(deps.getKeptSessionIds(path => pending.add(path), now - intervalMs));
          const live = deps.getBotIdentity();
          if (deps.getSessionsDir() !== sessionsDir || deps.getProfileName() !== profile ||
              live?.tokenSha256 !== identity.tokenSha256 || live.botId !== identity.botId) return undefined;
          assertRoot(dirname(sessionsDir));
          return { kept, pending };
        };
        // Preselection only saves reads. Never parse a journal while holding State.
        const initial = deps.withOwnedTransport(() => serialize(sample, "try"), "try");
        if (!initial) return [];
        const checks = new Map<string, SweepCheck>();
        const family = sessionFamilyPattern(profile);
        for (const name of readdirSync(sessionsDir)) {
          const id = decodeTelegramSessionDirectoryName(name);
          if (id === undefined || initial.kept.has(id)) continue;
          const folder = join(sessionsDir, name);
          try {
            if (!lstatSync(folder).isDirectory()) continue;
            for (const entry of readdirSync(folder)) {
              if (!family.test(entry)) continue;
              const path = join(folder, entry);
              try {
                const check = captureTelegramJournalSweepCheck(dirname(sessionsDir), path, profile ?? "default", identity);
                if (check) checks.set(path, check);
              } catch { /* Unknown custody protects only this family. */ }
            }
          } catch { /* A changed or inaccessible folder earns no removal proof. */ }
        }
        return deps.withOwnedTransport(() => serialize(() => {
          const kept = sample();
          return kept ? sweepUnboundSessions(sessionsDir, kept, checks, family) : [];
        }, "try"), "try") ?? [];
      } catch (error) {
        if (error instanceof TelegramFileTransactionBusyError) return [];
        throw error;
      }
    },
  };
}

function sessionFamilyPattern(profile: string | undefined) {
  const suffix = getTelegramProfilePathSuffix(profile).replace(".", "\\.");
  return new RegExp(`^journal\\.[a-f0-9]{16}${suffix}\\.json$`, "u");
}

function sweepUnboundSessions(
  sessionsDir: string,
  { kept, pending }: { kept: ReadonlySet<string | undefined>; pending: ReadonlySet<string> },
  checks: ReadonlyMap<string, SweepCheck>,
  family: RegExp,
): string[] {
  const removed: string[] = [];
  if (!lstatSync(sessionsDir, { throwIfNoEntry: false })?.isDirectory()) return removed;
  for (const name of readdirSync(sessionsDir)) {
    const sessionId = decodeTelegramSessionDirectoryName(name);
    if (sessionId === undefined || kept.has(sessionId)) continue;
    const folder = join(sessionsDir, name);
    try {
      if (!lstatSync(folder).isDirectory()) continue;
      const entries = new Set(readdirSync(folder));
      const families = new Set<string>();
      for (const entry of entries) {
        const guard = getTelegramSessionGuardSnapshotName(entry);
        if (checks.has(join(folder, entry))) families.add(entry);
        else if (guard && family.test(guard)) families.add(guard);
      }
      for (const base of families) {
        const path = join(folder, base), check = checks.get(path);
        try {
          retireTelegramSessionJournalFamily(path, () => {
            const members = [path, path + ".segments", path + ".retained"];
            const protectedPending = pending.has(path);
            if (check ? !check(kept, protectedPending) :
              protectedPending || members.some(member => entries.has(basename(member)))) return false;
            for (const member of members) {
              const current = lstatSync(member, { throwIfNoEntry: false });
              if (entries.has(basename(member)) !== !!current) return false;
              if (current && (member === path ? !current.isFile() || current.nlink !== 1 : !current.isDirectory())) return false;
            }
            for (const member of members) {
              if (!entries.has(basename(member))) continue;
              rmSync(member, { recursive: true, force: true });
              removed.push(member);
            }
            return true;
          });
        } catch { /* A busy or changed family does not protect its siblings. */ }
      }
      // Empty-folder removal still holds source exclusion; unrelated evidence keeps the folder alive.
      if (readdirSync(folder).length === 0) {
        rmdirSync(folder);
        removed.push(folder);
      }
    } catch {
      // Best effort: never wait on a busy family or retry filesystem failures under the state guard.
    }
  }
  return removed;
}
