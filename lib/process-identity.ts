/**
 * Process identity and liveness proofs
 * Zones: shared utils, multi-instance bus, durable admission
 * Owns PID liveness probes and stable Linux/macOS/Windows process-birth identity. Only an absent PID or a
 * mismatched birth proof establishes death; inaccessible metadata stays unverifiable.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { platform as getPlatform } from "node:os";

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only an absent PID proves death; permission and unexpected failures do not.
    return (error as { code?: string }).code !== "ESRCH";
  }
}

interface TelegramProcessBirthIdentityOptions {
  platform?: NodeJS.Platform;
  readProcStat?: (pid: number) => string;
  readDarwinProcessStart?: (pid: number) => string;
  readWindowsProcessStart?: (pid: number) => string;
}

type TelegramProcessBirthProof =
  { status: "proven"; identity: string } | { status: "unverifiable" };

export type TelegramProcessLiveness = "alive" | "dead" | "unverifiable";

interface TelegramProcessLivenessOptions extends TelegramProcessBirthIdentityOptions {
  isProcessAlive?: (pid: number) => boolean;
}

function readDarwinProcessStart(pid: number): string {
  return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/** Creation time in UTC 100 ns ticks; PowerShell ships with every supported Windows and needs no native addon. */
function readWindowsProcessStart(pid: number): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  return execFileSync(
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      windowsHide: true,
    },
  ).trim();
}

/** A successful self-proof is immutable; do not repeat shell probes inside admission transactions. */
const ownBirthProofs = new Map<"darwin" | "win32", TelegramProcessBirthProof>();

function getTelegramProcessBirthProof(
  pid: number,
  options: TelegramProcessBirthIdentityOptions = {},
): TelegramProcessBirthProof {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { status: "unverifiable" };
  const platform = options.platform ?? getPlatform();
  if (platform === "linux") {
    try {
      const stat = (
        options.readProcStat ??
        ((targetPid) => readFileSync(`/proc/${targetPid}/stat`, "utf8"))
      )(pid);
      const closeParen = stat.lastIndexOf(")");
      const fields = stat
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/u);
      const startTicks = fields[19];
      if (startTicks) {
        return { status: "proven", identity: `${pid}:start:${startTicks}` };
      }
    } catch {
      /* inaccessible process metadata */
    }
  } else if (platform === "darwin") {
    const cacheable = pid === process.pid && !options.readDarwinProcessStart;
    const cached = cacheable && ownBirthProofs.get(platform);
    if (cached) return cached;
    try {
      const startedAt = (
        options.readDarwinProcessStart ?? readDarwinProcessStart
      )(pid);
      if (startedAt) {
        const fingerprint = createHash("sha256")
          .update(startedAt)
          .digest("hex")
          .slice(0, 16);
        const proof = { status: "proven", identity: `${pid}:start:${fingerprint}` } as const;
        if (cacheable) ownBirthProofs.set(platform, proof);
        return proof;
      }
    } catch {
      /* inaccessible process metadata */
    }
  } else if (platform === "win32") {
    const injected = options.readWindowsProcessStart;
    const cacheable = pid === process.pid && !injected;
    const cached = cacheable && ownBirthProofs.get(platform);
    if (cached) return cached;
    let proof: TelegramProcessBirthProof = { status: "unverifiable" };
    try {
      const ticks = (injected ?? readWindowsProcessStart)(pid);
      if (/^\d+$/u.test(ticks))
        proof = { status: "proven", identity: `${pid}:start:${ticks}` };
    } catch {
      /* inaccessible process metadata, including another user's process */
    }
    if (cacheable && proof.status === "proven") ownBirthProofs.set(platform, proof);
    return proof;
  }
  return { status: "unverifiable" };
}

const transportHostProofs = new Map<string, string>();
let ownTransportWitness: string | undefined;

