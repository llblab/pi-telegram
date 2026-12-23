/** Elected Transport Worker integration. Zones: test infrastructure, telegram */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { witness, witnessCursorRefusal, witnessWorkerCustody } from "./fixtures/transport-worker.ts";

for (const variant of ["source", "dist"] as const) for (const profile of [undefined, "fixture"] as const) {
  test(`Elected Worker registers and admits to a separate client during a real host stall (${variant}/${profile ?? "default"})`, { timeout: 24000 }, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try {
      const observed = await witness(dir, variant, profile);
      t.diagnostic(`While host ACK was held: ${JSON.stringify(observed)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

const custodyScenarios = {
  startup: "preserves startup originals until the replacement process acknowledges them",
  "late-ack": "refuses a late positive ACK from the superseded recipient registration",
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

for (const variant of ["source", "dist"] as const) for (const mode of ["cursorless", "uncertain-bootstrap", "legacy"] as const) {
  test(`Elected Worker refuses unsafe polling bootstrap (${variant}/${mode})`, { timeout: 13000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ptw-")));
    try { await witnessCursorRefusal(dir, variant, mode); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
