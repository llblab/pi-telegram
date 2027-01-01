/**
 * Regression tests for Telegram config and setup prompt defaults
 * Covers persisted config state plus token-prefill priority across stored config, environment variables, and placeholder fallback
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import type { TelegramConfig } from "../lib/config.ts";

for (const fault of ["none", "config", "profile", "profile-aba", "token", "caught-token-loss", "reentry"] as const)
test(`Connection config scope retains original profile/token history (${fault})`, () => {
  let token = "123:scope", reenter = false, nested: (() => boolean) | undefined;
  const env = {} as NodeJS.ProcessEnv;
  Object.defineProperty(env, "SCOPE_TOKEN", { get() { if (reenter) { reenter = false; nested?.(); } return token; } });
  const store = createTelegramConfigStore({ env, initialConfig: { botToken: "$SCOPE_TOKEN", profiles: { work: { botToken: "123:scope" } } } });
  assert.equal(typeof store.captureConnectionScope, "function");
  const current = store.captureConnectionScope(); nested = current;
  assert.equal(current(), true);
  if (fault === "config") store.set(store.get());
  if (fault === "profile" || fault === "profile-aba") store.activateProfile("work");
  if (fault === "profile-aba") store.activateProfile(undefined);
  if (fault === "token") token = "123:other";
  if (fault === "caught-token-loss") { token = "123:other"; assert.equal(current(), false); token = "123:scope"; }
  if (fault === "reentry") reenter = true;
  assert.equal(current(), fault === "none");
  if (fault !== "none") { token = "123:scope"; store.activateProfile(undefined); assert.equal(current(), false, "Equal restored fields cannot renew the old scope"); }
});
import {
  getTelegramBotTokenDiagnostic,
  resolveTelegramBotToken,
  createTelegramActiveProfileKeyGetter,
  createTelegramConfigBotIdGetter,
  createTelegramConfigControls,
  createTelegramConfigStore,
  createTelegramProactivePushTargetGetter,
  createTelegramTimeInjectionModeGetter,
  createTelegramTimeInjectionModeSetter,
  createTelegramUserPairingRuntime,
  createTelegramVoiceReplyModeConfiguredChecker,
  createTelegramVoiceReplyModeGetter,
  createTelegramVoiceReplyModeSetter,
  evaluateTelegramSenderAccess,
  getTelegramAuthorizationState,
  isValidTelegramProfileName,
  listTelegramOptInGroupIds,
  normalizeTelegramDefaultProfileConfig,
  normalizeTelegramProfileAccessConfig,
  telegramGroupPolicyStamp,
  telegramAccessContext,
  normalizeTelegramProfileDeliveryConfig,
  createTelegramOutboundTargetAuthorizer,
  pairTelegramUserIfNeeded,
  readTelegramConfig,
  resolveTelegramThreadDisplayMode,
  setTelegramThreadDisplayMode,
  TELEGRAM_GROUP_HISTORY_TOOL_NAME,
} from "../lib/config.ts";
import {
  TELEGRAM_DEFAULT_ALLOWED_USER_TOOLS,
  resolveTelegramAllowedUserActiveTools,
} from "../lib/active-tools.ts";
import { createTelegramJournalSourceSerialization } from "../lib/journal.ts";
import { createTelegramSettingsMenuRuntime } from "../lib/menu-settings.ts";
import { createTelegramLockRuntime } from "../lib/locks.ts";

const execFileAsync = promisify(execFile);

function legacyConfig(value: Record<string, unknown>): TelegramConfig {
  return value as TelegramConfig;
}

/** Seed a config file the way an operator-edited, atomically replaced file appears on disk. */
async function writeTelegramConfig(
  agentDir: string,
  configPath: string,
  config: TelegramConfig,
): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  const tempConfigPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempConfigPath, JSON.stringify(config, null, "\t") + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(tempConfigPath, 0o600);
  await rename(tempConfigPath, configPath);
  await chmod(configPath, 0o600);
}
import {
  createTelegramSetupPromptRuntime,
  getTelegramBotTokenInputDefault,
  getTelegramBotTokenPromptSpec,
  runTelegramSetup,
} from "../lib/setup.ts";

test("Thread display mode keeps every supported mode and maps invalid values to letters", () => {
  for (const mode of [undefined, "invalid", null]) {
    assert.equal(resolveTelegramThreadDisplayMode(legacyConfig({
      threads: { displayMode: mode },
    })), "letters");
  }
  assert.equal(resolveTelegramThreadDisplayMode({}), "letters");
  assert.equal(resolveTelegramThreadDisplayMode({ threads: { displayMode: "names" } }), "names");
  assert.equal(resolveTelegramThreadDisplayMode({ threads: { displayMode: "letters" } }), "letters");
  assert.equal(resolveTelegramThreadDisplayMode(legacyConfig({ threads: { displayMode: "directories" } })), "letters");
  assert.equal(resolveTelegramThreadDisplayMode({ threads: { displayMode: "directory-snake" } }), "directory-snake");
  assert.equal(resolveTelegramThreadDisplayMode({ threads: { displayMode: "directory-title" } }), "directory-title");
  // The retired profile-scoped key is not read as an effective value.
  assert.equal(resolveTelegramThreadDisplayMode(legacyConfig({ threadDisplayMode: "names" })), "letters");
});

test("Thread display mode is shared top-level config, never profile state", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-display-mode-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({ agentDir, configPath, initialConfig: {
    profiles: {
      default: { botToken: "token-default" },
      work: { botToken: "token-work" },
    },
    threads: { automaticCleanup: false, displayMode: "directory-title" },
  } });
  try {
    await store.persist();
    assert.equal(resolveTelegramThreadDisplayMode(store.get()), "directory-title");
    store.activateProfile("work");
    assert.equal(resolveTelegramThreadDisplayMode(store.get()), "directory-title");
    await setTelegramThreadDisplayMode(store, "names", () => true);
    const saved = await readTelegramConfig(configPath);
    assert.deepEqual(saved.threads, { automaticCleanup: false, displayMode: "names" });
    assert.deepEqual(saved.profiles, {
      default: { botToken: "token-default" },
      work: { botToken: "token-work" },
    });
    const restored = createTelegramConfigStore({ agentDir, configPath });
    await restored.load();
    assert.equal(resolveTelegramThreadDisplayMode(restored.get()), "names");
    restored.activateProfile("work");
    assert.equal(resolveTelegramThreadDisplayMode(restored.get()), "names");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Retired profile-scoped Thread display mode is ignored without migration", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-display-retired-"));
  const configPath = join(agentDir, "telegram.json");
  const legacy = legacyConfig({
    profiles: {
      default: { botToken: "token-default", allowedUserId: 7, threadDisplayMode: "directory-title" },
    },
    threads: { automaticCleanup: false },
  });
  try {
    await writeTelegramConfig(agentDir, configPath, legacy);
    const store = createTelegramConfigStore({ agentDir, configPath });
    await store.load();
    assert.equal(resolveTelegramThreadDisplayMode(store.get()), "letters");
    assert.deepEqual(await readTelegramConfig(configPath), legacy, "Loading must not migrate config");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Thread display preference writes fence authority inside the config transaction", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-display-fence-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({ agentDir, configPath,
    initialConfig: { profiles: { default: { botToken: "token" } } } });
  try {
    await store.persist();
    await setTelegramThreadDisplayMode(store, "directory-snake", () => true);
    assert.equal(resolveTelegramThreadDisplayMode(store.get()), "directory-snake");
    let current = true;
    const pending = store.persist({ ...store.get(), threads: { displayMode: "letters" } }, {
      isCurrent: () => current,
    });
    current = false;
    await assert.rejects(pending, /originating authority/);
    assert.equal((await readTelegramConfig(configPath)).threads?.displayMode, "directory-snake");
    assert.equal(resolveTelegramThreadDisplayMode(store.get()), "directory-snake");
    await assert.rejects(
      setTelegramThreadDisplayMode(store, "names", () => false),
      /lost authority/,
    );
    await assert.rejects(
      setTelegramThreadDisplayMode(store, "bogus" as never, () => true),
      /Invalid Telegram Thread display mode/,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Config projections own bot and effective profile lookup", () => {
  const store = createTelegramConfigStore({
    initialConfig: {
      profiles: {
        default: { botToken: "token-a", botId: 7 },
        work: { botToken: "token-b", botId: 8 },
      },
    },
  });
  const getBotId = createTelegramConfigBotIdGetter(store);
  const getProfileKey = createTelegramActiveProfileKeyGetter(store);
  assert.equal(getBotId(), 7);
  assert.equal(getProfileKey(), "default");
  store.activateProfile("work");
  assert.equal(getBotId(), 8);
  assert.equal(getProfileKey(), "work");
});

test("Telegram profile names allow only lowercase letters and digits", () => {
  assert.equal(isValidTelegramProfileName("work2"), true);
  assert.equal(isValidTelegramProfileName("previous"), true);
  assert.equal(isValidTelegramProfileName("prev"), true);
  assert.equal(isValidTelegramProfileName("default"), true);
  for (const name of [
    "main",
    "active",
    "Work",
    "work-one",
    "work_one",
    "work.one",
    "work one",
    "",
  ]) {
    assert.equal(isValidTelegramProfileName(name), false, name);
  }
});

test("Telegram config helper returns empty config when file is absent", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-missing-config-"));
  assert.deepEqual(
    await readTelegramConfig(join(agentDir, "telegram.json")),
    {},
  );
});

test("activity defaults absent config to verbose, fails invalid values closed, and migrates legacy verbosity on write", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-verbosity-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    agentDir,
    configPath,
    initialConfig: {
      assistant: {
        activityVerbosity: "verbose",
      },
    },
  });
  const controls = createTelegramConfigControls(store);
  store.set({});
  assert.equal(controls.getActivityVerbosity(), "verbose");
  store.set({ assistant: { activityVerbosity: "quiet" } });
  assert.equal(controls.getActivityVerbosity(), "quiet");
  store.set({ assistant: { activityVerbosity: "verbose" } });
  assert.equal(controls.getActivityVerbosity(), "verbose");
  store.set({
    assistant: {
      activity: "unexpected" as "quiet",
      activityVerbosity: "verbose",
    },
  });
  assert.equal(controls.getActivityVerbosity(), "quiet");
  await controls.setActivityVerbosity("thinking");
  assert.equal(controls.getActivityVerbosity(), "thinking");
  await controls.setActivityVerbosity("tools");
  assert.equal(controls.getActivityVerbosity(), "tools");
  await controls.setActivityVerbosity("verbose");
  assert.equal(controls.getActivityVerbosity(), "verbose");
  const persisted = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(persisted.assistant.activity, "verbose");
  assert.equal(persisted.assistant.activityVerbosity, undefined);
});

