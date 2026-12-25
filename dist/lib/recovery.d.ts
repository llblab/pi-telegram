/**
 * Telegram runtime storage housekeeping
 * Zones: filesystem diagnostics, unclean-shutdown recovery
 * Owns best-effort removal of obsolete recovery folders and orphaned session journal families
 */
import { type TelegramUpdateJournalBotIdentity, type createTelegramJournalSourceSerialization } from "./journal.ts";
import { type TelegramLockContext, type TelegramLockRuntime } from "./locks.ts";
import type { TelegramTopicTargetStore, TelegramWorkspaceJournalSource } from "./threads.ts";
/**
 * Remove recovery folders written by earlier releases (runtime root and session folders).
 * Current releases delete damaged files instead of quarantining them; nothing reads these copies.
 */
export declare function removeTelegramLegacyRecoveryStorage(runtimeDir: string): string[];
export declare function createTelegramRetiredJournalCleanup(deps: {
    store: Pick<TelegramTopicTargetStore, "load" | "listRetiredWorkspaceJournalSources" | "isRetiredWorkspaceJournalSource" | "acknowledgeRetiredWorkspaceJournalSources">;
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
}): {
    settle: (isCurrent: () => boolean) => Promise<void>;
    afterFollowerPrune(): void;
};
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
export declare function createTelegramSessionFolderSweeper(deps: TelegramSessionFolderSweeperDeps): {
    sweep: () => string[];
};
