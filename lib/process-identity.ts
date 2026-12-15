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

function compareTelegramProcessBirthProof(
  pid: number,
  processBirthId: string,
  proof: TelegramProcessBirthProof,
): TelegramProcessLiveness {
  if (proof.status === "unverifiable") return "unverifiable";
  const prefix = `${pid}:start:`;
  if (!processBirthId.startsWith(prefix) || processBirthId.length === prefix.length)
    return "unverifiable";
  return proof.identity === processBirthId ? "alive" : "dead";
}

const DARWIN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DARWIN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DARWIN_LEGACY_LSTART =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) ([1-9]\d{3})$/u;

function parseDarwinProcessStart(value: string): string | undefined {
  const startedAt = value.trim();
  const match = DARWIN_LEGACY_LSTART.exec(startedAt);
  if (!match) return undefined;
  const weekday = DARWIN_WEEKDAYS.indexOf(match[1] as (typeof DARWIN_WEEKDAYS)[number]);
  const month = DARWIN_MONTHS.indexOf(match[2] as (typeof DARWIN_MONTHS)[number]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const year = Number(match[7]);
  const date = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCDay() !== weekday
  )
    return undefined;
  return startedAt;
}

function readDarwinProcessStart(pid: number): string {
  return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function fingerprintDarwinProcessStart(startedAt: string): string {
  return createHash("sha256").update(startedAt).digest("hex").slice(0, 16);
}

const DARWIN_BATCH_MAX_PIDS = 4096;
const DARWIN_BATCH_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DARWIN_BATCH_TIMEOUT_MS = 2_000;

/** One bounded ps invocation; missing, duplicate, malformed or failed evidence stays unverifiable. */
function readDarwinProcessStartsBatch(
  pids: readonly number[],
): Map<number, string> | undefined {
  if (pids.length === 0 || pids.length > DARWIN_BATCH_MAX_PIDS) return undefined;
  const requested = new Set<number>();
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || requested.has(pid))
      return undefined;
    requested.add(pid);
  }
  let output: string;
  try {
    output = execFileSync(
      "/bin/ps",
      ["-o", "pid=", "-o", "lstart=", "-p", pids.join(",")],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: DARWIN_BATCH_TIMEOUT_MS,
        maxBuffer: DARWIN_BATCH_MAX_OUTPUT_BYTES,
      },
    );
  } catch {
    return undefined;
  }
  // A successful ps prints complete newline-terminated records; no final newline can mean truncation.
  if (output.length > 0 && !output.endsWith("\n")) return undefined;
  const lines = output.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const starts = new Map<number, string>();
  for (const line of lines) {
    const match = /^\s*([1-9]\d*)\s+(.+)$/u.exec(line);
    if (!match) return undefined;
    const pid = Number(match[1]);
    const startedAt = parseDarwinProcessStart(match[2]);
    if (
      !Number.isSafeInteger(pid) ||
      !requested.has(pid) ||
      starts.has(pid) ||
      startedAt === undefined
    )
      return undefined;
    starts.set(pid, startedAt);
  }
  return starts;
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

/**
 * A successful self-proof is immutable; do not repeat shell probes inside admission transactions.
 * Darwin caches the trimmed raw lstart so legacy single-PID identity creation and strict liveness
 * parsing share one native probe; Windows caches its proven ticks identity.
 */
const ownDarwinStarts = new Map<"darwin", string>();
const ownWinBirthProofs = new Map<"win32", TelegramProcessBirthProof>();