test("Concurrent config processes preserve independent settings mutations", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-config-processes-"));
  const configPath = join(agentDir, "telegram.json");
  await writeFile(
    configPath,
    `${JSON.stringify({ assistant: { activity: "verbose", timeInjection: "interval" } })}\n`,
    "utf8",
  );
  const moduleUrl = pathToFileURL(
    join(process.cwd(), "lib", "config.ts"),
  ).href;
  const script = `
    import { createTelegramConfigControls, createTelegramConfigStore } from ${JSON.stringify(moduleUrl)};
    const store = createTelegramConfigStore({
      agentDir: process.env.TEST_AGENT_DIR,
      configPath: process.env.TEST_CONFIG_PATH,
    });
    await store.load();
    const controls = createTelegramConfigControls(store);
    if (process.env.TEST_MUTATION === "activity") {
      await controls.setActivityVerbosity("quiet");
    } else {
      await controls.setTimeInjectionMode("always");
    }
  `;
  const runMutation = (mutation: "activity" | "time") =>
    execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      {
        env: {
          ...process.env,
          TEST_AGENT_DIR: agentDir,
          TEST_CONFIG_PATH: configPath,
          TEST_MUTATION: mutation,
        },
        timeout: 10_000,
      },
    );
  try {
    await Promise.all([runMutation("activity"), runMutation("time")]);
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(persisted.assistant.activity, "quiet");
    assert.equal(persisted.assistant.timeInjection, "always");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Cross-process pairing observation serializes before an owner-fenced grant", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "telegram-pair-process-order-"));
  const configPath = join(agentDir, "telegram.json");
  const locksPath = join(agentDir, "owners.json");
  const startPath = join(agentDir, "start");
  const ownerHeldPath = join(agentDir, "owner-held");
  const configModule = new URL("../lib/config.ts", import.meta.url).href;
  const locksModule = new URL("../lib/locks.ts", import.meta.url).href;
  await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
  const script = `
    import { existsSync, writeFileSync } from "node:fs";
    import { createTelegramConfigStore } from ${JSON.stringify(configModule)};
    import { createTelegramLockRuntime } from ${JSON.stringify(locksModule)};
    const store = createTelegramConfigStore({ agentDir: process.env.TEST_AGENT_DIR, configPath: process.env.TEST_CONFIG_PATH });
    await store.load();
    const deadline = Date.now() + 8000;
    while (!existsSync(process.env.TEST_START_PATH)) {
      if (Date.now() >= deadline) throw new Error("start barrier timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    const owner = createTelegramLockRuntime({ locksPath: process.env.TEST_LOCKS_PATH, instanceId: "pair-grant-child" });
    if (!owner.acquire({ cwd: "/fixture" }).ok) throw new Error("fixture ownership unavailable");
    try {
      const allowed = await store.persistAllowedUserId(42, undefined, (publish) => owner.commitIfOwned(() => {
        writeFileSync(process.env.TEST_OWNER_HELD_PATH, "held");
        publish();
      }));
      process.stdout.write(JSON.stringify({ allowed, userId: store.getAllowedUserId() }));
    } finally { owner.release(); }
  `;
  const grant = execFileAsync(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script], {
      env: { ...process.env, TEST_AGENT_DIR: agentDir, TEST_CONFIG_PATH: configPath,
        TEST_LOCKS_PATH: locksPath, TEST_START_PATH: startPath, TEST_OWNER_HELD_PATH: ownerHeldPath },
      timeout: 15_000,
    });
  try {
    const store = createTelegramConfigStore({ agentDir, configPath });
    await store.load();
    const tokenSha256 = createHash("sha256").update("fixture-token").digest("hex");
    const before = store.withPairingAdmission("default", tokenSha256, (excluded) => {
      fs.writeFileSync(startPath, "start");
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(ownerHeldPath)) {
        if (Date.now() >= deadline) throw new Error("owner barrier timed out");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
      assert.equal(fs.existsSync(`${configPath}.transaction`), true);
      assert.equal(fs.existsSync(`${locksPath}.transaction`), true);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).profiles.default.allowedUserId, undefined);
      return excluded;
    });
    assert.equal(before, true);
    assert.deepEqual(JSON.parse((await grant).stdout), { allowed: true, userId: 42 });
    assert.equal(store.getAllowedUserId(), undefined, "The observing process still has its original cache");
    assert.deepEqual(store.withPairingAdmission("default", tokenSha256, (excluded, owner) => [excluded, owner]), [false, 42]);
    assert.equal(fs.existsSync(`${configPath}.transaction`), false);
    assert.equal(fs.existsSync(`${locksPath}.transaction`), false);
  } finally {
    await grant.catch(() => undefined);
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Telegram config reads valid atomic snapshots without acquiring the transaction guard", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-config-read-"));
  const configPath = join(agentDir, "telegram.json");
  const transactionPath = `${configPath}.transaction`;
  const generation = "10000000-0000-4000-8000-000000000001";
  await writeFile(configPath, '{"botToken":"123:abc"}\n', "utf8");
  await mkdir(transactionPath);
  await writeFile(
    join(transactionPath, `owner.${generation}.json`),
    `${JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), generation })}\n`,
    "utf8",
  );
  try {
    assert.deepEqual(await readTelegramConfig(configPath), {
      botToken: "123:abc",
    });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Telegram proactive target getter prefers active then assigned targets", () => {
  const target = createTelegramProactivePushTargetGetter({
    getActiveTurnTarget: () => undefined,
    getAssignedTarget: () => ({ chatId: -1007, threadId: 42 }),
    getAllowedUserId: () => 7,
  });
  assert.deepEqual(target(), { chatId: -1007, threadId: 42 });

  const activeTarget = createTelegramProactivePushTargetGetter({
    getActiveTurnTarget: () => ({ chatId: -1008, threadId: 99 }),
    getAssignedTarget: () => ({ chatId: -1007, threadId: 42 }),
    getAllowedUserId: () => 7,
  });
  assert.deepEqual(activeTarget(), { chatId: -1008, threadId: 99 });

  const privateTarget = createTelegramProactivePushTargetGetter({
    getActiveTurnTarget: () => undefined,
    getAssignedTarget: () => undefined,
    getAllowedUserId: () => 7,
  });
  assert.deepEqual(privateTarget(), { chatId: 7 });
});

test("Telegram config helpers persist and reload config", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-config-"));
  const configPath = join(agentDir, "telegram.json");
  const config = {
    botToken: "123:abc",
    botUsername: "demo_bot",
    allowedUserId: 42,
  };
  await writeTelegramConfig(agentDir, configPath, config);
  const reloaded = await readTelegramConfig(configPath);
  assert.deepEqual(reloaded, config);
  const raw = await readFile(configPath, "utf8");
  assert.match(raw, /demo_bot/);
  if (process.platform !== "win32") {
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual(
    (await readdir(agentDir)).filter((entry) => entry.includes(".tmp-")),
    [],
  );
});

test("Telegram default profile normalization moves legacy root identity", () => {
  const normalized = normalizeTelegramDefaultProfileConfig(legacyConfig({
    botToken: "123:abc",
    botUsername: "demo_bot",
    botId: 123,
    allowedUserId: 7,
    lastUpdateId: 9,
    voice: { replyMode: "mirror" },
    profiles: { work: { botToken: "456:def" } },
  }));

  assert.equal(normalized.changed, true);
  assert.deepEqual(normalized.config, {
    voice: { replyMode: "mirror" },
    profiles: {
      default: {
        botToken: "123:abc",
        botUsername: "demo_bot",
        botId: 123,
        allowedUserId: 7,
        lastUpdateId: 9,
      },
      work: { botToken: "456:def" },
    },
  });
});

test("Telegram default profile normalization rejects conflicting identity", () => {
  assert.throws(
    () =>
      normalizeTelegramDefaultProfileConfig({
        botToken: "123:abc",
        profiles: { default: { botToken: "456:def" } },
      }),
    /Conflicting Telegram default profile identity/,
  );
});

test("Telegram default profile normalization collapses identical duplicates", () => {
  const normalized = normalizeTelegramDefaultProfileConfig({
    botToken: "123:abc",
    allowedUserId: 7,
    profiles: {
      default: { botToken: "123:abc", allowedUserId: 7 },
      work: { botToken: "456:def" },
    },
  });

  assert.equal(normalized.changed, true);
  assert.deepEqual(normalized.config, {
    profiles: {
      default: { botToken: "123:abc", allowedUserId: 7 },
      work: { botToken: "456:def" },
    },
  });
});

test("Telegram default profile normalization merges non-conflicting fields", () => {
  const normalized = normalizeTelegramDefaultProfileConfig({
    botToken: "123:abc",
    allowedUserId: 7,
    profiles: {
      default: { botToken: "123:abc", botUsername: "demo_bot" },
    },
  });

  assert.equal(normalized.changed, true);
  assert.deepEqual(normalized.config, {
    profiles: {
      default: {
        botToken: "123:abc",
        botUsername: "demo_bot",
        allowedUserId: 7,
      },
    },
  });
});

test("Telegram config load rejects conflicting default identity without mutation", async () => {
  const agentDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-default-conflict-"),
  );
  const configPath = join(agentDir, "telegram.json");
  const original = `${JSON.stringify(
    {
      botToken: "123:abc",
      profiles: { default: { botToken: "456:def" } },
    },
    null,
    2,
  )}\n`;
  await writeFile(configPath, original, "utf8");
  try {
    const store = createTelegramConfigStore({ agentDir, configPath });
    await assert.rejects(
      store.load(),
      /Conflicting Telegram default profile identity/,
    );
    assert.equal(await readFile(configPath, "utf8"), original);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Telegram config load atomically normalizes the default profile", async () => {
  const agentDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-default-profile-"),
  );
  const configPath = join(agentDir, "telegram.json");
  await writeTelegramConfig(
    agentDir,
    configPath,
    legacyConfig({
      botToken: "123:abc",
      allowedUserId: 7,
      assistant: { proactivePush: false },
    }),
  );
  const store = createTelegramConfigStore({ agentDir, configPath });

  await store.load();

  assert.equal(store.getBotToken(), "123:abc");
  assert.equal(store.getAllowedUserId(), 7);
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: {
      default: { botToken: "123:abc", allowedUserId: 7 },
    },
  });
});

test("Telegram config store persists active named profile configuration without overwriting default", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-profile-config-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    agentDir,
    configPath,
    initialConfig: legacyConfig({
      botToken: "default-token",
      botUsername: "default_bot",
      allowedUserId: 1,
      voice: { replyMode: "mirror" },
      profiles: {
        omp: {
          botToken: "omp-token",
          botUsername: "omp_bot",
          allowedUserId: 2,
        },
      },
    }),
  });

  assert.equal(store.activateProfile("omp"), true);
  assert.equal(store.getBotToken(), "omp-token");
  assert.equal(store.getAllowedUserId(), 2);
  store.setAllowedUserId(3);
  await store.persist();

  assert.deepEqual(await readTelegramConfig(configPath), {
    voice: { replyMode: "mirror" },
    threads: { automaticCleanup: false },
    profiles: {
      default: {
        botToken: "default-token",
        botUsername: "default_bot",
        allowedUserId: 1,
      },
      omp: {
        botToken: "omp-token",
        botUsername: "omp_bot",
        allowedUserId: 3,
      },
    },
  });
});

test("Stale config persistence preserves unrelated global and profile disk deltas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-config-delta-"));
  const configPath = join(dir, "telegram.json");
  try {
    await writeTelegramConfig(dir, configPath, legacyConfig({
      profiles: {
        default: { botToken: "default-token" },
        work: { botToken: "work-token", lastUpdateId: 10 },
      },
      assistant: { rendering: "rich" },
    }));
    const stale = createTelegramConfigStore({ agentDir: dir, configPath });
    await stale.load();

    await writeTelegramConfig(dir, configPath, legacyConfig({
      profiles: {
        default: { botToken: "default-token" },
        work: {
          botToken: "work-token",
          lastUpdateId: 10,
          allowedUserId: 42,
        },
      },
      assistant: { rendering: "rich", timeInjection: "interval" },
      time: { interval: 5000 },
    }));
    stale.update((config) => {
      config.voice = { replyMode: "mirror" };
    });
    await stale.persist();

    assert.deepEqual(await readTelegramConfig(configPath), {
      profiles: {
        default: { botToken: "default-token" },
        work: {
          botToken: "work-token",
          lastUpdateId: 10,
          allowedUserId: 42,
        },
      },
      assistant: { rendering: "rich", timeInjection: "interval" },
      time: { interval: 5000 },
      voice: { replyMode: "mirror" },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("No-op config persistence adopts newer disk state without rewriting it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-config-noop-"));
  const configPath = join(dir, "telegram.json");
  try {
    await writeTelegramConfig(dir, configPath, {
      profiles: { default: { botToken: "default-token" } },
    });
    const store = createTelegramConfigStore({ agentDir: dir, configPath });
    await store.load();
    await writeTelegramConfig(dir, configPath, {
      profiles: { default: { botToken: "default-token" } },
      assistant: { timeInjection: "interval" },
      time: { interval: 5000 },
    });
    const stableTime = new Date("2001-01-01T00:00:00.000Z");
    await utimes(configPath, stableTime, stableTime);

    await store.persist();

    assert.deepEqual(store.get().time, { interval: 5000 });
    assert.deepEqual(await readTelegramConfig(configPath), {
      profiles: { default: { botToken: "default-token" } },
      assistant: { timeInjection: "interval" },
      time: { interval: 5000 },
    });
    assert.ok(
      Math.abs((await stat(configPath)).mtimeMs - stableTime.getTime()) < 5,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Telegram config store rejects missing named profile activation", () => {
  const store = createTelegramConfigStore({
    initialConfig: { profiles: { work: { botToken: "work-token" } } },
  });

  assert.equal(store.activateProfile("missing"), false);
  assert.equal(store.getActiveProfileName(), undefined);
  assert.equal(store.getBotToken(), undefined);
});

test("Telegram config load recovers invalid JSON and records a diagnostic", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-invalid-config-"));
  const configPath = join(agentDir, "telegram.json");
  await writeFile(configPath, "{not valid json", "utf8");
  const events: string[] = [];
  const store = createTelegramConfigStore({
    agentDir,
    configPath,
    initialConfig: { botToken: "previous" },
    recordRuntimeEvent: (category, error, details) => {
      events.push(
        `${category}:${error instanceof Error ? error.name : String(error)}:${details?.phase}:${String(details?.recoveryPath ?? "")}`,
      );
    },
  });

  await store.load();

  assert.deepEqual(store.get(), {});
  const entries = await readdir(agentDir);
  const recovery = entries.find((entry) =>
    entry.startsWith("telegram.json.invalid-"),
  );
  assert.ok(recovery);
  assert.equal(
    await readFile(join(agentDir, recovery), "utf8"),
    "{not valid json",
  );
  assert.equal(entries.includes("telegram.json"), false);
  assert.equal(events.length, 1);
  assert.match(events[0] ?? "", /^config:SyntaxError:load:/);
});

test("Telegram voice reply mode helpers normalize legacy hidden to manual", () => {
  let config: TelegramConfig = {};
  const store = { get: () => config };
  const getMode = createTelegramVoiceReplyModeGetter(store);
  const isConfigured = createTelegramVoiceReplyModeConfiguredChecker(store);

  assert.equal(getMode(), "manual");
  assert.equal(isConfigured(), false);

  config = { voice: { replyMode: "hidden" } };
  assert.equal(getMode(), "manual");
  assert.equal(isConfigured(), false);

  config = { voice: { replyMode: "manual" } };
  assert.equal(getMode(), "manual");
  assert.equal(isConfigured(), false);

  config = { voice: { replyMode: "invalid" } } as unknown as TelegramConfig;
  assert.equal(getMode(), "manual");
  assert.equal(isConfigured(), false);
});

test("Telegram voice reply mode setter persists telegram.json", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-voice-mode-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    initialConfig: { botToken: "123:abc" },
    agentDir,
    configPath,
  });
  const setMode = createTelegramVoiceReplyModeSetter(store);

  await setMode("mirror");

  assert.deepEqual(store.get().voice, { replyMode: "mirror" });
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    voice: { replyMode: "mirror" },
    threads: { automaticCleanup: false },
  });

  await setMode("manual");

  assert.equal(store.get().voice, undefined);
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    threads: { automaticCleanup: false },
  });
});

