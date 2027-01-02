/**
 * Telegram bus local transport boundary
 * Zones: multi-instance bus, IPC transport, Windows named pipes, Unix sockets
 * Owns endpoint derivation, transport-kind detection, retry/error classification, and small timing policy.
 */

import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute, join, resolve } from "node:path";

import { resolveTelegramRuntimeDir } from "./paths.ts";

export const TELEGRAM_BUS_MAX_DIRECT_UNIX_ENDPOINT_BYTES = 80;

function requireCanonicalUnixEndpoint(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new Error("Telegram IPC requires an exact absolute runtime path.");
  // Over-budget logical paths keep their identity; socket resolution applies the bounded private external fallback.
  return path;
}

export type TelegramBusTransportKind = "pipe" | "socket";

export type TelegramBusTransportEventRecorder = (
  phase: string,
  details: Record<string, unknown>,
) => void;

export type TelegramBusTransportEndpointDiagnostics = Record<
  string,
  unknown
> & {
  endpoint: string;
  transport: TelegramBusTransportKind;
};

export interface TelegramBusTransportRetryPolicy {
  attempts: number;
  delayMs: number;
}

export interface TelegramBusTransportRetryPolicyOverrides {
  attempts?: number;
  delayMs?: number;
}

export type TelegramBusTransportOperation = "registration" | "operation";

export const TELEGRAM_BUS_REGISTRATION_RETRY: TelegramBusTransportRetryPolicy =
  {
    attempts: 10,
    delayMs: 150,
  };

const TELEGRAM_BUS_OPERATION_RETRY: TelegramBusTransportRetryPolicy = {
  attempts: 3,
  delayMs: 100,
};

export function getTelegramBusPipePath(input: {
  agentDir: string;
  scope: string;
}): string {
  const digest = createHash("sha256")
    .update(resolve(input.agentDir))
    .digest("base64url")
    .slice(0, 16);
  const scope = input.scope.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 80);
  return `\\\\.\\pipe\\pi-telegram-${digest}-${scope}`;
}

export function isTelegramBusPipePath(endpoint: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(endpoint);
}

export function getTelegramBusTransportKind(
  endpoint: string,
): TelegramBusTransportKind {
  return isTelegramBusPipePath(endpoint) ? "pipe" : "socket";
}

export function getTelegramBusEndpointDiagnostics(
  endpoint: string,
): TelegramBusTransportEndpointDiagnostics {
  return {
    endpoint,
    transport: getTelegramBusTransportKind(endpoint),
  };
}

export function getTelegramBusTransportRetryPolicy(input: {
  endpoint: string;
  operation: TelegramBusTransportOperation;
  overrides?: TelegramBusTransportRetryPolicyOverrides;
}): TelegramBusTransportRetryPolicy | undefined {
  const base =
    input.operation === "registration"
      ? TELEGRAM_BUS_REGISTRATION_RETRY
      : isTelegramBusPipePath(input.endpoint)
        ? TELEGRAM_BUS_OPERATION_RETRY
        : undefined;
  if (!base && !input.overrides) return undefined;
  return {
    attempts: Math.max(1, input.overrides?.attempts ?? base?.attempts ?? 1),
    delayMs: Math.max(0, input.overrides?.delayMs ?? base?.delayMs ?? 0),
  };
}

/** Endpoints hash their identity so profile/instance names never reach the path. */
function getCanonicalTelegramBusEndpoint(
  input: { agentDir: string; platform: NodeJS.Platform | string },
  identity: readonly string[],
  pipePrefix: string,
  socketPrefix: string,
): string {
  const scope = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 16);
  return input.platform === "win32"
    ? getTelegramBusPipePath({
        agentDir: resolveTelegramRuntimeDir(input.agentDir),
        scope: `${pipePrefix}-${scope}`,
      })
    : requireCanonicalUnixEndpoint(
        join(
          resolveTelegramRuntimeDir(input.agentDir),
          `${socketPrefix}.${scope}.sock`,
        ),
      );
}

export function getTelegramBusLeaderEndpoint(input: {
  agentDir: string;
  platform: NodeJS.Platform | string;
  profileName?: string;
}): string {
  return getCanonicalTelegramBusEndpoint(input, [input.profileName ?? "default"], "bus", "bus");
}

export function getTelegramBusFollowerEndpoint(input: {
  agentDir: string;
  platform: NodeJS.Platform | string;
  instanceId: string;
  profileName?: string;
}): string {
  return getCanonicalTelegramBusEndpoint(input, [input.profileName ?? "default", input.instanceId], "follower", "f");
}

export interface TelegramBusTransportErrorInfo {
  message: string;
  code?: string;
  syscall?: string;
  kind: "connect" | "timeout" | "auth" | "protocol" | "unknown";
  retryable: boolean;
}

export function classifyTelegramBusTransportError(
  error: unknown,
): TelegramBusTransportErrorInfo {
  const message = error instanceof Error ? error.message : String(error);
  const maybeNodeError = error as NodeJS.ErrnoException;
  const code =
    typeof maybeNodeError?.code === "string" ? maybeNodeError.code : undefined;
  const syscall =
    typeof maybeNodeError?.syscall === "string"
      ? maybeNodeError.syscall
      : undefined;
  const timeout = code === "ETIMEDOUT" || /timed out/i.test(message);
  const retryable =
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    code === "ECONNRESET" ||
    code === "EBUSY" ||
    timeout;
  const kind = timeout
    ? "timeout"
    : code === "ENOENT" || code === "ECONNREFUSED"
      ? "connect"
      : "unknown";
  return { message, code, syscall, kind, retryable };
}

export function isRetryableTelegramBusTransportError(error: unknown): boolean {
  return classifyTelegramBusTransportError(error).retryable;
}

export function createTelegramBusTransportTimeoutError(
  message: string,
): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = "ETIMEDOUT";
  return error;
}

/** Local pre-issuance budget exhaustion; not an ACK refusal or a remote no-effect certificate. */
export class TelegramBusConnectionReadinessExpiredError extends Error {
  constructor() { super("Telegram bus connection readiness expired."); this.name = "TelegramBusConnectionReadinessExpiredError"; }
}

export function delayTelegramBusTransportRetry(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface TelegramBusTransportProbeResult extends TelegramBusTransportEndpointDiagnostics {
  reachable: boolean;
  error?: TelegramBusTransportErrorInfo;
}

export function probeTelegramBusEndpoint(input: {
  endpoint: string;
  timeoutMs?: number;
}): Promise<TelegramBusTransportProbeResult> {
  const timeoutMs = input.timeoutMs ?? 250;
  const diagnostics = getTelegramBusEndpointDiagnostics(input.endpoint);
  return new Promise((resolve) => {
    const socket = createConnection(input.endpoint);
    let settled = false;
    const settle = (result: TelegramBusTransportProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    const timeout = setTimeout(() => {
      settle({
        ...diagnostics,
        reachable: false,
        error: classifyTelegramBusTransportError(
          createTelegramBusTransportTimeoutError(
            "Timed out probing Telegram bus endpoint",
          ),
        ),
      });
    }, timeoutMs);
    socket.once("connect", () => settle({ ...diagnostics, reachable: true }));
    socket.once("error", (error) =>
      settle({
        ...diagnostics,
        reachable: false,
        error: classifyTelegramBusTransportError(error),
      }),
    );
  });
}