/** Cached trimmed lstart for our own Darwin process; injected, peer, failed and empty reads stay uncached. */
function readOwnDarwinProcessStart(
  pid: number,
  options: TelegramProcessBirthIdentityOptions,
): string | undefined {
  const cacheable = pid === process.pid && !options.readDarwinProcessStart;
  const cached = cacheable ? ownDarwinStarts.get("darwin") : undefined;
  if (cached !== undefined) return cached;
  const startedAt = (options.readDarwinProcessStart ?? readDarwinProcessStart)(pid).trim();
  if (!startedAt) return undefined;
  if (cacheable) ownDarwinStarts.set("darwin", startedAt);
  return startedAt;
}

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
    try {
      // Strict English date validation applies to liveness/uncertain metadata; raw single-PID
      // identity creation stays legacy below so localized stored identities do not degrade.
      const startedAt = parseDarwinProcessStart(
        readOwnDarwinProcessStart(pid, options) ?? "",
      );
      if (startedAt) {
        return {
          status: "proven",
          identity: `${pid}:start:${fingerprintDarwinProcessStart(startedAt)}`,
        };
      }
    } catch {
      /* inaccessible process metadata */
    }
  } else if (platform === "win32") {
    const injected = options.readWindowsProcessStart;
    const cacheable = pid === process.pid && !injected;
    const cached = cacheable && ownWinBirthProofs.get(platform);
    if (cached) return cached;
    let proof: TelegramProcessBirthProof = { status: "unverifiable" };
    try {
      const ticks = (injected ?? readWindowsProcessStart)(pid);
      if (/^\d+$/u.test(ticks))
        proof = { status: "proven", identity: `${pid}:start:${ticks}` };
    } catch {
      /* inaccessible process metadata, including another user's process */
    }
    if (cacheable && proof.status === "proven") ownWinBirthProofs.set(platform, proof);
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
  if (
    (options.platform ?? getPlatform()) === "darwin" &&
    Number.isSafeInteger(pid) &&
    pid > 0
  ) {
    try {
      // Compatibility with pre-0.65 single-PID identity creation: hash whatever trimmed non-empty
      // lstart ps prints without a locale override. Strict English parsing remains on liveness and
      // batched probes; localized owners keep their original start identity instead of degrading
      // to a generation fallback.
      const startedAt = readOwnDarwinProcessStart(pid, options);
      if (startedAt) {
        return `${pid}:start:${fingerprintDarwinProcessStart(startedAt)}`;
      }
    } catch {
      /* inaccessible process metadata */
    }
    return `${pid}:generation:${fallbackGeneration}`;
  }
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
  return compareTelegramProcessBirthProof(
    owner.processId,
    owner.processBirthId,
    proof,
  );
}

/**
 * Batched liveness for one admission pruning pass. Production Darwin batches live foreign PIDs into one
 * bounded ps; local self-proof caching, injected ports and other platforms keep their existing paths.
 */
export function getTelegramProcessLivenessBatch(
  owners: readonly { processId: number; processBirthId: string }[],
  options: TelegramProcessLivenessOptions = {},
): TelegramProcessLiveness[] {
  if (owners.length === 0) return [];
  const platform = options.platform ?? getPlatform();
  if (platform !== "darwin" || options.readDarwinProcessStart) {
    return owners.map((owner) => getTelegramProcessLiveness(owner, options));
  }
  const processAlive = options.isProcessAlive ?? isProcessAlive;
  const results = new Array<TelegramProcessLiveness>(owners.length);
  const foreignOwnersByPid = new Map<number, number[]>();
  let selfProof: TelegramProcessBirthProof | undefined;
  for (let index = 0; index < owners.length; index++) {
    const owner = owners[index]!;
    if (!processAlive(owner.processId)) {
      results[index] = "dead";
      continue;
    }
    if (owner.processId === process.pid) {
      selfProof ??= getTelegramProcessBirthProof(owner.processId, options);
      results[index] = compareTelegramProcessBirthProof(
        owner.processId,
        owner.processBirthId,
        selfProof,
      );
      continue;
    }
    const indices = foreignOwnersByPid.get(owner.processId);
    if (indices) indices.push(index);
    else foreignOwnersByPid.set(owner.processId, [index]);
  }
  if (foreignOwnersByPid.size === 0) return results;
  const pids = [...foreignOwnersByPid.keys()].sort((left, right) => left - right);
  const starts = readDarwinProcessStartsBatch(pids);
  for (const [pid, indices] of foreignOwnersByPid) {
    const startedAt = starts?.get(pid);
    if (startedAt === undefined) {
      for (const index of indices) results[index] = "unverifiable";
      continue;
    }
    const proof = {
      status: "proven",
      identity: `${pid}:start:${fingerprintDarwinProcessStart(startedAt)}`,
    } as const;
    for (const index of indices) {
      const owner = owners[index]!;
      results[index] = compareTelegramProcessBirthProof(
        pid,
        owner.processBirthId,
        proof,
      );
    }
  }
  return results;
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
