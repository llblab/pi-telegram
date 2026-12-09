/** Zones: operator tooling, Telegram transport. Offline inspection and exact legacy owner retirement. */
import { isAbsolute } from "node:path";
import { readTelegramRuntimeState, retireTelegramOfflineLegacyTransportOwner } from "../dist/lib/locks.js";
import { resolveTelegramStatePath } from "../dist/lib/paths.js";

const [mode, agentDir, profile, confirmation, pidArg, instanceId, leaderEpoch, ...extra] = process.argv.slice(2);
const fail = message => { console.error(message); process.exitCode = 1; };
if (!agentDir || !isAbsolute(agentDir) || !profile || extra.length) {
  fail("Usage: recover-legacy-transport.mjs inspect <absolute-agent-dir> <profile> | retire <absolute-agent-dir> <profile> --confirmed-offline <pid> <instance-id> <leader-epoch>");
} else {
  const path = resolveTelegramStatePath(agentDir);
  if (mode === "inspect" && confirmation === undefined) {
    const profiles = readTelegramRuntimeState(path).profiles;
    const owner = Object.hasOwn(profiles, profile) ? profiles[profile]?.transport : undefined;
    console.log(JSON.stringify({ pid: owner?.pid, instanceId: owner?.instanceId, leaderEpoch: owner?.leaderEpoch }));
  } else if (mode === "retire" && confirmation === "--confirmed-offline" && /^[1-9]\d*$/u.test(pidArg ?? "") &&
      Number.isSafeInteger(Number(pidArg)) && instanceId && leaderEpoch) {
    if (retireTelegramOfflineLegacyTransportOwner(path, profile, { pid: Number(pidArg), instanceId, leaderEpoch })) {
      console.log("Retired the exact legacy transport owner. Polling journal and other sections were preserved.");
    } else fail("No matching legacy transport owner; no state was changed.");
  } else fail("Refusing: stop all Pi instances and other pollers for this bot before explicitly confirming offline retirement.");
}