test("Telegram config normalization removes the retired proactive push option", () => {
  const normalized = normalizeTelegramDefaultProfileConfig(
    legacyConfig({
      assistant: { proactivePush: false, rendering: "html" },
    }),
  );

  assert.equal(normalized.changed, true);
  assert.deepEqual(normalized.config, {
    assistant: { rendering: "html" },
  });
});

test("Telegram settings setters reload before scoped writes to preserve shared config changes", async () => {
  const agentDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-shared-settings-"),
  );
  const configPath = join(agentDir, "telegram.json");
  await writeTelegramConfig(agentDir, configPath, { botToken: "123:abc" });
  const firstStore = createTelegramConfigStore({ agentDir, configPath });
  const secondStore = createTelegramConfigStore({ agentDir, configPath });
  await firstStore.load();
  await secondStore.load();

  const setVoiceMode = createTelegramVoiceReplyModeSetter(firstStore);
  const staleReaderControls = createTelegramConfigControls(firstStore);
  const controls = createTelegramConfigControls(secondStore);
  assert.equal(controls.isAutomaticThreadCleanupEnabled(), true);

  await setVoiceMode("mirror");
  await controls.setDraftPreviewsEnabled(true);
  await controls.setAssistantRenderingMode("html");
  await controls.setActivityVerbosity("verbose");
  await controls.setAutomaticThreadCleanupEnabled(false);
  assert.equal(staleReaderControls.isAutomaticThreadCleanupEnabled(), true);
  assert.equal(
    await staleReaderControls.resolveAutomaticThreadCleanupEnabled(),
    false,
  );

  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    assistant: {
      draftPreviews: true,
      rendering: "html",
      activity: "verbose",
    },
    voice: { replyMode: "mirror" },
    threads: { automaticCleanup: false },
  });
  assert.equal(controls.getAssistantRenderingMode(), "html");
  assert.equal(controls.getActivityVerbosity(), "verbose");
  assert.equal(controls.isAutomaticThreadCleanupEnabled(), false);
  assert.deepEqual(secondStore.get().voice, { replyMode: "mirror" });
});

test("First config publication opts out of Thread cleanup while existing files retain their defaults", async () => {
  const profile = { profiles: { default: { botToken: "123:abc" } } };
  const cases: Array<{ existing: boolean; config: TelegramConfig; expected: boolean }> = [
    { existing: false, config: {}, expected: false },
    { existing: false, config: profile, expected: false },
    { existing: false, config: { ...profile, threads: { displayMode: "names" } }, expected: false },
    { existing: false, config: { ...profile, threads: { automaticCleanup: true } }, expected: true },
    { existing: false, config: { ...profile, threads: { automaticCleanup: false } }, expected: false },
    { existing: true, config: {}, expected: true },
    { existing: true, config: profile, expected: true },
    { existing: true, config: { ...profile, threads: { displayMode: "names" } }, expected: true },
    { existing: true, config: { ...profile, threads: { automaticCleanup: true } }, expected: true },
    { existing: true, config: { ...profile, threads: { automaticCleanup: false } }, expected: false },
  ];
  for (const { existing, config, expected } of cases) {
    const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-cleanup-default-"));
    const configPath = join(agentDir, "telegram.json");
    try {
      if (existing) await writeTelegramConfig(agentDir, configPath, config);
      const before = existing ? await readFile(configPath, "utf8") : undefined;
      const store = createTelegramConfigStore({ agentDir, configPath });
      await store.load();
      if (!existing) {
        store.set(config);
        for (const [name, fields] of Object.entries(config.profiles ?? {})) store.setProfile(name, fields);
      }
      await store.persist();
      assert.equal(createTelegramConfigControls(store).isAutomaticThreadCleanupEnabled(), expected);
      const saved = await readTelegramConfig(configPath);
      assert.deepEqual(saved, existing ? config : {
        ...config, threads: { ...config.threads, automaticCleanup: config.threads?.automaticCleanup ?? false },
      });
      if (existing) assert.equal(await readFile(configPath, "utf8"), before, "Legacy observation must not migrate the default");
      const reopened = createTelegramConfigStore({ agentDir, configPath });
      await reopened.load();
      assert.equal(createTelegramConfigControls(reopened).isAutomaticThreadCleanupEnabled(), expected);
    } finally { await rm(agentDir, { recursive: true, force: true }); }
  }
});

test("A stale first-install writer does not overwrite another publisher's cleanup policy", async () => {
  for (const cleanup of [undefined, true, false]) {
    const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-cleanup-first-writer-"));
    const configPath = join(agentDir, "telegram.json");
    try {
      const stale = createTelegramConfigStore({ agentDir, configPath });
      await stale.load();
      const published: TelegramConfig = { profiles: { default: { botToken: "123:owner" } },
        ...(cleanup === undefined ? {} : { threads: { automaticCleanup: cleanup } }) };
      await writeTelegramConfig(agentDir, configPath, published);
      stale.setProfile("work", { botToken: "456:work" });
      await stale.persist();
      assert.equal(createTelegramConfigControls(stale).isAutomaticThreadCleanupEnabled(), cleanup ?? true);
      assert.deepEqual(await readTelegramConfig(configPath), {
        ...published, profiles: { ...published.profiles, work: { botToken: "456:work" } },
      });
    } finally { await rm(agentDir, { recursive: true, force: true }); }
  }
});

test("Thread cleanup fails closed after invalid shared config recovery", async () => {
  const agentDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-invalid-cleanup-setting-"),
  );
  const configPath = join(agentDir, "telegram.json");
  await writeTelegramConfig(agentDir, configPath, {
    profiles: { default: { botToken: "123:abc" } },
    threads: { automaticCleanup: false },
  });
  const store = createTelegramConfigStore({ agentDir, configPath });
  await store.load();
  const controls = createTelegramConfigControls(store);
  await writeFile(configPath, "{invalid", "utf8");

  await assert.rejects(
    controls.resolveAutomaticThreadCleanupEnabled(),
    /unavailable after invalid Telegram config recovery/,
  );
  assert.equal(store.didLastLoadRecoverInvalidConfig(), true);
  assert.equal(controls.isAutomaticThreadCleanupEnabled(), false);
});

test("Telegram draft previews default on while explicit current and legacy choices remain authoritative", async () => {
  for (const [config, expected] of [
    [{ profiles: { default: { botToken: "123:abc" } } }, true],
    [{ profiles: { default: { botToken: "123:abc" } }, assistant: { draftPreviews: false } }, false],
    [{ profiles: { default: { botToken: "123:abc" } }, draftPreviews: false }, false],
    [{ profiles: { default: { botToken: "123:abc" } }, richDraftPreviews: false }, false],
  ] as const) {
    const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-draft-default-"));
    const configPath = join(agentDir, "telegram.json");
    await writeTelegramConfig(agentDir, configPath, config);
    const store = createTelegramConfigStore({ agentDir, configPath });
    await store.load();
    assert.equal(createTelegramConfigControls(store).areDraftPreviewsEnabled(), expected);
    assert.deepEqual(await readTelegramConfig(configPath), config, "Reading a default must not persist or migrate config");
  }
});

test("Telegram draft preview config reads and migrates legacy rich flag", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-draft-legacy-"));
  const configPath = join(agentDir, "telegram.json");
  await writeTelegramConfig(agentDir, configPath, {
    botToken: "123:abc",
    richDraftPreviews: true,
  });
  const store = createTelegramConfigStore({ agentDir, configPath });
  await store.load();
  const controls = createTelegramConfigControls(store);

  assert.equal(controls.areDraftPreviewsEnabled(), true);
  await controls.setDraftPreviewsEnabled(false);
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    assistant: { draftPreviews: false },
  });
});

test("Telegram settings menu callbacks persist voice and time settings to telegram.json", async () => {
  const agentDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-settings-callbacks-"),
  );
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    initialConfig: { botToken: "123:abc" },
    agentDir,
    configPath,
  });
  const controls = createTelegramConfigControls(store);
  const state = {
    chatId: 1,
    messageId: 2,
    mode: "settings" as const,
    page: 0,
    scope: "all" as const,
    scopedModels: [],
    allModels: [],
  };
  const runtime = createTelegramSettingsMenuRuntime({
    ...controls,
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    editInteractiveMessage: async () => {},
    sendInteractiveMessage: async () => state.messageId,
    answerCallbackQuery: async () => {},
  });

  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "voice",
        data: "settings:set:voice-reply:mirror",
        message: { message_id: state.messageId },
      },
      {},
    ),
    true,
  );
  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "time",
        data: "settings:set:time-injection:always",
        message: { message_id: state.messageId },
      },
      {},
    ),
    true,
  );
  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "drafts",
        data: "settings:set:draft-previews:on",
        message: { message_id: state.messageId },
      },
      {},
    ),
    true,
  );
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    assistant: { draftPreviews: true, timeInjection: "always" },
    voice: { replyMode: "mirror" },
    threads: { automaticCleanup: false },
  });
});

test("Telegram time injection mode setter persists telegram.json", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-time-mode-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    initialConfig: {
      botToken: "123:abc",
      time: { interval: 5000, injectionMode: "always" },
    } as TelegramConfig,
    agentDir,
    configPath,
  });
  const getMode = createTelegramTimeInjectionModeGetter(store);
  const setMode = createTelegramTimeInjectionModeSetter(store);

  assert.equal(getMode(), "interval");

  await setMode("interval");

  assert.equal(getMode(), "interval");
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    assistant: { timeInjection: "interval" },
    time: { interval: 5000, injectionMode: "always" },
    threads: { automaticCleanup: false },
  });

  await setMode("hidden");

  assert.equal(getMode(), "hidden");
  assert.deepEqual(await readTelegramConfig(configPath), {
    profiles: { default: { botToken: "123:abc" } },
    assistant: { timeInjection: "hidden" },
    time: { interval: 5000, injectionMode: "always" },
    threads: { automaticCleanup: false },
  });
});

test("Telegram config store owns load, mutation, and persistence", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-store-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    initialConfig: {
      botToken: "initial",
      inboundHandlers: [{ type: "text", template: "translate" }],
      attachmentHandlers: [{ mime: "audio/*", template: "transcribe {file}" }],
    },
    agentDir,
    configPath,
  });
  assert.deepEqual(store.get(), {
    profiles: { default: { botToken: "initial" } },
    botToken: "initial",
    inboundHandlers: [{ type: "text", template: "translate" }],
    attachmentHandlers: [{ mime: "audio/*", template: "transcribe {file}" }],
  });
  store.update((config) => {
    config.allowedUserId = 42;
  });
  assert.equal(store.getBotToken(), "initial");
  assert.equal(store.hasBotToken(), true);
  assert.equal(store.getAllowedUserId(), 42);
  assert.deepEqual(store.getInboundHandlers(), [
    { type: "text", template: "translate" },
    { mime: "audio/*", template: "transcribe {file}" },
  ]);
  assert.deepEqual(store.getAttachmentHandlers(), [
    { mime: "audio/*", template: "transcribe {file}" },
  ]);
  store.setAllowedUserId(43);
  assert.equal(store.getAllowedUserId(), 43);
  await store.persist();
  assert.deepEqual(await readTelegramConfig(configPath), {
    inboundHandlers: [{ type: "text", template: "translate" }],
    attachmentHandlers: [{ mime: "audio/*", template: "transcribe {file}" }],
    profiles: {
      default: { botToken: "initial", allowedUserId: 43 },
    },
    threads: { automaticCleanup: false },
  });
  store.set({ botToken: "next" });
  assert.deepEqual(store.get(), {
    profiles: { default: { botToken: "next" } },
    botToken: "next",
  });
  await store.load();
  assert.deepEqual(store.get(), {
    inboundHandlers: [{ type: "text", template: "translate" }],
    attachmentHandlers: [{ mime: "audio/*", template: "transcribe {file}" }],
    profiles: {
      default: { botToken: "initial", allowedUserId: 43 },
    },
    botToken: "initial",
    allowedUserId: 43,
    threads: { automaticCleanup: false },
  });
});

