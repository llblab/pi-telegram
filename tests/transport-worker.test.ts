/** Elected Transport Worker integration. Zones: test infrastructure, telegram */

import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { launchTelegramTransportWorker } from "../lib/transport-worker.ts";
import { witness, witnessClassicWorker, witnessWorkerBootstrap, witnessWorkerCursorHandoff, witnessWorkerCustody, witnessWorkerChooserExpiry, witnessWorkerPollEntry, witnessWorkerRetirementFence, witnessWorkerWorkspaceOperations } from "./fixtures/transport-worker.ts";

for (const variant of ["source", "dist"] as const) for (const profile of [undefined, "fixture"] as const) {
  test(`Elected Worker registers and admits to a separate client during a real host stall (${variant}/${profile ?? "default"})`, { timeout: 24000 }, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try {
      const observed = await witness(dir, variant, profile);
      t.diagnostic(`While host ACK was held: ${JSON.stringify(observed)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const variant of ["source", "dist"] as const) for (const scenario of ["known", "first-contact", "pairing-stop", "activation-stop"] as const) {
  test(`Classic Worker admits only the paired DM over the shared bus (${variant}/${scenario})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessClassicWorker(dir, variant, scenario); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const variant of ["source", "dist"] as const) for (const scenario of ["free", "keep", "delete", "mode", "retry", "stop-retry"] as const) {
  const name = scenario === "stop-retry" ? "drains a stopped Classic listener retry without rebinding"
    : scenario === "retry" ? "restores Classic after one pre-poll listener refusal"
    : scenario === "mode" ? "confirms a live mode change without blocking host delivery"
    : scenario === "free" ? "applies authenticated follower lifecycle operations through one bus"
    : `rotates a full slot pool on explicit host registration (${scenario} released Thread)`;
  test(`Worker ${name} (${variant})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessWorkerWorkspaceOperations(dir, variant, scenario); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const variant of ["source", "dist"] as const) for (const kind of ["start", "text", "siblings"] as const)
test(`Worker expires ${kind === "siblings" ? "the last sibling before one-shot cleanup and protects a late arrival" : "idle All donors, recovers interrupted metadata and preserves a late temporary Thread veto"} (${variant}/${kind})`, { timeout: 13000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
  try { await witnessWorkerChooserExpiry(dir, variant, kind); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const variant of ["source", "dist"] as const) for (const phase of ["unissued", "issued"] as const)
test(`Worker protects a legacy ${phase} retirement with unknown Pi custody (${variant})`, { timeout: 13000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
  try { await witnessWorkerRetirementFence(dir, variant, phase); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Importing the transport module inside an unrelated Worker does not boot transport", { timeout: 5000 }, async () => {
  for (const path of ["../lib/transport-worker.ts", "../dist/lib/transport-worker.js"]) {
    const module = new URL(path, import.meta.url);
    const entry = new URL(`data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(module.href)};`)}`);
    const worker = new Worker(entry, { execArgv: path.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
    assert.deepEqual(await once(worker, "exit"), [0], path);
  }
});

for (const conflict of [false, true])
test(`Native clean exit cannot stand in for Worker drain even after a stop request (conflict=${conflict})`, { timeout: 5000 }, async () => {
  let exitCode: number | undefined;
  const host = launchTelegramTransportWorker(buffer => new Worker(`
    const { workerData } = require("node:worker_threads");
    const state = new Int32Array(workerData);
    if (${conflict}) { Atomics.store(state, 1, 10); Atomics.notify(state, 1); }
    Atomics.wait(state, 0, 0, 2000);
    if (!Atomics.load(state, 0)) process.exitCode = 1;
  `, { eval: true, workerData: buffer }).once("exit", code => { exitCode = code; }));
  if (conflict) assert.equal(await host.waitForConflict(), 10);
  await assert.rejects(host.stop(), /without confirmed drain.*Exit: 0; native error: false; state: stop-requested/);
  assert.equal(exitCode, 0);
  assert.equal(host.stop(), host.exited);
});

test("Worker exit reports the failed phase without exposing the native exception", { timeout: 5000 }, async () => {
  const host = launchTelegramTransportWorker(() => new Worker('throw new Error("private fixture text")', { eval: true }));
  await assert.rejects(host.exited, error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /native error: true; state: unclaimed/);
    assert.doesNotMatch(error.message, /private fixture text/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

for (const variant of ["source", "dist"] as const) for (const mode of ["ready", "session", "config", "disk", "election", "journal", "stop", "startup-revoked", "startup-stop", "startup-failure"] as const) {
  test(`Locked host transfers legacy cursor before Worker launch (${variant}/${mode})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessWorkerCursorHandoff(dir, variant, mode); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

const custodyScenarios = {
  startup: "preserves startup originals until the replacement process acknowledges them",
  "late-ack": "refuses a late positive ACK from the superseded recipient registration",
  "lost-ack": "preserves begun input after ACK loss without replay to the recycled slot",
  "orderly-stop": "drains an outstanding recipient ACK before locked host stop releases the epoch",
  "stop-refused": "preserves the epoch when locked host stop cannot confirm drain",
} as const;
for (const variant of ["source", "dist"] as const) for (const mode of Object.keys(custodyScenarios) as Array<keyof typeof custodyScenarios>) {
  const scenario = custodyScenarios[mode];
  test(`Elected Worker ${scenario} (${variant})`, { timeout: 24000 }, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try {
      const stopTiming = await witnessWorkerCustody(dir, variant, mode);
      if (stopTiming) t.diagnostic(`Native stop with held recipient ACK: ${JSON.stringify(stopTiming)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const variant of ["source", "dist"] as const) for (const mode of ["release", "stop", "epoch", "epoch-stop", "absent", "invalid"] as const) {
  test(`Worker fences contended initial getUpdates issuance and drain (${variant}/${mode})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessWorkerPollEntry(dir, variant, mode); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const variant of ["source", "dist"] as const) for (const mode of ["cursorless", "uncertain-bootstrap", "legacy", "pre-stopped", "missing-mode", "wrong-bot", "mode-stop", "pre-mode-stop", "mode-return-stop", "mode-return-loss"] as const) {
  test(`Elected Worker withholds polling on refused or cancelled bootstrap (${variant}/${mode})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessWorkerBootstrap(dir, variant, mode); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
