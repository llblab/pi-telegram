/**
 * Process identity and liveness regressions
 * Zones: shared utils, multi-instance bus, durable admission
 * Covers PID absence, stable Linux/macOS birth proofs and fail-closed unverifiable outcomes.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { runNodeEval } from "./fixtures/node-eval.ts";

import {
  getTelegramProcessBirthIdentity,
  getTelegramProcessBirthIdentityLiveness,
  getTelegramProcessLiveness,
  getTelegramProcessLivenessBatch,
  isProcessAlive,
} from "../lib/process-identity.ts";

test("Process absence requires ESRCH rather than an unknown liveness error", (t) => {
  let code: string | undefined;
  t.mock.method(process, "kill", () => {
    if (code) throw Object.assign(new Error("liveness unavailable"), { code });
    return true;
  });
  for (code of [undefined, "ESRCH", "EPERM", "EACCES", "EINVAL", "unknown"]) {
    assert.equal(isProcessAlive(42), code !== "ESRCH", String(code));
  }
});

test("Darwin process birth identity survives extension generations", () => {
  const options = {
    platform: "darwin" as const,
    readDarwinProcessStart: () => "Wed Jul 29 16:19:07 2026",
  };
  const first = getTelegramProcessBirthIdentity(75433, 1000, options);
  const reloaded = getTelegramProcessBirthIdentity(75433, 2000, options);

  assert.equal(reloaded, first);
  assert.match(first, /^75433:start:[a-f0-9]{16}$/u);
  // Single-PID identity creation keeps 0.64's locale-agnostic trimmed raw lstart hash so localized
  // owners stay on their original start identity rather than degrading to generations. Strict date
  // validation stays on liveness and batched probes so uncertain dates remain unverifiable, never dead.
  for (const unsupported of [
    "Mi Jul 29 16:19:07 2026",
    "  Mi Jul 29 16:19:07 2026  ",
    "Wed Jul 29 16:19:07",
    "Wed Feb 31 16:19:07 2026",
  ]) {
    const injected = {
      platform: "darwin" as const,
      isProcessAlive: () => true,
      readDarwinProcessStart: () => unsupported,
    };
    const startedAt = unsupported.trim();
    const legacyBirth = `75433:start:${createHash("sha256").update(startedAt).digest("hex").slice(0, 16)}`;
    assert.equal(getTelegramProcessBirthIdentity(75433, 1000, injected), legacyBirth);
    assert.equal(
      getTelegramProcessBirthIdentity(75433, 2000, injected),
      legacyBirth,
      "localized raw birth remains stable rather than degrading",
    );
    assert.equal(
      getTelegramProcessLiveness({ processId: 75433, processBirthId: legacyBirth }, injected),
      "unverifiable",
    );
    assert.equal(
      getTelegramProcessLiveness({ processId: 75433, processBirthId: first }, injected),
      "unverifiable",
    );
  }
});

for (const artifact of ["source", "compiled"] as const) {
  test(`Darwin native self-proof is reused without caching peer, failed or injected evidence (${artifact})`, async () => {
    const module = new URL(artifact === "source" ? "../lib/process-identity.ts" : "../dist/lib/process-identity.js", import.meta.url);
    const result = await runNodeEval(`
      import assert from "node:assert/strict";
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const child = createRequire(import.meta.url)("node:child_process"), self = process.pid, peer = self + 1;
      const calls = [];
      let selfReady = false, peerChanged = false;
      const original = "Wed Jul 29 16:19:07 2026", changed = "Thu Jul 30 16:19:07 2026";
      child.execFileSync = (command, args, options) => {
        assert.equal(command, "/bin/ps");
        assert.equal("env" in options, false);
        const pid = Number(args.at(-1));
        assert.deepEqual(args, ["-o", "lstart=", "-p", String(pid)]);
        calls.push(pid);
        if (pid === self && !selfReady) throw new Error("unavailable self proof");
        return pid === peer && peerChanged ? changed : original;
      };
      syncBuiltinESMExports();
      const Process = await import(${JSON.stringify(module.href)});
      let alive = true;
      const options = { platform: "darwin", isProcessAlive: () => alive };
      assert.equal(Process.getTelegramProcessBirthIdentity(self, "fallback", options), self + ":generation:fallback");
      selfReady = true;
      const birth = Process.getTelegramProcessBirthIdentity(self, "original", options);
      assert.match(birth, /:start:[a-f0-9]{16}$/u);
      for (let i = 0; i < 16; i++) {
        assert.equal(Process.getTelegramProcessBirthIdentity(self, i, options), birth);
        assert.equal(Process.getTelegramProcessLiveness({ processId: self, processBirthId: birth }, options), "alive");
        assert.equal(Process.getTelegramProcessBirthIdentityLiveness(birth, options), "alive");
      }
      const artificial = { ...options, readDarwinProcessStart: () => "Fri Jul 31 11:11:11 2026" };
      assert.notEqual(Process.getTelegramProcessBirthIdentity(self, "artificial", artificial), birth);
      assert.equal(Process.getTelegramProcessBirthIdentity(self, "after injection", options), birth);
      const peerBirth = Process.getTelegramProcessBirthIdentity(peer, "peer", options);
      peerChanged = true;
      assert.equal(Process.getTelegramProcessLiveness({ processId: peer, processBirthId: peerBirth }, options), "dead");
      alive = false;
      assert.equal(Process.getTelegramProcessBirthIdentityLiveness(birth, options), "dead");
      assert.deepEqual(calls, [self, self, peer, peer]);
    `);
    assert.equal(result.signal, null);
    assert.equal(result.code, 0, result.stdout + result.stderr);
  });
}

test("Process liveness batch preserves injected Darwin and non-Darwin single-owner ports", () => {
  const calls: number[] = [];
  const injected = {
    platform: "darwin" as const,
    isProcessAlive: () => true,
    readDarwinProcessStart: (pid: number) => {
      calls.push(pid);
      return pid === 600 ? "Wed Jul 29 16:19:07 2026" : "Thu Jul 30 16:19:07 2026";
    },
  };
  const firstBirth = getTelegramProcessBirthIdentity(600, 1, injected);
  calls.length = 0;
  assert.deepEqual(
    getTelegramProcessLivenessBatch(
      [
        { processId: 600, processBirthId: firstBirth },
        { processId: 600, processBirthId: "600:start:different" },
      ],
      injected,
    ),
    ["alive", "dead"],
  );
  assert.deepEqual(calls, [600, 600]);
  const stat = `(worker) S ${Array(18).fill("0").join(" ")} 12345`;
  assert.deepEqual(
    getTelegramProcessLivenessBatch(
      [
        { processId: 42, processBirthId: "42:start:12345" },
        { processId: 42, processBirthId: "42:generation:old" },
      ],
      { platform: "linux", isProcessAlive: () => true, readProcStat: () => stat },
    ),
    ["alive", "unverifiable"],
  );
});

test("Darwin production liveness batch uses one bounded ps per pass with fail-closed parsing", async () => {
  const module = new URL("../lib/process-identity.ts", import.meta.url);
  const result = await runNodeEval(`
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const child = createRequire(import.meta.url)("node:child_process");
    const calls = [];
    const starts = new Map([[501, "Wed Jul 29 16:19:07 2026"], [502, "Thu Jul  9 08:01:02 2026"], [503, "Fri Jan  1 00:00:00 2021"]]);
    let mode = "ok";
    const selfStart = "Mon Jan  1 00:00:00 2024";
    child.execFileSync = (command, args, options) => {
      assert.equal(command, "/bin/ps");
      assert.equal("env" in options, false);
      if (mode === "throw") throw new Error("ps unavailable");
      calls.push(args);
      if (args[0] === "-o" && args[1] === "lstart=" && args[2] === "-p") {
        const pid = Number(args[3]);
        return (pid === process.pid ? selfStart : starts.get(pid) ?? "") + "\\n";
      }
      assert.deepEqual(args.slice(0, 5), ["-o", "pid=", "-o", "lstart=", "-p"]);
      const pids = args[5].split(",").map(Number);
      if (mode === "missing") return pids[0] + " " + starts.get(pids[0]) + "\\n";
      if (mode === "duplicate") return [...pids, pids[0]].map(pid => pid + " " + starts.get(pid)).join("\\n") + "\\n";
      if (mode === "truncated") return pids[0] + " " + starts.get(pids[0]) + "\\n" + pids[1] + " Wed Jul";
      if (mode === "malformed") return "  PID STARTED\\n" + pids[0] + " " + starts.get(pids[0]) + "\\n";
      if (mode === "garbage") return pids.map(pid => pid + " not a date").join("\\n") + "\\n";
      if (mode === "partial-date") return pids.map(pid => pid + " Wed Jul 29 16:19:07").join("\\n") + "\\n";
      if (mode === "bad-date") return pids.map(pid => pid + " Wed Feb 31 16:19:07 2026").join("\\n") + "\\n";
      if (mode === "localized") return pids.map(pid => "  " + pid + " Mi Jul 29 16:19:07 2026").join("\\n") + "\\n";
      if (mode === "extra") return [...pids, 999].map(pid => pid + " " + (starts.get(pid) ?? "Wed Jul 29 16:19:07 2026")).join("\\n") + "\\n";
      return pids.map(pid => "  " + pid + " " + starts.get(pid)).join("\\n") + "\\n";
    };
    syncBuiltinESMExports();
    const Process = await import(${JSON.stringify(module.href)});
    const fingerprint = (start) => createHash("sha256").update(start).digest("hex").slice(0, 16);
    const owner = (pid, start) => ({ processId: pid, processBirthId: pid + ":start:" + fingerprint(start) });
    const options = { platform: "darwin", isProcessAlive: (pid) => pid !== 504 };
    const selfBirth = Process.getTelegramProcessBirthIdentity(process.pid, "fallback", { platform: "darwin" });
    assert.match(selfBirth, /:start:[a-f0-9]{16}$/u);
    calls.length = 0;
    const live = owner(501, starts.get(501));
    const other = owner(502, starts.get(502));
    assert.equal(other.processBirthId, "502:start:" + fingerprint("Thu Jul  9 08:01:02 2026"));
    const dayNine = "Thu Jul  9 08:01:02 2026";
    assert.equal(Process.getTelegramProcessBirthIdentity(502, "fallback", { platform: "darwin", readDarwinProcessStart: () => dayNine }), "502:start:" + fingerprint(dayNine));
    const former = { processId: 501, processBirthId: "501:start:0000000000000000" };
    const dead = { processId: 504, processBirthId: "504:start:0000000000000000" };
    const generation = { processId: 503, processBirthId: "503:generation:old" };
    assert.deepEqual(Process.getTelegramProcessLivenessBatch([live, other, dead, former, generation], options), ["alive", "alive", "dead", "dead", "unverifiable"]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["-o", "pid=", "-o", "lstart=", "-p", "501,502,503"]);
    calls.length = 0;
    assert.deepEqual(Process.getTelegramProcessLivenessBatch([{ processId: process.pid, processBirthId: selfBirth }, live], options), ["alive", "alive"]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["-o", "pid=", "-o", "lstart=", "-p", "501"]);
    calls.length = 0;
    assert.deepEqual(Process.getTelegramProcessLivenessBatch([live, other], options), ["alive", "alive"]);
    assert.equal(calls.length, 1);
    for (const variant of ["missing", "duplicate", "truncated", "malformed", "garbage", "partial-date", "bad-date", "localized", "extra", "throw"]) {
      mode = variant;
      calls.length = 0;
      const result = Process.getTelegramProcessLivenessBatch([live, other], options);
      if (variant === "missing") assert.deepEqual(result, ["alive", "unverifiable"]);
      else assert.deepEqual(result, ["unverifiable", "unverifiable"], variant);
      assert.equal(calls.length, variant === "throw" ? 0 : 1, variant + " must not fall back to per-PID ps");
    }
  `);
  assert.equal(result.signal, null);
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

test(
  "Current Darwin process birth identity survives extension generations",
  { skip: process.platform !== "darwin" },
  () => {
    const first = getTelegramProcessBirthIdentity(process.pid, 1000);
    const reloaded = getTelegramProcessBirthIdentity(process.pid, 2000);

    assert.equal(reloaded, first);
    assert.match(first, new RegExp(`^${process.pid}:start:[a-f0-9]{16}$`, "u"));
  },
);

test(
  "Current Darwin foreign process proofs match between single and batched probes",
  { skip: process.platform !== "darwin" },
  async () => {
    const legacyIdentity = (pid: number) => {
      const startedAt = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return `${pid}:start:${createHash("sha256").update(startedAt).digest("hex").slice(0, 16)}`;
    };
    const legacyStartIdentity = (pid: number, start: string) =>
      `${pid}:start:${createHash("sha256").update(start).digest("hex").slice(0, 16)}`;
    const dayNine = "Thu Jul  9 08:01:02 2026";
    assert.equal(
      getTelegramProcessBirthIdentity(9001, 1000, {
        platform: "darwin",
        readDarwinProcessStart: () => dayNine,
      }),
      legacyStartIdentity(9001, dayNine),
    );
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const childPid = child.pid;
      assert.ok(childPid, "controlled child must have a PID");
      const parentPid = process.ppid;
      assert.notEqual(parentPid, process.pid);
      assert.ok(isProcessAlive(parentPid), "parent process must be live");
      assert.ok(isProcessAlive(childPid), "controlled child must be live");
      const parentIdentity = getTelegramProcessBirthIdentity(parentPid, 1000);
      const childIdentity = getTelegramProcessBirthIdentity(childPid, 1000);
      assert.equal(parentIdentity, legacyIdentity(parentPid));
      assert.equal(childIdentity, legacyIdentity(childPid));
      assert.match(parentIdentity, new RegExp(`^${parentPid}:start:[a-f0-9]{16}$`, "u"));
      assert.match(childIdentity, new RegExp(`^${childPid}:start:[a-f0-9]{16}$`, "u"));
      const englishStart = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/u;
      const proven = englishStart.test(execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(childPid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim());
      const expectedLive = proven ? "alive" : "unverifiable";
      const owners = [
        { processId: parentPid, processBirthId: parentIdentity },
        { processId: childPid, processBirthId: childIdentity },
      ];
      assert.deepEqual(owners.map((owner) => getTelegramProcessLiveness(owner)), [expectedLive, expectedLive]);
      assert.deepEqual(getTelegramProcessLivenessBatch(owners), [expectedLive, expectedLive]);
      assert.deepEqual(getTelegramProcessLivenessBatch([
        { processId: parentPid, processBirthId: legacyIdentity(parentPid) },
        { processId: childPid, processBirthId: legacyIdentity(childPid) },
      ]), [expectedLive, expectedLive]);
      const former = { processId: childPid, processBirthId: `${childPid}:start:${"0".repeat(16)}` };
      const expectedFormer = proven ? "dead" : "unverifiable";
      assert.equal(getTelegramProcessLiveness(former), expectedFormer);
      assert.deepEqual(getTelegramProcessLivenessBatch([former]), [expectedFormer]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
    }
  },
);

test("Windows process birth identity uses creation ticks and proves reuse", () => {
  const options = (ticks: string | Error) => ({
    platform: "win32" as const,
    isProcessAlive: () => true,
    readWindowsProcessStart: () => {
      if (ticks instanceof Error) throw ticks;
      return ticks;
    },
  });
  assert.equal(getTelegramProcessBirthIdentity(4242, 1000, options("638123456789012345")), "4242:start:638123456789012345");
  assert.equal(getTelegramProcessBirthIdentity(4242, 2000, options("638123456789012345")), "4242:start:638123456789012345",
    "the identity survives extension generations");
  const owner = { processId: 4242, processBirthId: "4242:start:638123456789012345" };
  assert.equal(getTelegramProcessLiveness(owner, options("638123456789012345")), "alive");
  assert.equal(getTelegramProcessLiveness(owner, options("638999999999999999")), "dead", "a reused PID with a new birth is dead");
  assert.equal(getTelegramProcessLiveness(owner, options("not ticks")), "unverifiable");
  assert.equal(getTelegramProcessLiveness(owner, options(new Error("access denied"))), "unverifiable");
  assert.equal(getTelegramProcessBirthIdentity(1.5, "g", options("1")), "1.5:generation:g", "only integral PIDs reach the command");
});

test(
  "Current Windows process birth identity is proven and stable",
  { skip: process.platform !== "win32" },
  () => {
    const first = getTelegramProcessBirthIdentity(process.pid, 1000);
    const reloaded = getTelegramProcessBirthIdentity(process.pid, 2000);
    assert.equal(reloaded, first);
    assert.match(first, new RegExp(`^${process.pid}:start:\\d+$`, "u"));
    assert.equal(getTelegramProcessLiveness({ processId: process.pid, processBirthId: first }), "alive");
  },
);

test("Process liveness requires a stable platform birth proof", () => {
  const linuxStat = (ticks: string) =>
    `(worker name) S ${Array(18).fill("0").join(" ")} ${ticks}`;
  assert.equal(
    getTelegramProcessLiveness(
      { processId: 42, processBirthId: "42:start:12345" },
      {
        platform: "linux",
        isProcessAlive: () => true,
        readProcStat: () => linuxStat("12345"),
      },
    ),
    "alive",
  );
  assert.equal(
    getTelegramProcessLiveness(
      { processId: 42, processBirthId: "42:start:old" },
      {
        platform: "linux",
        isProcessAlive: () => true,
        readProcStat: () => linuxStat("new"),
      },
    ),
    "dead",
  );
  assert.equal(
    getTelegramProcessLiveness(
      { processId: 42, processBirthId: "42:generation:owner" },
      { platform: "win32", isProcessAlive: () => true },
    ),
    "unverifiable",
  );
  assert.equal(
    getTelegramProcessLiveness(
      { processId: 42, processBirthId: "42:start:any" },
      { platform: "win32", isProcessAlive: () => false },
    ),
    "dead",
  );
  assert.equal(
    getTelegramProcessLiveness(
      { processId: 42, processBirthId: "42:start:any" },
      {
        platform: "darwin",
        isProcessAlive: () => true,
        readDarwinProcessStart: () => {
          throw new Error("inaccessible");
        },
      },
    ),
    "unverifiable",
  );
});

test("Process birth identity liveness fails closed for opaque and live fallback identities", () => {
  const stat = `(worker) S ${Array(18).fill("0").join(" ")} 12345`;
  const options = { platform: "linux" as const, isProcessAlive: () => true,
    readProcStat: () => stat };
  assert.equal(getTelegramProcessBirthIdentityLiveness("42:start:12345", options), "alive");
  assert.equal(getTelegramProcessBirthIdentityLiveness("42:start:999", options), "dead");
  assert.equal(getTelegramProcessBirthIdentityLiveness("42:generation:fallback", options), "unverifiable");
  assert.equal(getTelegramProcessBirthIdentityLiveness("opaque", options), "unverifiable");
  assert.equal(getTelegramProcessBirthIdentityLiveness("42:start:12345", {
    ...options, isProcessAlive: () => false,
  }), "dead");
});

test("Process birth identity preserves Linux start ticks and fallback", () => {
  const stat = `(worker name) S ${Array(18).fill("0").join(" ")} 12345`;
  assert.equal(
    getTelegramProcessBirthIdentity(42, 1000, {
      platform: "linux",
      readProcStat: () => stat,
    }),
    "42:start:12345",
  );
  assert.equal(
    getTelegramProcessBirthIdentity(42, 1000, {
      platform: "darwin",
      readDarwinProcessStart: () => "",
    }),
    "42:generation:1000",
  );
  assert.equal(
    getTelegramProcessBirthIdentity(42, 1000, {
      platform: "darwin",
      readDarwinProcessStart: () => "   ",
    }),
    "42:generation:1000",
  );
});