function readTransportHost(platform: NodeJS.Platform): string | undefined {
  const cached = transportHostProofs.get(platform);
  if (cached) return cached;
  const options: ExecFileSyncOptionsWithStringEncoding = { encoding: "utf8", timeout: 2_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
  const machine = platform === "linux" ? readFileSync("/etc/machine-id", "utf8").trim()
    : platform === "darwin" ? /"IOPlatformUUID"\s*=\s*"([0-9a-f-]{36})"/iu.exec(
      execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], options))?.[1]
    : platform === "win32" ? /\bMachineGuid\s+REG_SZ\s+([0-9a-f-]{36})/iu.exec(execFileSync(
      `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\reg.exe`,
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"], options))?.[1]
    : undefined;
  if (!machine || !/^[0-9a-f-]{32,36}$/iu.test(machine)) return undefined;
  const host = createHash("sha256").update(`pi-telegram:transport:${platform}:${machine.toLowerCase()}`).digest("hex").slice(0, 32);
  transportHostProofs.set(platform, host);
  return host;
}

/** Host-scoped process birth; Linux also scopes start ticks to the original boot and PID namespace. */
export function readTelegramTransportProcessWitness(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid && ownTransportWitness) return ownTransportWitness;
  const platform = getPlatform();
  const witness = readTransportProcessWitness(pid, platform);
  if (pid === process.pid && witness) ownTransportWitness = witness;
  return witness;
}

function readTransportProcessWitness(pid: number, platform: NodeJS.Platform): string | undefined {
  try {
    const host = readTransportHost(platform);
    if (!host) return undefined;
    if (platform === "darwin") {
      const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      }).trim();
      if (start) return `${host}:darwin:${createHash("sha256").update(start).digest("hex").slice(0, 32)}`;
    }
    if (platform === "win32") {
      const proof = getTelegramProcessBirthProof(pid);
      if (proof.status === "proven") return `${host}:win32:${proof.identity.split(":")[2]}`;
    }
    if (platform !== "linux") return undefined;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const proof = getTelegramProcessBirthProof(pid);
    const targetNamespace = readlinkSync(`/proc/${pid}/ns/pid`);
    if (targetNamespace !== readlinkSync("/proc/self/ns/pid")) return undefined;
    const namespace = /^pid:\[(\d+)\]$/u.exec(targetNamespace)?.[1];
    const confirmed = getTelegramProcessBirthProof(pid);
    const ticks = proof.status === "proven" && confirmed.status === "proven" && proof.identity === confirmed.identity
      ? /^\d+:start:(\d+)$/u.exec(proof.identity)?.[1] : undefined;
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(boot) && namespace && ticks) {
      const bootId = Buffer.from(boot.replace(/-/gu, ""), "hex").toString("base64url");
      return `${host}:${bootId}:${namespace}:${ticks}`;
    }
  } catch { /* Missing process metadata is not authority to replace a live PID. */ }
  return undefined;
}

export function getTelegramProcessBirthIdentity(
  pid: number,
  fallbackGeneration: number | string,
  options: TelegramProcessBirthIdentityOptions = {},
): string {
  const proof = getTelegramProcessBirthProof(pid, options);
  return proof.status === "proven"
    ? proof.identity
    : `${pid}:generation:${fallbackGeneration}`;
}

export function getTelegramProcessLiveness(
  owner: { processId: number; processBirthId: string },
  options: TelegramProcessLivenessOptions = {},
): TelegramProcessLiveness {
  const processAlive = options.isProcessAlive ?? isProcessAlive;
  if (!processAlive(owner.processId)) return "dead";
  const proof = getTelegramProcessBirthProof(owner.processId, options);
  if (proof.status === "unverifiable") return "unverifiable";
  return proof.identity === owner.processBirthId ? "alive" : "dead";
}

export function getTelegramProcessBirthIdentityLiveness(
  processBirthId: string,
  options: TelegramProcessLivenessOptions = {},
): TelegramProcessLiveness {
  const match = /^(\d+):(start|generation):(.+)$/u.exec(processBirthId);
  if (!match) return "unverifiable";
  const processId = Number(match[1]);
  if (!Number.isSafeInteger(processId) || processId <= 0) return "unverifiable";
  const processAlive = options.isProcessAlive ?? isProcessAlive;
  if (!processAlive(processId)) return "dead";
  if (match[2] === "generation") return "unverifiable";
  const proof = getTelegramProcessBirthProof(processId, options);
  if (proof.status === "unverifiable") return "unverifiable";
  return proof.identity === processBirthId ? "alive" : "dead";
}
