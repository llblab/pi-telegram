/**
 * Operator-only cold cutover preparation and read-only Workspace Restore retirement check.
 * Zones: maintenance tooling, telegram
 */
import { isAbsolute, resolve } from "node:path";
import { inspectStoppedTelegramRuntimeState, prepareTelegramRuntimeStateColdCutover } from "../dist/lib/locks.js";

const checkRestoreRetirement = process.argv[2] === "--check-restore-retirement";
const [pathFlag, agentDir, agreement, ...extra] = process.argv.slice(checkRestoreRetirement ? 3 : 2);
if (pathFlag !== "--agent-dir" || !agentDir || !isAbsolute(agentDir) || resolve(agentDir) !== agentDir ||
    agreement !== "--confirm-all-writers-stopped" || extra.length) {
  console.error("Usage: node prepare-cold-cutover.mjs [--check-restore-retirement] --agent-dir <absolute-path> --confirm-all-writers-stopped");
  console.error("First stop all processes that can write this agent's Telegram state, and keep old versions stopped.");
  process.exitCode = 2;
} else {
  try {
    if (checkRestoreRetirement) {
      const [{ parseTelegramWorkspaceStateSection }, { assertTelegramConsolidatedAdmissionSection }] = await Promise.all([
        import("../dist/lib/threads.js"),
        import("../dist/lib/workspace-admission.js"),
      ]);
      inspectStoppedTelegramRuntimeState(agentDir, (profile, sections) => {
        parseTelegramWorkspaceStateSection(sections.workspace, profile);
        assertTelegramConsolidatedAdmissionSection(sections.admission, profile);
      });
      console.log("No unresolved legacy Workspace Restore operations in the shared envelope. No runtime state was changed.");
    } else {
      prepareTelegramRuntimeStateColdCutover(agentDir);
      console.log("Telegram cold cutover prepared. Start only updated Pi processes and run /telegram-connect. No connection was started.");
    }
  } catch (error) {
    const refusal = checkRestoreRetirement ? "Workspace Restore retirement preflight refused" : "Telegram cold cutover not confirmed";
    console.error(`${refusal}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
