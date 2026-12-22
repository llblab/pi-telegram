/**
 * Elected Transport Worker composition for the authenticated bus and journal-first poller.
 * Zones: telegram, storage
 */
import { createTelegramBusFollowerRegistry } from "./bus.ts";
import { type TelegramBusLeaderRuntimeDeps } from "./bus-leader.ts";
import { type TelegramGroupHistoryBatchFilterDeps } from "./group-history.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import { type TelegramLockEntry } from "./locks.ts";
import { type TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
interface TelegramTransportWorkerBoot {
    agentDir: string;
    path: string;
    profile: string;
    owner: TelegramLockEntry;
    endpoint: string;
    workspace: {
        botToken: string;
        botId?: number;
        botUsername?: string;
        operatorUserId: number;
        displayMode: TelegramThreadDisplayMode;
        profileName?: string;
    };
    /** Captured after the host's Config-owned cursor cutover check; Worker never mutates Config. */
    legacyPollingCursor: number | undefined;
}
type WorkerBus = Omit<TelegramBusLeaderRuntimeDeps<undefined>, "authSecret" | "callApi" | "artifactApi" | "authorizeFollowerApiCall" | "canServe" | "captureApiTransport" | "commitEndpointPublication" | "followerRegistry" | "getAllowedUserId" | "getCurrentLeaderEpoch" | "getTelegramProfile" | "getRequiredWorkspaceReaderCapabilities" | "isFollowerProcessAlive" | "provisionLeaderTarget" | "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission" | "recordFollowerMessageOwnership" | "socketPath" | "startPolling" | "stopPolling">;
/**
 * Assemble inside the isolate. The elected Pi is a client of this endpoint, not a local bus port.
 * `signal` belongs to the isolate; it is not a host messaging or replacement-authority channel.
 */
export declare function runTelegramTransportWorker(boot: TelegramTransportWorkerBoot, compose: (transport: {
    current: () => boolean;
    assertCurrent: () => void;
    registry: ReturnType<typeof createTelegramBusFollowerRegistry>;
    getWorkspaceAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
}) => {
    bus: WorkerBus;
    /** Unknown subscription interest must retain input; the isolate cannot inspect a Pi process's registry. */
    groupIngress?: Pick<TelegramGroupHistoryBatchFilterDeps, "getProfileAccess" | "wantsGroupMessages">;
}, signal?: AbortSignal): Promise<void>;
export {};
