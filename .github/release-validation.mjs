// Wait only for the exact main push. A missing run may still be registering.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const minute = 60_000;
const active = new Set(["requested", "waiting", "pending", "queued", "in_progress"]);

export async function resolveValidation({ repo, sha, mode, expected, read, now = Date.now, pause = sleep }) {
  if (!repo || !/^[0-9a-f]{40}$/.test(sha ?? "") || !["select", "confirm"].includes(mode) ||
      (mode === "confirm" && !expected)) throw new Error("Missing release identity or validation mode.");

  const deadline = now() + 60 * minute;
  let firstMissing, observed, errors = 0;
  while (now() < deadline) {
    let body;
    try {
      body = read();
      errors = 0;
    } catch (error) {
      if (++errors >= 3) throw error;
      console.warn("Cannot read main validation; retrying in 15 seconds.");
      await pause(15_000);
      continue;
    }
    if (now() >= deadline) break;
    const { total_count: count, workflow_runs: runs } = JSON.parse(body);
    if (!Array.isArray(runs) || count !== runs.length || count > 1) {
      throw new Error("Ambiguous main validation response.");
    }
    if (count === 0) {
      if (observed || mode === "confirm") throw new Error("Main validation disappeared.");
      firstMissing ??= now();
      if (now() - firstMissing >= 90_000) return null;
      console.log("Waiting for main validation to register.");
      await pause(45_000);
      continue;
    }

    const run = runs[0];
    // A partial rerun can update an old run without refreshing all its shards.
    const age = now() - Date.parse(run.created_at);
    const proof = `${run.id}:${run.run_attempt}`;
    if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo ||
        run.path !== ".github/workflows/validate.yml" || run.event !== "push" ||
        run.head_branch !== "main" || run.head_sha !== sha ||
        !Number.isSafeInteger(run.id) || run.id < 1 ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 ||
        !Number.isFinite(age) || age < 0 || (observed && proof !== observed) ||
        (mode === "confirm" && proof !== expected)) {
      throw new Error(`Mismatched main validation for ${sha}.`);
    }
    if (mode === "select" && active.has(run.status) && run.conclusion === null) {
      if (!observed) console.log(`Waiting for main Validate run:attempt ${proof} for ${sha}.`);
      observed = proof;
      await pause(45_000);
      continue;
    }
    if (run.status !== "completed" || run.conclusion !== "success") {
      throw new Error(`Main Validate ${proof} did not succeed (${run.status}, ${run.conclusion}).`);
    }
    if (age < 24 * 60 * minute) return proof;
    if (mode === "confirm") throw new Error("Main validation expired before publication.");
    return null;
  }
  throw new Error("Timed out waiting for main validation.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_OUTPUT, EXPECTED_PROOF, VALIDATION_RUNS } = process.env;
  const mode = process.argv[2];
  const proof = await resolveValidation({ repo, sha, mode, expected: EXPECTED_PROOF,
    read: () => execFileSync("gh", ["api", VALIDATION_RUNS], { encoding: "utf8", timeout: 20_000 }),
  });
  if (mode === "select") appendFileSync(GITHUB_OUTPUT, proof ? `route=reuse\nproof=${proof}\n` : "route=matrix\n");
  console.log(proof ? `Using main Validate run:attempt ${proof} for ${sha}.` : `Running full validation for ${sha}.`);
}