test("Paired-only admission adopts a peer grant without writing config or losing local settings", async (t) => {
  for (const profileName of ["default", "work"]) {
    const dir = await mkdtemp(join(tmpdir(), "telegram-paired-only-"));
    const configPath = join(dir, "telegram.json");
    const hash = createHash("sha256").update("fixture-token").digest("hex");
    let pendingSettings: Promise<void> | undefined;
    try {
      await writeFile(configPath, JSON.stringify({ profiles: { [profileName]: { botToken: "fixture-token" } }, assistant: { activity: "verbose" } }));
      const store = createTelegramConfigStore({ agentDir: dir, configPath });
      await store.load();
      assert.equal(store.activateProfile(profileName), true);
      const unpaired = await readFile(configPath, "utf8");
      assert.deepEqual(store.withPairedUserAdmission(profileName, hash, 42, () => assert.fail("unpaired publication")), { admitted: false });
      assert.equal(store.getAllowedUserId(), undefined);
      assert.equal(await readFile(configPath, "utf8"), unpaired);
      const peer = createTelegramConfigStore({ agentDir: dir, configPath });
      await peer.load();
      peer.activateProfile(profileName);
      assert.equal(await peer.persistAllowedUserId(42), true);
      const granted = await readFile(configPath, "utf8");
      store.update((value) => { value.assistant = { ...value.assistant, activity: "quiet" }; });
      pendingSettings = store.persist();
      const originalRename = fs.renameSync;
      const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === configPath) assert.fail("paired-only admission wrote config");
        return originalRename(from, to);
      });
      syncBuiltinESMExports();
      try {
        assert.deepEqual(store.withPairedUserAdmission(profileName, hash, 42, () => {
          assert.equal(fs.existsSync(`${configPath}.transaction`), true);
          assert.equal(store.getAllowedUserId(), 42, "Refresh must precede the publication callback");
          assert.equal(store.get().assistant?.activity, "quiet");
          return "published";
        }), { admitted: true, value: "published" });
        assert.deepEqual(store.withPairedUserAdmission(profileName, hash, 43, () => assert.fail("wrong-owner publication")), { admitted: false });
        assert.throws(() => store.withPairedUserAdmission(profileName, hash, 42, () => { throw new Error("append failed"); }), /append failed/);
        assert.equal(store.getAllowedUserId(), 42, "A failed append does not revoke an existing durable grant");
        assert.equal(fs.existsSync(`${configPath}.transaction`), false);
        assert.equal(fs.readFileSync(configPath, "utf8"), granted);
      } finally {
        rename.mock.restore();
        syncBuiltinESMExports();
      }
      store.update((value) => { value.assistant = { ...value.assistant, timeInjection: "always" }; });
      await pendingSettings;
      assert.equal(store.getAllowedUserId(), 42);
      assert.equal(store.get().assistant?.timeInjection, "always");
      await store.persist();
      const persisted = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(persisted.profiles[profileName].allowedUserId, 42);
      assert.equal(persisted.assistant.activity, "quiet");
      assert.equal(persisted.assistant.timeInjection, "always");
    } finally {
      await pendingSettings?.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

for (const profileName of ["default", "work"]) {
  for (const change of ["local-unpair", "disk-revocation"] as const) {
    test(`Queued config adoption preserves ${change} after paired observation (${profileName})`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "telegram-observation-rebase-"));
      const configPath = join(dir, "telegram.json");
      const hash = createHash("sha256").update("fixture-token").digest("hex");
      let pendingSettings: Promise<void> | undefined;
      try {
        await writeFile(configPath, JSON.stringify({ profiles: { [profileName]: { botToken: "fixture-token" } } }));
        const store = createTelegramConfigStore({ agentDir: dir, configPath });
        await store.load();
        store.activateProfile(profileName);
        const peer = createTelegramConfigStore({ agentDir: dir, configPath });
        await peer.load();
        peer.activateProfile(profileName);
        await peer.persistAllowedUserId(42);
        store.update((value) => { value.assistant = { ...value.assistant, activity: "quiet" }; });
        pendingSettings = store.persist();
        assert.deepEqual(store.withPairedUserAdmission(profileName, hash, 42, () => "observed"),
          { admitted: true, value: "observed" });
        if (change === "local-unpair") {
          store.update((value) => { delete value.allowedUserId; });
        } else {
          store.update((value) => { value.assistant = { ...value.assistant, timeInjection: "always" }; });
          const revoked = JSON.parse(fs.readFileSync(configPath, "utf8"));
          delete revoked.profiles[profileName].allowedUserId;
          fs.writeFileSync(configPath, JSON.stringify(revoked));
        }
        await pendingSettings;
        const diskOwner = JSON.parse(await readFile(configPath, "utf8")).profiles[profileName].allowedUserId;
        assert.equal(diskOwner, change === "local-unpair" ? 42 : undefined);
        assert.equal(store.getAllowedUserId(), undefined, "Queued completion must not restore observed authority into the cache");
        assert.equal(store.get().assistant?.activity, "quiet");
        const admit = () => store.withPairedUserAdmission(profileName, hash, 42, () => assert.fail("unpaired publication"));
        if (change === "local-unpair") assert.throws(admit, /local profile authority/);
        else {
          assert.deepEqual(admit(), { admitted: false });
          assert.equal(store.get().assistant?.timeInjection, "always");
        }
        await store.persist();
        assert.equal(JSON.parse(await readFile(configPath, "utf8")).profiles[profileName].allowedUserId, undefined,
          "A later settings save must not recreate a grant");
        assert.equal(store.getAllowedUserId(), undefined);
      } finally {
        await pendingSettings?.catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}

test("Paired-only admission rejects stale or conflicting authority without cache adoption or publication", async () => {
  for (const scenario of ["entry-fence", "commit-fence", "local-profile", "local-token", "local-owner", "local-unpair", "disk-token", "disk-owner", "malformed-owner", "invalid-user"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "telegram-paired-only-denial-"));
    const configPath = join(dir, "telegram.json");
    const hash = createHash("sha256").update("fixture-token").digest("hex");
    try {
      await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
      const store = createTelegramConfigStore({ agentDir: dir, configPath });
      await store.load();
      await writeFile(configPath, JSON.stringify({ profiles: { default: {
        botToken: scenario === "disk-token" ? "rebound" : "fixture-token",
        allowedUserId: scenario === "disk-owner" ? 43 : scenario === "malformed-owner" ? "42" : 42,
      } } }));
      if (scenario === "local-profile") { store.setProfile("other", { botToken: "other" }); store.activateProfile("other"); }
      if (scenario === "local-token") store.update((value) => { value.botToken = "unsaved-token"; });
      if (scenario === "local-owner") store.setAllowedUserId(9);
      if (scenario === "local-unpair") { await store.load(); store.update((value) => { delete value.allowedUserId; }); }
      const before = structuredClone(store.getStoredConfig());
      const bytes = await readFile(configPath, "utf8");
      let checks = 0;
      const attempt = () => store.withPairedUserAdmission("default", hash, scenario === "invalid-user" ? 0 : 42,
        () => assert.fail(`rejected source reached publication: ${scenario}`), () => {
          checks++;
          if (scenario === "entry-fence" || (scenario === "commit-fence" && checks === 2)) throw new Error("fixture stale authority");
        });
      if (scenario === "disk-owner" || scenario === "invalid-user") assert.deepEqual(attempt(), { admitted: false }, scenario);
      else assert.throws(attempt, /authority|local profile/, scenario);
      assert.deepEqual(store.getStoredConfig(), before, scenario);
      assert.equal(await readFile(configPath, "utf8"), bytes, scenario);
      assert.equal(fs.existsSync(`${configPath}.transaction`), false, scenario);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Journal source serialization never blocks pairing observation, sender admission or owner-fenced grant", async (t) => {
  for (const mode of ["observation", "paired", "grant"] as const) {
    await t.test(mode, async () => {
      const dir = await mkdtemp(join(tmpdir(), "telegram-source-contention-"));
      const configPath = join(dir, "telegram.json");
      const startPath = join(dir, "start");
      const blockedPath = join(dir, "blocked");
      const enteredPath = join(dir, "entered");
      const configModule = new URL("../lib/config.ts", import.meta.url).href;
      const locksModule = new URL("../lib/locks.ts", import.meta.url).href;
      const original = JSON.stringify({ profiles: { default: {
        botToken: "fixture-token", ...(mode === "paired" ? { allowedUserId: 42 } : {}),
      } } });
      await writeFile(configPath, original);
      const script = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { createHash } from "node:crypto";
        import { createTelegramConfigStore } from ${JSON.stringify(configModule)};
        import { createTelegramLockRuntime } from ${JSON.stringify(locksModule)};
        const dir = ${JSON.stringify(dir)};
        const configPath = ${JSON.stringify(configPath)};
        const mode = ${JSON.stringify(mode)};
        const store = createTelegramConfigStore({ agentDir: dir, configPath });
        await store.load();
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(${JSON.stringify(startPath)})) {
          if (Date.now() >= deadline) throw new Error("start barrier timed out");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
        const exists = fs.existsSync;
        fs.existsSync = (path) => {
          const present = exists(path);
          // The real guard refuses publication when this acquisition check returns true.
          if (path === configPath + ".transaction" && present) {
            fs.writeFileSync(${JSON.stringify(blockedPath)}, "contended acquisition");
          }
          return present;
        };
        syncBuiltinESMExports();
        const hash = createHash("sha256").update("fixture-token").digest("hex");
        const entered = () => { fs.writeFileSync(${JSON.stringify(enteredPath)}, "entered"); return "entered"; };
        let result;
        if (mode === "observation") result = store.withPairingAdmission("default", hash, entered);
        else if (mode === "paired") result = store.withPairedUserAdmission("default", hash, 42, entered);
        else {
          const owner = createTelegramLockRuntime({ locksPath: dir + "/owners.json", instanceId: "source-grant-child" });
          if (!owner.acquire({ cwd: "/fixture" }).ok) throw new Error("fixture owner unavailable");
          try { result = await store.persistAllowedUserId(42, undefined, owner.commitIfOwned); entered(); }
          finally { owner.release(); }
        }
        process.stdout.write(JSON.stringify(result));
      `;
      const child = execFileAsync(process.execPath,
        ["--experimental-strip-types", "--input-type=module", "--eval", script], { timeout: 15_000 });
      try {
        // Config authority is a separate outer lock: holding journal serialization never delays it.
        createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"))(() => {
          fs.writeFileSync(startPath, "start");
          const deadline = Date.now() + 8000;
          while (!fs.existsSync(enteredPath)) {
            if (Date.now() >= deadline) throw new Error("admission did not complete while journal serialization was held");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
          }
          assert.equal(fs.existsSync(blockedPath), false);
        });
        const result = JSON.parse((await child).stdout);
        assert.deepEqual(result, mode === "paired" ? { admitted: true, value: "entered" } : mode === "grant" ? true : "entered");
        assert.equal(fs.existsSync(enteredPath), true);
        assert.equal(fs.existsSync(`${configPath}.transaction`), false);
        assert.equal(fs.existsSync(join(dir, "owners.json.transaction")), false);
        if (mode === "grant") assert.equal(JSON.parse(await readFile(configPath, "utf8")).profiles.default.allowedUserId, 42);
        else assert.equal(await readFile(configPath, "utf8"), original);
      } finally {
        await child.catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("Pairing admission observes exact persisted identity under the config transaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-pair-observation-"));
  const configPath = join(dir, "telegram.json");
  const tokenSha256 = createHash("sha256").update("fixture-token").digest("hex");
  try {
    await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
    const store = createTelegramConfigStore({ agentDir: dir, configPath });
    await store.load();
    const classifications: boolean[] = [];
    const observe = () => store.withPairingAdmission("default", tokenSha256, (excluded) => {
      assert.equal(fs.existsSync(`${configPath}.transaction`), true);
      classifications.push(excluded);
      return "synchronous-result";
    });
    const grant = store.persistAllowedUserId(42);
    assert.equal(observe(), "synchronous-result");
    assert.equal(store.getAllowedUserId(), undefined);
    await grant;
    observe();
    assert.deepEqual(classifications, [true, false]);
    assert.equal(fs.existsSync(`${configPath}.transaction`), false);
    const original = await readFile(configPath, "utf8");
    for (const [profile, hash] of [["missing", tokenSha256], ["default", "b".repeat(64)], ["../work", tokenSha256]]) {
      assert.throws(() => store.withPairingAdmission(profile!, hash!, () => assert.fail("invalid identity reached publication")), /pairing admission/);
    }
    assert.throws(() => store.withPairingAdmission("default", tokenSha256, () => { throw new Error("append failed"); }), /append failed/);
    assert.equal(fs.existsSync(`${configPath}.transaction`), false);
    assert.equal(await readFile(configPath, "utf8"), original);
    await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
    observe();
    assert.deepEqual(classifications, [true, false, true], "Admission must not trust the cached paired owner");
    await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token", allowedUserId: "unknown" } } }));
    assert.throws(observe, /authority is unavailable or changed/);
    assert.equal(classifications.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pairing owner guard encloses the queued synchronous config commit and rejects a replaced owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-pair-owner-commit-"));
  const configPath = join(dir, "telegram.json");
  const locksPath = join(dir, "owners.json");
  const originalRename = fs.renameSync;
  let configRenames = 0;
  const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === configPath) {
      configRenames++;
      assert.equal(fs.existsSync(`${locksPath}.transaction`), true, "Owner transaction must enclose rename");
      assert.equal(fs.existsSync(`${configPath}.transaction`), true, "Config transaction must enclose rename");
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
    const store = createTelegramConfigStore({ agentDir: dir, configPath });
    await store.load();
    const first = createTelegramLockRuntime({ locksPath, instanceId: "first" });
    const acquired = first.acquire({ cwd: "/fixture" });
    assert.equal(acquired.ok, true);
    let callReturned = false;
    const pending = store.persistAllowedUserId(42, undefined, (commit) => {
      assert.equal(callReturned, true, "Do not acquire owner authority while waiting for the persistence queue");
      return first.commitIfOwned(commit);
    });
    callReturned = true;
    const replacement = createTelegramLockRuntime({ locksPath, instanceId: "replacement" });
    assert.equal(replacement.acquire({ cwd: "/fixture" }, {
      force: true, expectedOwner: acquired.ok ? acquired.lock : undefined,
    }).ok, true);
    await assert.rejects(pending, /lost transport ownership/);
    assert.equal(store.getAllowedUserId(), undefined);
    assert.equal(configRenames, 0);
    assert.equal(await store.persistAllowedUserId(42, undefined, replacement.commitIfOwned), true);
    assert.equal(configRenames, 1);
    assert.equal(store.getAllowedUserId(), 42);
    assert.equal(fs.existsSync(`${locksPath}.transaction`), false);
    assert.equal(fs.existsSync(`${configPath}.transaction`), false);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pairing publication failure never grants in-memory authority and retry publishes first", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-pair-publication-"));
  const configPath = join(dir, "telegram.json");
  const renameSync = fs.renameSync;
  let fail = true;
  const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === configPath && fail) throw new Error("injected pairing publication failure");
    return renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    await writeFile(configPath, JSON.stringify({ profiles: { default: { botToken: "fixture-token" } } }));
    const store = createTelegramConfigStore({ agentDir: dir, configPath });
    await store.load();
    const original = await readFile(configPath, "utf8");
    let statuses = 0;
    const runtime = createTelegramUserPairingRuntime({ getAllowedUserId: store.getAllowedUserId,
      persistAllowedUserId: store.persistAllowedUserId, updateStatus() { statuses++; } });
    const rejected = runtime.pairIfNeeded(42, {});
    assert.equal(store.getAllowedUserId(), undefined);
    await assert.rejects(rejected, /pairing publication failure/);
    assert.equal(store.getAllowedUserId(), undefined);
    assert.equal(await readFile(configPath, "utf8"), original);
    assert.equal(statuses, 0);
    fail = false;
    assert.equal(await runtime.pairIfNeeded(42, {}), true);
    assert.equal(store.getAllowedUserId(), 42);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).profiles.default.allowedUserId, 42);
    assert.equal(statuses, 1);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pairing compares the disk owner atomically and preserves unrelated local edits and profiles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-pair-owner-"));
  const configPath = join(dir, "telegram.json");
  try {
    await writeFile(configPath, JSON.stringify({ profiles: {
      default: { botToken: "fixture-default" }, work: { botToken: "fixture-work" },
    } }));
    const first = createTelegramConfigStore({ agentDir: dir, configPath });
    const second = createTelegramConfigStore({ agentDir: dir, configPath });
    await first.load();
    await second.load();
    second.update((config) => { config.assistant = { activity: "quiet" }; });
    assert.deepEqual(await Promise.all([first.persistAllowedUserId(42), second.persistAllowedUserId(43)]), [true, false]);
    assert.equal(second.getAllowedUserId(), 42);
    assert.equal(second.get().assistant?.activity, "quiet");
    await second.persist();
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).profiles.default.allowedUserId, 42);
    second.activateProfile("work");
    assert.equal(second.getAllowedUserId(), undefined);
    assert.equal(await second.persistAllowedUserId(43), true);
    const saved = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(saved.profiles.default.allowedUserId, 42);
    assert.equal(saved.profiles.work.allowedUserId, 43);
    assert.equal(saved.assistant.activity, "quiet");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pairing rejects stale execution, switched profiles, and changed disk bot identity before publication", async () => {
  for (const scenario of ["stale-entry", "stale-commit", "profile-switch", "profile-cycle", "token-rebind"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "telegram-pair-fence-"));
    const configPath = join(dir, "telegram.json");
    try {
      const initial = { profiles: { default: { botToken: "fixture-default" }, work: { botToken: "fixture-work" } } };
      await writeFile(configPath, JSON.stringify(initial));
      const store = createTelegramConfigStore({ agentDir: dir, configPath });
      await store.load();
      let guards = 0;
      const pending = store.persistAllowedUserId(42, () => {
        guards++;
        if ((scenario === "stale-entry" && guards === 1) || (scenario === "stale-commit" && guards === 2)) {
          throw new Error("stale execution");
        }
      });
      if (scenario === "profile-switch" || scenario === "profile-cycle") store.activateProfile("work");
      if (scenario === "profile-cycle") store.activateProfile(undefined);
      if (scenario === "token-rebind") {
        initial.profiles.default.botToken = "fixture-replacement";
        fs.writeFileSync(configPath, JSON.stringify(initial));
      }
      await assert.rejects(pending, scenario.startsWith("stale") ? /stale execution/ :
        scenario === "token-rebind" ? /pairing admission authority is unavailable or changed/ : /pairing lost its originating profile authority/);
      assert.equal(store.getAllowedUserId(), undefined);
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), initial);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Telegram config helpers classify authorization state for pair, allow, and deny", () => {
  assert.deepEqual(getTelegramAuthorizationState(10), {
    kind: "pair",
    userId: 10,
  });
  assert.deepEqual(getTelegramAuthorizationState(10, 10), { kind: "allow" });
  assert.deepEqual(getTelegramAuthorizationState(10, 11), { kind: "deny" });
});

test("Telegram config helpers pair only when no user is configured", async () => {
  const events: string[] = [];
  let allowedUserId: number | undefined;
  assert.equal(
    await pairTelegramUserIfNeeded(10, {
      allowedUserId,
      ctx: "ctx",
      persistAllowedUserId: async (userId) => {
        events.push(`persist:${userId}`);
        allowedUserId = userId;
        return true;
      },
      updateStatus: (ctx) => {
        events.push(`status:${ctx}`);
      },
    }),
    true,
  );
  assert.equal(
    await pairTelegramUserIfNeeded(11, {
      allowedUserId,
      ctx: "ctx",
      persistAllowedUserId: async () => {
        events.push("unexpected:persist");
        return false;
      },
      updateStatus: () => {
        events.push("unexpected:status");
      },
    }),
    false,
  );
  assert.equal(allowedUserId, 10);
  assert.deepEqual(events, ["persist:10", "status:ctx"]);
});

test("Telegram config pairing rechecks execution authority around persistence", async () => {
  let current = false;
  let persisted = 0;
  await assert.rejects(
    pairTelegramUserIfNeeded(10, {
      ctx: "ctx",
      persistAllowedUserId: async () => {
        persisted += 1;
        return true;
      },
      updateStatus: () => {},
      assertExecutionCurrent() {
        if (!current) throw new DOMException("Aborted", "AbortError");
      },
    }),
    /Abort/u,
  );
  assert.equal(persisted, 0);
});

test("Telegram config pairing swallows only stale context status errors", async () => {
  await assert.doesNotReject(() =>
    pairTelegramUserIfNeeded(10, {
      ctx: "ctx",
      persistAllowedUserId: async () => true,
      updateStatus: () => {
        throw new Error("ctx is stale after session replacement");
      },
    }),
  );
  await assert.rejects(
    () =>
      pairTelegramUserIfNeeded(10, {
        ctx: "ctx",
        persistAllowedUserId: async () => true,
        updateStatus: () => {
          throw new Error("status broke");
        },
      }),
    /status broke/,
  );
});

test("Telegram config pairing runtime binds config and status ports", async () => {
  const events: string[] = [];
  let allowedUserId: number | undefined;
  const runtime = createTelegramUserPairingRuntime({
    getAllowedUserId: () => allowedUserId,
    persistAllowedUserId: async (userId) => {
      events.push(`persist:${userId}`);
      allowedUserId = userId;
      return true;
    },
    updateStatus: (ctx: string) => {
      events.push(`status:${ctx}`);
    },
  });
  assert.equal(await runtime.pairIfNeeded(7, "ctx"), true);
  assert.equal(await runtime.pairIfNeeded(7, "ctx"), true);
  assert.equal(await runtime.pairIfNeeded(8, "ctx"), false);
  assert.deepEqual(events, ["persist:7", "status:ctx"]);
});

test("Bot token input prefers stored config over env vars", () => {
  const value = getTelegramBotTokenInputDefault(
    {
      TELEGRAM_KEY: "key-last",
      TELEGRAM_TOKEN: "token-third",
      TELEGRAM_BOT_KEY: "key-second",
      TELEGRAM_BOT_TOKEN: "token-first",
    },
    "stored-token",
  );
  assert.equal(value, "stored-token");
});

test("Bot token input prefers the first configured Telegram env var when no config exists", () => {
  const value = getTelegramBotTokenInputDefault({
    TELEGRAM_KEY: "key-last",
    TELEGRAM_TOKEN: "token-third",
    TELEGRAM_BOT_KEY: "key-second",
    TELEGRAM_BOT_TOKEN: "token-first",
  });
  assert.equal(value, "$TELEGRAM_BOT_TOKEN");
});

test("Bot token prompt uses the editor when a real prefill exists", () => {
  const prompt = getTelegramBotTokenPromptSpec({
    TELEGRAM_BOT_TOKEN: "token-first",
  });
  assert.deepEqual(prompt, {
    method: "editor",
    value: "$TELEGRAM_BOT_TOKEN",
  });
});

test("Bot token prompt shows stored config before env values", () => {
  const prompt = getTelegramBotTokenPromptSpec(
    {
      TELEGRAM_BOT_TOKEN: "token-first",
    },
    "stored-token",
  );
  assert.deepEqual(prompt, {
    method: "editor",
    value: "stored-token",
  });
});

test("Bot token input skips blank env vars and falls back to config", () => {
  const value = getTelegramBotTokenInputDefault(
    {
      TELEGRAM_BOT_TOKEN: "   ",
      TELEGRAM_BOT_KEY: "",
      TELEGRAM_TOKEN: "  ",
    },
    "stored-token",
  );
  assert.equal(value, "stored-token");
});

test("Bot token input falls back to placeholder when no value exists", () => {
  const value = getTelegramBotTokenInputDefault({});
  assert.equal(value, "123456:ABCDEF...");
});

test("Bot token prompt uses placeholder input when no prefill exists", () => {
  const prompt = getTelegramBotTokenPromptSpec({});
  assert.deepEqual(prompt, {
    method: "input",
    value: "123456:ABCDEF...",
  });
});

test("Setup runtime prompts, validates token, persists config, and starts polling", async () => {
  const events: string[] = [];
  const nextConfig = await runTelegramSetup({
    hasUI: true,
    env: { TELEGRAM_BOT_TOKEN: "env-token" },
    config: { allowedUserId: 7 },
    promptInput: async () => {
      events.push("input");
      return undefined;
    },
    promptEditor: async (label, value) => {
      events.push(`editor:${label}:${value}`);
      return "new-token";
    },
    getMe: async (botToken) => {
      events.push(`getMe:${botToken}`);
      return { ok: true, result: { id: 42, username: "demo_bot" } };
    },
    persistConfig: async (config) => {
      events.push(`persist:${config.botToken}:${config.botUsername}`);
    },
    notify: (message, level) => {
      events.push(`notify:${level}:${message}`);
    },
    startPolling: async () => {
      events.push("poll");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  assert.deepEqual(nextConfig, {
    status: "success",
    config: {
      allowedUserId: 7,
      botToken: "new-token",
      botId: 42,
      botUsername: "demo_bot",
    },
  });
  assert.deepEqual(events, [
    "editor:Telegram bot token:$TELEGRAM_BOT_TOKEN",
    "getMe:new-token",
    "persist:new-token:demo_bot",
    "notify:info:Telegram bot connected: @demo_bot",
    "notify:info:Send /start to your bot in Telegram to pair this extension with your account.",
    "poll",
    "status",
  ]);
});

test("Setup runtime reports invalid tokens without persisting", async () => {
  const events: string[] = [];
  const nextConfig = await runTelegramSetup({
    hasUI: true,
    env: {},
    config: {},
    promptInput: async () => "bad-token",
    promptEditor: async () => undefined,
    getMe: async () => ({ ok: false, description: "nope" }),
    persistConfig: async () => {
      events.push("persist");
    },
    notify: (message, level) => {
      events.push(`notify:${level}:${message}`);
    },
    startPolling: async () => {
      events.push("poll");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  assert.deepEqual(nextConfig, { status: "validation-failed" });
  assert.deepEqual(events, ["notify:error:nope"]);
});

test("Setup prompt runtime guards concurrent setup and stores successful config", async () => {
  const events: string[] = [];
  let config: TelegramConfig = { allowedUserId: 7 };
  let inProgress = false;
  const promptForConfig = createTelegramSetupPromptRuntime({
    env: { TELEGRAM_BOT_TOKEN: "env-token" },
    getConfig: () => config,
    setConfig: (nextConfig) => {
      config = nextConfig;
      events.push(`set:${nextConfig.botUsername}`);
    },
    setupGuard: {
      start: () => {
        events.push("start");
        if (inProgress) return false;
        inProgress = true;
        return true;
      },
      finish: () => {
        events.push("finish");
        inProgress = false;
      },
    },
    getMe: async (botToken) => {
      events.push(`getMe:${botToken}`);
      return { ok: true, result: { id: 42, username: "demo_bot" } };
    },
    persistConfig: async (nextConfig) => {
      events.push(`persist:${nextConfig.botToken}`);
    },
    startPolling: async () => {
      events.push("poll");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  await promptForConfig({
    hasUI: true,
    ui: {
      input: async () => undefined,
      editor: async (_label, value) => {
        events.push(`editor:${value}`);
        return "new-token";
      },
      notify: (message, level) => {
        events.push(`notify:${level}:${message}`);
      },
    },
  });
  inProgress = true;
  await promptForConfig({
    hasUI: true,
    ui: {
      input: async () => {
        events.push("blocked-input");
        return undefined;
      },
      editor: async () => {
        events.push("blocked-editor");
        return undefined;
      },
      notify: () => {
        events.push("blocked-notify");
      },
    },
  });
  assert.deepEqual(config, {
    allowedUserId: 7,
    botToken: "new-token",
    botId: 42,
    botUsername: "demo_bot",
  });
  assert.deepEqual(events, [
    "start",
    "editor:$TELEGRAM_BOT_TOKEN",
    "getMe:new-token",
    "set:demo_bot",
    "persist:new-token",
    "notify:info:Telegram bot connected: @demo_bot",
    "notify:info:Send /start to your bot in Telegram to pair this extension with your account.",
    "poll",
    "status",
    "finish",
    "start",
  ]);
});

test("Profile-token inspection preserves active identity and uses the store environment", () => {
  const env: NodeJS.ProcessEnv = { DEFAULT_TEST_TOKEN: "123:default", WORK_TEST_TOKEN: "123:work" };
  const store = createTelegramConfigStore({ env, initialConfig: { profiles: {
    default: { botToken: "$DEFAULT_TEST_TOKEN" }, work: { botToken: "${WORK_TEST_TOKEN}" }, missing: { botToken: "$ABSENT_TEST_TOKEN" },
  } } });
  assert.equal(store.activateProfile("work"), true);
  const original = store.getStoredConfig();
  assert.equal(store.getBotToken(), "123:work");
  assert.equal(store.getBotToken("default"), "123:default");
  assert.equal(store.getBotToken("work"), "123:work");
  assert.equal(store.getBotToken("missing"), undefined);
  assert.equal(store.getBotToken("unknown"), undefined);
  delete env.WORK_TEST_TOKEN;
  assert.equal(store.getBotToken("work"), undefined);
  assert.equal(store.getActiveProfileName(), "work");
  assert.equal(store.getStoredConfig(), original, "Inspection never activates or rewrites a profile");
});

test("Stored token references resolve from the configured environment", () => {
  assert.equal(resolveTelegramBotToken(undefined), undefined);
  assert.equal(resolveTelegramBotToken("  "), undefined);
  assert.equal(resolveTelegramBotToken("123:abc", {}), "123:abc");
  assert.equal(
    resolveTelegramBotToken("$WORK_BOT_TOKEN", { WORK_BOT_TOKEN: " 456:def " }),
    "456:def",
  );
  assert.equal(
    resolveTelegramBotToken("${WORK_BOT_TOKEN}", { WORK_BOT_TOKEN: "456:def" }),
    "456:def",
  );
  assert.equal(resolveTelegramBotToken("$MISSING_BOT_TOKEN", {}), undefined);
  assert.equal(resolveTelegramBotToken("$not-a-valid-name", {}), undefined);

  const store = createTelegramConfigStore({
    initialConfig: legacyConfig({ botToken: "$WORK_BOT_TOKEN" }),
    env: { WORK_BOT_TOKEN: "456:def" },
  });
  assert.equal(store.getBotToken(), "456:def");
  assert.equal(store.hasBotToken(), true);
  assert.equal(store.getBotTokenDiagnostic(), undefined);
  assert.equal(
    store.get().botToken,
    "$WORK_BOT_TOKEN",
    "The effective config retains the reference",
  );
});

test("Unresolved and malformed token references fail closed with a redacted diagnostic", () => {
  const missing = createTelegramConfigStore({
    initialConfig: legacyConfig({ botToken: "$MISSING_BOT_TOKEN" }),
    env: {},
  });
  assert.equal(missing.hasBotToken(), false);
  assert.equal(missing.getBotToken(), undefined);
  assert.equal(
    missing.getBotTokenDiagnostic(),
    "Telegram bot token environment variable MISSING_BOT_TOKEN is not set.",
  );
  assert.equal(
    getTelegramBotTokenDiagnostic("$MISSING_BOT_TOKEN", {}),
    "Telegram bot token environment variable MISSING_BOT_TOKEN is not set.",
  );

  const malformed = createTelegramConfigStore({
    initialConfig: legacyConfig({ botToken: "$not-a-valid-name" }),
    env: { "not-a-valid-name": "secret-value" },
  });
  assert.equal(malformed.hasBotToken(), false);
  assert.match(malformed.getBotTokenDiagnostic() ?? "", /malformed/);
  assert.doesNotMatch(
    malformed.getBotTokenDiagnostic() ?? "",
    /secret-value/,
  );
});

test("Token references persist and reload per named profile without copying secrets", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-token-ref-"));
  const configPath = join(agentDir, "telegram.json");
  const env = {
    DEFAULT_BOT_TOKEN: "123:abc",
    WORK_BOT_TOKEN: "456:def",
  };
  try {
    const store = createTelegramConfigStore({
      agentDir,
      configPath,
      env,
      initialConfig: legacyConfig({
        botToken: "$DEFAULT_BOT_TOKEN",
        profiles: { work: { botToken: "${WORK_BOT_TOKEN}" } },
      }),
    });
    await store.persist();
    const raw = await readFile(configPath, "utf8");
    assert.doesNotMatch(raw, /123:abc/);
    assert.doesNotMatch(raw, /456:def/);
    assert.match(raw, /\$DEFAULT_BOT_TOKEN/);
    assert.match(raw, /\$\{WORK_BOT_TOKEN\}/);

    const reloaded = createTelegramConfigStore({ agentDir, configPath, env });
    await reloaded.load();
    assert.equal(reloaded.getBotToken(), "123:abc");
    assert.equal(reloaded.activateProfile("work"), true);
    assert.equal(reloaded.getBotToken(), "456:def");
    assert.equal(reloaded.getBotTokenDiagnostic(), undefined);
    assert.deepEqual(await readTelegramConfig(configPath), {
      profiles: {
        default: { botToken: "$DEFAULT_BOT_TOKEN" },
        work: { botToken: "${WORK_BOT_TOKEN}" },
      },
      threads: { automaticCleanup: false },
    });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Pairing admission hashes the resolved token reference", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-token-ref-pairing-"));
  const configPath = join(agentDir, "telegram.json");
  try {
    const store = createTelegramConfigStore({
      agentDir,
      configPath,
      env: { PAIR_BOT_TOKEN: "123:pairing" },
      initialConfig: legacyConfig({ botToken: "$PAIR_BOT_TOKEN" }),
    });
    await store.persist();
    const resolvedSha256 = createHash("sha256")
      .update("123:pairing")
      .digest("hex");
    const rawSha256 = createHash("sha256")
      .update("$PAIR_BOT_TOKEN")
      .digest("hex");
    assert.equal(
      store.withPairingAdmission("default", resolvedSha256, (excluded) => excluded),
      true,
    );
    assert.throws(
      () =>
        store.withPairingAdmission("default", rawSha256, (excluded) => excluded),
      /pairing admission authority is unavailable or changed/,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Profile access normalization stays profile-scoped and drops invalid entries fail-closed", () => {
  const normalized = normalizeTelegramProfileAccessConfig({
    allowUsers: [
      { userId: 10, label: "  @alice  ", scope: "guest", addedAtMs: 100 },
      { userId: 10, label: "duplicate", scope: "groups", addedAtMs: 200 },
      { userId: 20, scope: "all", addedAtMs: 300 },
      { userId: -5, addedAtMs: 400 },
      { userId: 0, addedAtMs: 500 },
      { userId: 30, scope: "bogus" as never, addedAtMs: 600 },
    ],
    denyUsers: [
      { userId: 99, label: "  spammer ", addedAtMs: 700 },
      { userId: 99, label: "dup", addedAtMs: 800, updatedAtMs: 801, scope: "bogus" },
      { userId: -1, addedAtMs: 900 },
    ],
    groups: [
      {
        chatId: -1001234567890,
        label: "  Core Team ",
        enabled: true,
        members: "all-except-denied",
        history: { enabled: true, maxMessages: 256, maxAgeMs: 120_000, maxBytes: 65_536 },
      },
      { chatId: 12345, enabled: true, members: "allowlist" },
      { chatId: -1001234567890, enabled: false, members: "allowlist" },
    ],
    allowedUserTools: ["read", "read", "  grep  ", ""],
  });
  assert.deepEqual(normalized, {
    allowUsers: [
      { userId: 10, label: "duplicate", scope: "groups", addedAtMs: 200 },
      { userId: 20, addedAtMs: 300 },
    ],
    denyUsers: [{ userId: 99, label: "dup", addedAtMs: 800, updatedAtMs: 801 }],
    groups: [{ chatId: -1001234567890, enabled: false }],
    allowedUserTools: ["read", "grep"],
  });
  const preservedHistory = normalizeTelegramProfileAccessConfig({
    groups: [
      {
        chatId: -1001234567890,
        label: "  Core Team ",
        enabled: true,
        members: "all-except-denied",
        history: { enabled: true, maxMessages: 256, maxAgeMs: 120_000, maxBytes: 65_536 },
      },
    ],
  });
  assert.deepEqual(preservedHistory, {
    groups: [
      {
        chatId: -1001234567890,
        label: "Core Team",
        enabled: true,
        members: "all-except-denied",
        history: { enabled: true, maxMessages: 256, maxAgeMs: 120_000, maxBytes: 65_536 },
      },
    ],
  });
  assert.equal(normalizeTelegramProfileAccessConfig({ allowUsers: [], denyUsers: [], groups: [] }), undefined);
});

test("Sender access evaluator enforces owner, fail-closed denyUsers, scopes, and opt-in groups", () => {
  const access = {
    allowUsers: [
      { userId: 10, scope: "all" as const, addedAtMs: 1 },
      { userId: 11, scope: "guest" as const, addedAtMs: 1 },
      { userId: 12, scope: "groups" as const, addedAtMs: 1 },
      { userId: 99, scope: "all" as const, addedAtMs: 1 },
    ],
    denyUsers: [{ userId: 99, addedAtMs: 2 }],
    groups: [
      { chatId: -1001, enabled: true, members: "allowlist" as const },
      { chatId: -1002, enabled: true, members: "all-except-denied" as const },
      { chatId: -1003, enabled: false, members: "all-except-denied" as const },
    ],
  };
  const cases: Array<{
    name: string;
    surface: "private" | "guest" | "group";
    userId: number;
    chatId?: number;
    expected:
      | { kind: "allow"; role: "owner" | "allowed" }
      | { kind: "pair" }
      | { kind: "deny"; reason: string; silent: boolean };
  }> = [
    { name: "owner in private", surface: "private", userId: 7, chatId: 7, expected: { kind: "allow", role: "owner" } },
    { name: "allowed user rejected in private DM", surface: "private", userId: 10, chatId: 10, expected: { kind: "deny", reason: "private-owner-only", silent: false } },
    { name: "owner in guest", surface: "guest", userId: 7, expected: { kind: "allow", role: "owner" } },
    { name: "allowed(all) in guest", surface: "guest", userId: 10, expected: { kind: "allow", role: "allowed" } },
    { name: "allowed(guest) in guest", surface: "guest", userId: 11, expected: { kind: "allow", role: "allowed" } },
    { name: "allowed(groups) denied in guest", surface: "guest", userId: 12, expected: { kind: "deny", reason: "not-allowlisted", silent: false } },
    { name: "denied beats allowUsers in guest", surface: "guest", userId: 99, expected: { kind: "deny", reason: "denied-user", silent: false } },
    { name: "owner in disabled group allowed for management", surface: "group", userId: 7, chatId: -1003, expected: { kind: "allow", role: "owner" } },
    { name: "allowed(all) in allowlist group", surface: "group", userId: 10, chatId: -1001, expected: { kind: "allow", role: "allowed" } },
    { name: "allowed(groups) in allowlist group", surface: "group", userId: 12, chatId: -1001, expected: { kind: "allow", role: "allowed" } },
    { name: "allowed(guest) silently ignored in allowlist group", surface: "group", userId: 11, chatId: -1001, expected: { kind: "deny", reason: "not-allowlisted", silent: true } },
    { name: "stranger allowed in all-except-denied group", surface: "group", userId: 555, chatId: -1002, expected: { kind: "allow", role: "allowed" } },
    { name: "denied beats all-except-denied group silently", surface: "group", userId: 99, chatId: -1002, expected: { kind: "deny", reason: "denied-user", silent: true } },
    { name: "stranger silently ignored in disabled group", surface: "group", userId: 10, chatId: -1003, expected: { kind: "deny", reason: "group-not-enabled", silent: true } },
    { name: "stranger silently ignored in unknown group", surface: "group", userId: 10, chatId: -9999, expected: { kind: "deny", reason: "group-not-enabled", silent: true } },
  ];
  for (const row of cases) {
    const actual = evaluateTelegramSenderAccess({
      surface: row.surface,
      userId: row.userId,
      chatId: row.chatId,
      allowedUserId: 7,
      access: { ...access, groups: access.groups.filter(group => group.chatId === row.chatId) },
    });
    assert.deepEqual(actual, row.expected, row.name);
  }
});

test("Transactional profile access controls mutate profiles.<name>.access atomically and reconcile opt-in groups", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-access-store-"));
  const configPath = join(agentDir, "telegram.json");
  try {
    await writeTelegramConfig(agentDir, configPath, {
      profiles: {
        default: { botToken: "123:owner", allowedUserId: 7 },
        other: { botToken: "456:other", allowedUserId: 8 },
      },
      groupReplies: [{ profile: "default", chatId: -1009 }],
      groupMessages: [{ profile: "default", chatId: -1008 }],
    });
    const store = createTelegramConfigStore({ agentDir, configPath });
    await store.load();
    const controls = createTelegramConfigControls(store);

    const selfAllow = await controls.allowAccessUser({ userId: 7 });
    assert.equal(selfAllow.ok, false);
    assert.equal(selfAllow.reason, "is-owner");
    const selfBlock = await controls.blockAccessUser({ userId: 7 });
    assert.equal(selfBlock.ok, false);
    assert.equal(selfBlock.reason, "is-owner");
    const selfRevoke = await controls.revokeAccessUser(7);
    assert.equal(selfRevoke.ok, false);
    assert.equal(selfRevoke.reason, "is-owner");

    const allowed = await controls.allowAccessUser({ userId: 42, label: "@bob", scope: "groups" });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.changed, true);

    const blocked = await controls.blockAccessUser({ userId: 42, label: "@bob" });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.access.allowUsers, undefined, "Blocking removes any allowlist entry atomically");
    assert.equal(blocked.access.denyUsers?.[0]?.userId, 42);

    const blockedAllow = await controls.allowAccessUser({ userId: 42 });
    assert.equal(blockedAllow.ok, false);
    assert.equal(blockedAllow.reason, "user-blocked");

    const unblocked = await controls.unblockAccessUser(42);
    assert.equal(unblocked.ok, true);
    assert.equal(unblocked.access.denyUsers, undefined);

    const groupOn = await controls.setAccessGroupEnabled({
      chatId: -1001,
      label: "Team",
      enabled: true,
      members: "all-except-denied",
    });
    assert.equal(groupOn.ok, true);
    assert.deepEqual(
      listTelegramOptInGroupIds(store.get()),
      [-1009, -1008, -1001],
      "Opt-in groups reconcile profile access.groups with legacy groupReplies/groupMessages destinations",
    );

    const persisted = await readTelegramConfig(configPath);
    assert.equal(persisted?.access, undefined, "Access lists stay profile-scoped, never written to root");
    assert.equal(persisted?.profiles?.default?.access?.groups?.[0]?.chatId, -1001);
    assert.equal(persisted?.profiles?.other?.access, undefined, "Sibling profiles remain untouched");

    const groupOff = await controls.setAccessGroupEnabled({ chatId: -1001, enabled: false });
    assert.equal(groupOff.ok, true);
    assert.deepEqual(listTelegramOptInGroupIds(store.get()), [-1009, -1008]);

    // Explicitly disabling a legacy destination in access.groups overrides it fail-closed.
    const overrideOff = await controls.setAccessGroupEnabled({ chatId: -1009, enabled: false });
    assert.equal(overrideOff.ok, true);
    assert.deepEqual(listTelegramOptInGroupIds(store.get()), [-1008]);

    // Auto-enabling a group via allowAccessUser and auto-disabling allowlist groups when last user is revoked
    const autoAllow1 = await controls.allowAccessUser({
      userId: 50,
      label: "@carol",
      autoEnableGroup: { chatId: -1005, label: "Squad" },
    });
    assert.equal(autoAllow1.ok, true);
    assert.equal(autoAllow1.groupAutoEnabled, true);
    assert.equal(autoAllow1.access.groups?.find((g) => g.chatId === -1005)?.enabled, true);

    const autoAllow2 = await controls.allowAccessUser({
      userId: 51,
      label: "@dave",
      autoEnableGroup: { chatId: -1005, label: "Squad" },
    });
    assert.equal(autoAllow2.ok, true);
    assert.equal(autoAllow2.groupAutoEnabled, undefined, "Already-enabled group is not marked newly auto-enabled");

    // Revoking Carol keeps Squad enabled because Dave is still allowed
    const revokeCarol = await controls.revokeAccessUser(50);
    assert.equal(revokeCarol.ok, true);
    assert.equal(revokeCarol.autoDisabledGroupIds, undefined);
    assert.equal(revokeCarol.access.groups?.find((g) => g.chatId === -1005)?.enabled, true);

    // Revoking the last group-eligible user auto-disables allowlist Squad.
    const revokeDave = await controls.revokeAccessUser(51);
    assert.equal(revokeDave.ok, true);
    assert.deepEqual(revokeDave.autoDisabledGroupIds, [-1005]);
    assert.equal(revokeDave.access.groups?.find((g) => g.chatId === -1005)?.enabled, false);
    await controls.setAccessGroupEnabled({ chatId: -1006, enabled: true, members: "all-except-denied" });
    await controls.allowAccessUser({ userId: 52, scope: "groups" });
    const emptied = await controls.revokeAccessUser(52);
    assert.ok(emptied.ok);
    assert.equal(emptied.access.groups?.find(g => g.chatId === -1006)?.enabled, true);
    const revision = emptied.access.groups?.find(g => g.chatId === -1006)?.updatedAtMs;
    assert.ok(revision);
    const disable = { chatId: -1006, enabled: false, expectedRevision: revision };
    assert.equal((await controls.setAccessGroupEnabled(disable)).ok, true);
    await controls.allowAccessUser({ userId: 52, scope: "groups", autoEnableGroup: { chatId: -1006 } });
    assert.equal((await controls.setAccessGroupEnabled(disable)).ok, false);
    await controls.allowAccessUser({ userId: 52 });
    await store.load();
    const policy = controls.getProfileAccess();
    assert.equal(policy.allowUsers?.find(u => u.userId === 52)?.scope, "groups");
    const restored = policy.groups?.find(g => g.chatId === -1006);
    assert.ok(restored?.enabled);
    assert.equal(restored.members ?? "allowlist", "allowlist");
    const created = policy.allowUsers?.find(u => u.userId === 52)?.addedAtMs;
    assert.ok(created);
    await controls.allowAccessUser({ userId: 52, scope: "guest" });
    await store.load();
    const revised = controls.getProfileAccess().allowUsers?.find(u => u.userId === 52);
    assert.equal(revised?.addedAtMs, created);
    assert.ok(revised?.updatedAtMs && revised.updatedAtMs > created);
    assert.equal((await controls.revokeAccessUser(52, undefined, created)).ok, false);
    const repeatedGrant = await controls.allowAccessUser({ userId: 52 });
    assert.ok(repeatedGrant.ok);
    assert.equal(repeatedGrant.changed, false);
    assert.equal((await controls.revokeAccessUser(52, undefined, revised.updatedAtMs)).ok, true);
    const firstBlock = await controls.blockAccessUser({ userId: 52, label: "first" });
    assert.ok(firstBlock.ok);
    const oldBlock = firstBlock.access.denyUsers?.find(u => u.userId === 52)?.addedAtMs;
    assert.ok(oldBlock);
    await controls.blockAccessUser({ userId: 52, label: "renamed" });
    await store.load();
    assert.equal((await controls.unblockAccessUser(52, undefined, oldBlock)).ok, false);
    assert.equal(controls.getProfileAccess().groups?.find(g => g.chatId === -1006)?.enabled, false);

    // Cards must compare against the transaction's fresh read, not the rendering store.
    const peerStore = createTelegramConfigStore({ agentDir, configPath });
    await peerStore.load();
    const peer = createTelegramConfigControls(peerStore);
    const absent = { userId: 53, expectedRevision: { absentAt: peer.getProfileAccess().userRevision ?? 0 } };
    const grant = await peer.allowAccessUser({ ...absent, label: "Eve", scope: "guest" });
    assert.ok(grant.ok && grant.value?.addedAtMs);
    const original = { userId: 53, expectedRevision: grant.value.addedAtMs };
    const stale = { ok: false, reason: "stale" };
    assert.deepEqual(await controls.blockAccessUser(absent), stale);
    assert.deepEqual(await controls.allowAccessUser(absent), stale);
    const changed = await peer.allowAccessUser({ ...original, scope: "groups" });
    assert.ok(changed.ok && changed.value?.updatedAtMs);
    assert.deepEqual(await controls.allowAccessUser({ ...original, scope: "all" }), stale);
    assert.deepEqual(await controls.blockAccessUser(original), stale);
    const current = { userId: 53, expectedRevision: changed.value.updatedAtMs };
    const block = await controls.blockAccessUser(current);
    assert.ok(block.ok);
    assert.equal(block.value?.label, "Eve");
    for (const card of [absent, current]) {
      assert.deepEqual(await controls.allowAccessUser(card), stale);
      assert.deepEqual(await controls.blockAccessUser(card), stale);
    }
    assert.ok((await controls.blockAccessUser({ ...absent, userId: 54 })).ok);
    assert.ok((await peer.unblockAccessUser(53)).ok);
    assert.deepEqual(await controls.allowAccessUser(absent), stale, "An old grant cannot return after unblock");
    const fresh = { userId: 53, expectedRevision: { absentAt: peer.getProfileAccess().userRevision! } };
    assert.ok((await peer.allowAccessUser(fresh)).ok);
    assert.ok((await peer.revokeAccessUser(53)).ok);
    assert.deepEqual(await controls.allowAccessUser(fresh), stale, "Interrupted feedback cannot replay a revoked grant");
    const group = { chatId: -1010, enabled: true, expectedRevision: null };
    assert.ok((await peer.setAccessGroupEnabled(group)).ok);
    assert.deepEqual(await controls.setAccessGroupEnabled({ ...group, enabled: false }), stale);

    const target = { chatId: -1006, enabled: true };
    const grantElsewhere = await controls.allowAccessUser({ userId: 55, autoEnableGroup: target });
    assert.ok(grantElsewhere.ok && !grantElsewhere.groupAutoEnabled);
    assert.ok(grantElsewhere.access.allowUsers?.some(user => user.userId === 55));
    const stamp = () => telegramGroupPolicyStamp(controls.getProfileAccess(), target.chatId);
    const expectedPolicy = stamp();
    assert.match(expectedPolicy, /^[a-f0-9]{16}$/);
    for (const input of [{ ...target, expectedPolicy }, { ...target, confirmSwitch: true }]) {
      assert.deepEqual(await controls.setAccessGroupEnabled(input), { ok: false, reason: "switch-required" });
    }
    const confirmation = { ...target, expectedPolicy, confirmSwitch: true };
    const priorGroup = telegramAccessContext(controls.getProfileAccess(), "group")!;
    const priorGuest = telegramAccessContext(controls.getProfileAccess(), "guest")!;
    const renamed = await peer.setAccessGroupEnabled({ chatId: group.chatId, enabled: true, label: "Active" });
    assert.ok(renamed.ok);
    assert.deepEqual(await controls.setAccessGroupEnabled(confirmation), stale);
    await store.load();
    const refreshed = { ...confirmation, expectedPolicy: stamp() };
    const edited = await peer.setAccessGroupEnabled({ ...target, enabled: false, label: "Destination" });
    assert.ok(edited.ok);
    assert.deepEqual(await controls.setAccessGroupEnabled(refreshed), stale);
    await store.load();
    const confirmed = { ...confirmation, expectedPolicy: stamp() };
    const switched = await controls.setAccessGroupEnabled(confirmed);
    assert.ok(switched.ok);
    assert.deepEqual(switched.access.groups?.filter(g => g.enabled).map(g => g.chatId), [target.chatId]);
    for (const before of [renamed.value!, edited.value!]) {
      const after: typeof before | undefined = switched.access.groups?.find(g => g.chatId === before.chatId);
      assert.ok(after && after.updatedAtMs! > before.updatedAtMs!);
      assert.equal(after.label, before.label);
    }
    assert.deepEqual(await peer.setAccessGroupEnabled(confirmed), stale);
    assert.deepEqual(await peer.blockAccessUser({ userId: 55 }, undefined, priorGroup), stale);

    const off = await peer.setAccessGuestEnabled({ enabled: false, expectedRevision: 0 });
    assert.ok(off.ok && off.changed && off.access.guestRevision);
    assert.equal(controls.getProfileAccess(true).guestEnabled, false);
    assert.deepEqual(await controls.revokeAccessUser(55, undefined, undefined, priorGuest), stale);
    assert.deepEqual(await controls.setAccessGuestEnabled({ enabled: true, expectedRevision: 0 }), stale);
    for (const userId of [7, 55]) {
      const policies: NonNullable<TelegramConfig["access"]>[] = [off.access, normalizeTelegramProfileAccessConfig({ guestEnabled: "false" })!];
      for (const access of policies) {
        assert.deepEqual(evaluateTelegramSenderAccess({ surface: "guest", userId, allowedUserId: 7, access }),
          { kind: "deny", silent: true, reason: "guest-disabled" });
      }
    }
    const expectedRevision = off.access.guestRevision;
    const unchanged = await controls.setAccessGuestEnabled({ enabled: false, expectedRevision });
    assert.ok(unchanged.ok && !unchanged.changed && unchanged.access.guestRevision === expectedRevision);
    const on = await controls.setAccessGuestEnabled({ enabled: true, expectedRevision });
    assert.ok(on.ok && on.access.guestRevision! > expectedRevision);
    assert.deepEqual(await peer.allowAccessUser({ userId: 55, scope: "groups" }, undefined, priorGuest), stale);
    assert.deepEqual(on.access.allowUsers, switched.access.allowUsers);
    assert.deepEqual(on.access.groups, switched.access.groups);
    assert.equal(evaluateTelegramSenderAccess({ surface: "guest", userId: 55, allowedUserId: 7, access: on.access }).kind, "allow");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Outbound delivery authorization only accepts durable local targets, never a bare chat ID", () => {
  const config: TelegramConfig = {
    profiles: {
      default: {
        botToken: "123:abc",
        allowedUserId: 7,
        access: {
          groups: [
            { chatId: -1001, enabled: true, members: "allowlist" },
            { chatId: -1002, enabled: false, members: "allowlist" },
          ],
        },
        delivery: { chatIds: [-1009], channels: [-100555, "@MyChannel"] },
      },
    },
  };
  const authorizer = createTelegramOutboundTargetAuthorizer({
    getConfig: () => config,
    getProfileName: () => "default",
    getAssignedTarget: () => ({ chatId: -1007, threadId: 42 }),
    listRegisteredTargets: () => [{ chatId: -1008, threadId: 5 }],
  });

  const chatCases: Array<[number, boolean, string]> = [
    [7, true, "owner-dm"],
    [-1007, true, "registered-thread"],
    [-1008, true, "registered-thread"],
    [-1001, true, "opt-in-group"],
    [-1009, true, "configured-chat"],
    [-1002, false, "not-authorized"],
    [-9999, false, "not-authorized"],
    [555, false, "not-authorized"],
    [0, false, "not-authorized"],
  ];
  for (const [chatId, allowed, reason] of chatCases) {
    const verdict = authorizer.authorizeChat(chatId);
    assert.equal(verdict.allowed, allowed, `chat ${chatId}`);
    assert.equal(verdict.reason, reason, `chat ${chatId}`);
  }

  // A Thread id narrows authority to one exact active Thread or an opted-in group topic.
  assert.equal(authorizer.authorizeChat(-1007, 42).allowed, true);
  assert.equal(authorizer.authorizeChat(-1008, 5).allowed, true);
  assert.equal(authorizer.authorizeChat(-1007, 43).allowed, false, "An unregistered Thread id is refused");
  assert.equal(authorizer.authorizeChat(7, 5).allowed, false, "A Thread id never widens the owner DM");
  assert.equal(authorizer.authorizeChat(-1001, 77).allowed, true, "An enabled group keeps whole-chat authority for its topics");
  assert.equal(authorizer.authorizeChat(-1001, 0).allowed, false, "A non-positive Thread id is refused");
  assert.equal(authorizer.authorizeChatTarget(-1009, 77).allowed, false, "A configured chat alone does not grant topics");

  assert.equal(authorizer.authorizeChannel(-100555).allowed, true);
  assert.equal(authorizer.authorizeChannel("@mychannel").allowed, true, "Channel usernames compare case-insensitively");
  assert.equal(authorizer.authorizeChannel(-100777).allowed, false);
  assert.equal(authorizer.authorizeChannel("@otherchannel").allowed, false);
  assert.equal(authorizer.authorizeChannel(-7).allowed, false, "Positive/zero IDs are not channel targets");
  assert.equal(authorizer.authorizeChannel("channel").allowed, false, "Bare names are not channel targets");

  const legacy = config.profiles!.default!.access!;
  legacy.groups![1]!.enabled = true;
  assert.deepEqual(normalizeTelegramProfileAccessConfig(legacy)?.groups,
    legacy.groups!.map(({ chatId }) => ({ chatId, enabled: false })));
  for (const { chatId } of legacy.groups!) {
    assert.equal(authorizer.authorizeChat(chatId).allowed, false);
    assert.equal(authorizer.authorizeChat(chatId, 77).allowed, false);
  }
  assert.equal(authorizer.authorizeChat(-1009).allowed, true);
});

test("Outbound delivery config normalizes fail-closed and stays profile-scoped", () => {
  assert.deepEqual(
    normalizeTelegramProfileDeliveryConfig({
      chatIds: [-1009, -1009, 0, "x", 3.5, 7],
      channels: [-100555, "@Chann", "@chann", "bad name", 5, "@ok_name"],
    }),
    { chatIds: [-1009, 7], channels: [-100555, "@Chann", "@ok_name"] },
  );
  assert.equal(normalizeTelegramProfileDeliveryConfig({ chatIds: [], channels: [] }), undefined);
  assert.equal(normalizeTelegramProfileDeliveryConfig("nope"), undefined);
});

test("Current channel authorization reads the exact persisted grant without repair or cache adoption", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-current-channel-"));
  const configPath = join(dir, "telegram.json");
  const tokenSha256 = createHash("sha256").update("fixture-token").digest("hex");
  const write = (value: unknown) =>
    writeFile(configPath, JSON.stringify(value, null, 2) + "\n", "utf8");
  const authorize = (
    store: ReturnType<typeof createTelegramConfigStore>,
    overrides: Partial<Parameters<ReturnType<typeof createTelegramConfigStore>["authorizeCurrentChannelDelivery"]>[0]> = {},
  ) => store.authorizeCurrentChannelDelivery({
    profileName: "default",
    tokenSha256,
    operatorUserId: 42,
    requestedChannel: "@public_channel",
    ...overrides,
  });
  try {
    await write({ profiles: { default: { botToken: "fixture-token", allowedUserId: 42,
      delivery: { channels: ["@Public_Channel", -100555] } } } });
    const store = createTelegramConfigStore({ agentDir: dir, configPath });
    await store.load();
    const cached = structuredClone(store.getStoredConfig());
    assert.equal(authorize(store), true);
    assert.equal(authorize(store, { requestedChannel: "@PUBLIC_CHANNEL" }), true);
    assert.equal(authorize(store, { requestedChannel: -100555 }), true);
    assert.equal(authorize(store, { requestedChannel: "@other_channel" }), false);
    assert.equal(authorize(store, { requestedChannel: -100556 }), false);
    assert.equal(authorize(store, { requestedChannel: "@other_channel", confirmedChannelId: -100556 }), false,
      "An unlisted journal-confirmed destination is not a mutation grant");
    assert.equal(authorize(store, { operatorUserId: 43 }), false);
    assert.equal(authorize(store, { operatorUserId: 0 }), false);

    const numericOnly = { profiles: { default: { botToken: "fixture-token", allowedUserId: 42,
      delivery: { channels: [-100555] } } } };
    await write(numericOnly);
    const numericBytes = await readFile(configPath, "utf8");
    assert.equal(authorize(store), false, "A numeric journal confirmation is not an observation grant");
    assert.equal(authorize(store, { requestedChannel: "@public_channel", confirmedChannelId: -100555 }), true,
      "The same historical username is allowed only by a matching journal-confirmed numeric grant");
    assert.equal(authorize(store, { requestedChannel: "@other_channel", confirmedChannelId: -100556 }), false,
      "An unlisted journal-confirmed destination is not a mutation grant");
    assert.equal(authorize(store, { requestedChannel: "@other_channel", confirmedChannelId: -100555 }), true,
      "A journal-confirmed numeric destination authorizes only a mutation");
    assert.equal(authorize(store, { requestedChannel: -100555, confirmedChannelId: -100555 }), true);
    assert.deepEqual(store.getStoredConfig(), cached, "Live authorization must not observe disk into memory");
    assert.equal(await readFile(configPath, "utf8"), numericBytes, "Live authorization must not normalize or rewrite");

    const denied = [
      ["revoked", { profiles: { default: { botToken: "fixture-token", allowedUserId: 42,
        delivery: { channels: [] } } } }],
      ["unpaired", { profiles: { default: { botToken: "fixture-token",
        delivery: { channels: [-100555] } } } }],
      ["changed-token", { profiles: { default: { botToken: "fixture-rebound", allowedUserId: 42,
        delivery: { channels: [-100555] } } } }],
      ["changed-owner", { profiles: { default: { botToken: "fixture-token", allowedUserId: 43,
        delivery: { channels: [-100555] } } } }],
      ["malformed-owner", { profiles: { default: { botToken: "fixture-token", allowedUserId: "42",
        delivery: { channels: [-100555] } } } }],
      ["missing-profile", { profiles: { work: { botToken: "fixture-token", allowedUserId: 42,
        delivery: { channels: [-100555] } } } }],
    ] as const;
    for (const [name, config] of denied) {
      await write(config);
      const bytes = await readFile(configPath, "utf8");
      assert.equal(authorize(store, { requestedChannel: -100555 }), false, name);
      assert.equal(authorize(store, { requestedChannel: -100555, confirmedChannelId: -100555 }), false, name);
      assert.equal(await readFile(configPath, "utf8"), bytes, `${name} must not be repaired`);
      assert.deepEqual(store.getStoredConfig(), cached, `${name} must not update cache`);
    }
    await writeFile(configPath, "{broken", "utf8");
    assert.equal(authorize(store, { requestedChannel: -100555 }), false);
    assert.equal(await readFile(configPath, "utf8"), "{broken", "Corrupt config must not be repaired");
    assert.deepEqual(store.getStoredConfig(), cached);
    await rm(configPath);
    assert.equal(authorize(store, { requestedChannel: -100555 }), false);
    assert.equal(fs.existsSync(configPath), false, "Missing config must not be created by authorization");

    const named = { profiles: {
      default: { botToken: "fixture-token", allowedUserId: 42, delivery: { channels: [-100555] } },
      work: { botToken: "fixture-work", allowedUserId: 43, delivery: { channels: [-100555] } },
    } };
    await write(named);
    const workHash = createHash("sha256").update("fixture-work").digest("hex");
    const namedStore = createTelegramConfigStore({ agentDir: dir, configPath });
    await namedStore.load();
    assert.equal(authorize(namedStore, { profileName: "work", tokenSha256: workHash,
      operatorUserId: 43, requestedChannel: -100555 }), false, "Loaded default active profile cannot authorize a named profile");
    namedStore.activateProfile("work");
    assert.equal(authorize(namedStore, { requestedChannel: -100555 }), false,
      "Switched active profile cannot authorize the previous profile");
    assert.equal(authorize(namedStore, { profileName: "work", tokenSha256: workHash,
      operatorUserId: 43, requestedChannel: -100555 }), true);
    const unloaded = createTelegramConfigStore({ agentDir: dir, configPath });
    assert.equal(authorize(unloaded, { profileName: "work", tokenSha256: workHash,
      operatorUserId: 43, requestedChannel: -100555 }), true,
      "Worker reads the exact persisted profile without load or activation");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveTelegramAllowedUserActiveTools enforces safe read-only defaults and group-only history tool", () => {
  const ownerTools = [
    "read",
    "bash",
    "edit",
    "write",
    "codemode",
    "ffgrep",
    "google_search",
    "telegram_message",
    "telegram_attach",
    "telegram_bind",
    "actors_spawn",
  ];
  const allTools = [...ownerTools, TELEGRAM_GROUP_HISTORY_TOOL_NAME];

  const guestTools = resolveTelegramAllowedUserActiveTools({
    currentActiveTools: ownerTools,
    allToolNames: allTools,
    surface: "guest",
  });
  assert.deepEqual(
    guestTools,
    ["google_search"],
    "Guest turns exclude local filesystem, shell, file-write, codemode, delivery tools, and group history",
  );
  for (const localTool of ["read", "grep", "find", "ls", "ffgrep", "fffind"]) {
    assert.equal(
      TELEGRAM_DEFAULT_ALLOWED_USER_TOOLS.includes(localTool),
      false,
      `Default allowed-user tools must not grant local filesystem access (${localTool})`,
    );
  }

  assert.deepEqual(
    resolveTelegramAllowedUserActiveTools({
      currentActiveTools: ownerTools,
      allToolNames: allTools,
      surface: "group",
    }),
    ["google_search", TELEGRAM_GROUP_HISTORY_TOOL_NAME],
    "Group turns keep the safe default plus telegram_group_history when registered",
  );

  assert.deepEqual(
    resolveTelegramAllowedUserActiveTools({
      currentActiveTools: ownerTools,
      allToolNames: allTools,
      access: { allowedUserTools: ["google_search", "nonexistent_tool"] },
      surface: "group",
    }),
    ["google_search", TELEGRAM_GROUP_HISTORY_TOOL_NAME],
    "Explicit allowedUserTools overrides defaults while ignoring unknown tool names",
  );

  assert.deepEqual(
    resolveTelegramAllowedUserActiveTools({
      currentActiveTools: ownerTools,
      allToolNames: allTools,
      access: { allowedUserTools: ["read"] },
      surface: "guest",
    }),
    ["read"],
    "An operator may grant local filesystem read explicitly",
  );
});
