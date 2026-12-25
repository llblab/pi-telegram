/** Release a disposable follower assignment in a separate leader process. Zones: telegram */
import assert from "node:assert/strict";
import { createTelegramLockRuntime } from "../../lib/locks.ts";
import { createTelegramTopicTargetStore } from "../../lib/threads.ts";

const [, , path, telegramProfile, profileKey] = process.argv;
const leader = createTelegramLockRuntime({ statePath: path, key: () => telegramProfile,
  pid: process.pid, instanceId: "leader", runtimeGeneration: 1, isProcessAlive: () => true });
leader.acquire({ cwd: "/leader" });
try {
  const store = createTelegramTopicTargetStore({ path, telegramProfile, consolidated: {
    captureAuthority: () => leader.owns, publishIfOwned: leader.publishStateSectionIfOwned!,
  } });
  await store.load();
  const [binding] = store.listWorkspaceBindings();
  const [owner] = store.list();
  assert.ok(binding && owner);
  assert.equal(await store.releaseWorkspaceSlot(binding, owner, "rotation", profileKey, leader.owns), true);
} finally { leader.release(); }
