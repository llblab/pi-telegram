/**
 * Regression tests for Telegram command helpers
 * Covers slash-command normalization, bot suffix stripping, arguments, and non-command input
 */

import { normalizeTelegramWorkspacePath } from "../lib/workspace-identity.ts";
import assert from "node:assert/strict";
import { parse as parseYaml } from "yaml";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as Commands from "../lib/commands.ts";

import {
  buildTelegramAppMenuHtml,
  buildTelegramCommandAction,
  isTelegramReservedCommandName,
  formatTelegramCommandEmojiPrefix,
  formatTelegramInvalidInstanceName,
  formatTelegramPiCommandHtml,
  formatTelegramThreadDisplayNameSavedHeading,
  getTelegramProfileCompletions,
  createTelegramAppMenuHtmlBuilder,
  createTelegramBotCommandRegistrar,
  createTelegramThreadDisplayNameRenameBinding,
  createTelegramThreadDisplayNameResetBinding,
  createTelegramCommandControlEnqueueAdapter,
  createTelegramCommandHandler,
  createTelegramCommandHandlerTargetRuntime,
  type TelegramCommandHandlerTargetRuntimeDeps,
  buildTelegramSlashCatalogueHtml,
  classifyTelegramSlashDiscovery,
  createTelegramCommandOrPromptDispatcher,
  createTelegramCommandTargetQueueRuntime,
  createTelegramCommandTargetRuntime,
  createTelegramSessionActionAssembly,
  createTelegramSessionActionRuntime,
  settleTelegramSessionReplacement,
  TELEGRAM_CONNECT_COMMAND_NAME,
  TELEGRAM_INTERNAL_COMMAND_FLAG,
  TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE,
  type TelegramSessionActionRuntimeDeps,
  executeTelegramCommandAction,
  getTelegramCommandMessageTarget,
  clearTelegramExtensionCommands,
  findTelegramExtensionCommand,
  prepareTelegramSelectedExtensionCommand,
  handleTelegramAbortCommand,
  handleTelegramCompactCommand,
  handleTelegramCompactConfirmationCallback,
  handleTelegramModelCommand,
  handleTelegramNewCommand,
  handleTelegramNewConfirmationCallback,
  openTelegramNewConfirmation,
  handleTelegramNextCommand,
  handleTelegramStopCommand,
  parseTelegramCommand,
  registerTelegramBotCommands,
  registerTelegramCommand,
  registerTelegramBridgeCommands,
  TELEGRAM_APP_MENU_INTRO_HTML,
  TELEGRAM_BOT_COMMANDS,
  TELEGRAM_COMMAND_EMOJI,
  TELEGRAM_RESERVED_COMMAND_NAMES,
} from "../lib/commands.ts";
import type { PreparedSelectedCommand, SelectedCommandExecution, SelectedPreparationInput } from "../api/commands.ts";
import { runTelegramPollLoop } from "../lib/polling.ts";
import * as Delivery from "../lib/delivery.ts";

import * as Queue from "../lib/queue.ts";
import * as Turns from "../lib/turns.ts";
import { expandTelegramPromptTemplateCommand } from "../lib/prompt-templates.ts";
import { TELEGRAM_DEFAULT_PROFILE_NAME } from "../lib/paths.ts";
import { createTelegramQueueBindingRuntime, createTelegramFollowerSelectedCommandBinding } from "../lib/bindings.ts";
import { createTelegramMenuActionRuntime, type TelegramModelMenuState } from "../lib/menu.ts";
import { createTelegramQueueMenuRuntime } from "../lib/menu-queue.ts";
import { createTelegramSettingsMenuRuntime } from "../lib/menu-settings.ts";
import { createTelegramOutboundTextReplyRuntime } from "../lib/outbound.ts";
import { createTelegramRenderedMessageDeliveryRuntime, resetTransportReplyDedup } from "../lib/replies.ts";
import { createTelegramActivityPublicationRuntime } from "../lib/activity.ts";
import { TelegramApiAuthorityError, TelegramApiCommitUnknownError, assertTelegramApiCallAuthority, createDefaultTelegramBridgeApiRuntime, createTelegramApiClient, createTelegramBridgeApiRuntime, type TelegramApiCallOptions } from "../lib/telegram-api.ts";
import { createTelegramBusAwareApiRuntime, createTelegramSelectedMenuTextApi } from "../lib/bus-api.ts";
import { withWorkspaceRestoreFixture } from "./fixtures/workspace.ts";
import { unregisteredForwardingSource, historicalLiveLifecycle, historicalSelection } from "./fixtures/forwarding-source.ts";
import { captureTelegramInputPreparation, createTelegramBusFollowerRegistrationRuntime, createTelegramBusFollowerSelectedMenuCaller, createTelegramBusFollowerTargetContextGetter, createTelegramBusFollowerRegistrationState, createTelegramBusFollowerLiveRebindRuntime, createTelegramBusFollowerLiveRebindTarget, createTelegramBusForwardedUpdateReceiverRuntime } from "../lib/bus-follower.ts";
import { createTelegramBusSelectedMenuDeliveryHandler, createTelegramBusLeaderEnvelopeHandler, createTelegramBusLeaderRuntime, createTelegramBusLeaderApiProxy } from "../lib/bus-leader.ts";
import { createTelegramBusMessageOwnershipRuntime } from "../lib/ownership.ts";
import { TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY, TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT,
  createTelegramFollowerApiCallAuthorizer, createTelegramBusFollowerRegistry, createTelegramBusProtocolIdentity, createTelegramBusLocalServer, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY, type TelegramBusPreparedCommandSource, createTelegramBusLiveRebindController, getTelegramBusFollowerSocketPath, type TelegramBusEnvelope } from "../lib/bus.ts";
import { createTelegramWorkspaceAdmissionLedger, createTelegramWorkspaceAdmissionProfileKey } from "../lib/workspace-admission.ts";
import { createTelegramWorkspaceOperationRuntime } from "../lib/workspace-retirement.ts";
import { createTelegramWorkerRestorePolicy, getTelegramTransportWorkerProtocol } from "../lib/transport-worker.ts";
import { publishTelegramAllInputChooser, editTelegramAllInputChooser } from "../lib/thread-reroute.ts";
import { createTelegramLiveRebindRuntime, type TelegramPollingRebindChooser, type TelegramRoutedMessage } from "../lib/thread-live-rebind.ts";
import { runTelegramRuntimeStatePhase, TelegramFileTransactionBusyError, withTelegramRuntimeStateTransaction } from "../lib/locks.ts";
import { createTelegramUpdateJournalEntryDigest, createTelegramJournalSourceSerialization, createTelegramUpdateJournalStore, createTelegramUpdateJournalBotIdentity, createTelegramUpdateJournalBindingKey, createTelegramUpdateJournalRuntimeBindingResolver, type TelegramJournaledUpdate } from "../lib/journal.ts";
import {
  bindTelegramPollingRebindPrompt,
  bindTelegramUpdateAdmissionSource,
  reportTelegramUpdateCompleted,
  reportTelegramUpdateDeferred,
  inspectTelegramDeferredSource,
  inspectTelegramDeferredSourceCompletion,
  prepareTelegramDeferredSourceCompletion,
  assertTelegramUpdateExecutionCurrent,
  type TelegramDeferredSourceCompletionPreparation,
  createTelegramUpdateAdmissionWorkerRuntime,
  createTelegramUpdateAdmissionLifecycleRuntime,
  createTelegramUpdateWorkerRuntime,
  prepareTelegramLiveDeferredInput,
  createTelegramQueueAdmissionSettlementRuntime,
} from "../lib/updates.ts";
import {
  createTelegramTopicTargetStore,
  type TelegramSessionReplacementIntent,
} from "../lib/threads.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "../lib/pi.ts";

type RegisteredBridgeCommand = {
  description: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
  getArgumentCompletions?: (argumentPrefix: string) => unknown;
};

for (const kind of ["rename", "reset"] as const) {
  const createBinding = () =>
    kind === "rename" ? createTelegramThreadDisplayNameRenameBinding() : createTelegramThreadDisplayNameResetBinding();
  const invoke = (
    binding: ReturnType<typeof createBinding>,
    target: { chatId: number; threadId?: number },
    options?: { assertAuthority?: () => void },
  ) =>
    kind === "rename"
      ? (binding as ReturnType<typeof createTelegramThreadDisplayNameRenameBinding>).rename(target, "Azure", options)
      : (binding as ReturnType<typeof createTelegramThreadDisplayNameResetBinding>).reset(target, options);
  const expectedName = kind === "rename" ? "Azure" : "A";
  const unavailableMessage = kind === "rename"
    ? "Thread display naming is unavailable."
    : "Thread display name reset is unavailable.";

  for (const boundary of ["current", "entry", "response", "rebind", "adapter-failure", "unavailable"] as const) {
    test(`Thread ${kind} command binding captures guarded invocation (${boundary})`, async () => {
      const binding = createBinding();
      const target = { chatId: 7, threadId: 41 };
      let current = boundary !== "entry", calls = 0, replacements = 0;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const assertAuthority = () => { if (!current) throw new Error("Recipient authority lost."); };
      const options = { assertAuthority };
      const observed: unknown[] = [];
      if (boundary !== "unavailable") {
        (binding.bind as (...args: unknown[]) => void)(async (...args: unknown[]) => {
          calls++;
          observed.push(...args);
          await held;
          if (boundary === "adapter-failure") throw new Error("Issued result lost.");
          const capturedOptions = args.at(-1) as { assertAuthority?: () => void } | undefined;
          capturedOptions?.assertAuthority?.();
          return { ok: true, threadName: expectedName };
        });
      }
      const pending = invoke(binding, target, options);
      target.chatId = 8; target.threadId = 99;
      options.assertAuthority = () => { throw new Error("Replaced options must not be borrowed."); };
      if (boundary === "rebind") {
        (binding.bind as (...args: unknown[]) => void)(async () => {
          replacements++; return { ok: true, threadName: "Replacement" };
        });
      }
      if (boundary === "response") current = false;
      release();
      if (boundary === "current") assert.deepEqual(await pending, { ok: true, threadName: expectedName });
      else if (boundary === "unavailable") assert.deepEqual(await pending, { ok: false, message: unavailableMessage });
      else await assert.rejects(pending, boundary === "adapter-failure" ? /Issued result lost/
        : boundary === "rebind" ? /binding.*changed/i : /Recipient authority lost/);
      assert.equal(calls, boundary === "entry" || boundary === "unavailable" ? 0 : 1);
      assert.equal(replacements, 0, `A replacement binding cannot repeat an issued ${kind}`);
      if (calls) {
        assert.deepEqual(observed[0], { chatId: 7, threadId: 41 });
        if (kind === "rename") assert.equal(observed[1], "Azure");
        const capturedOptions = observed.at(-1) as typeof options;
        assert.notEqual(capturedOptions, options);
        assert.equal(typeof capturedOptions.assertAuthority, "function");
      }
    });
  }

  test(`Thread ${kind} command binding refuses renewed adapter lifetime at an inner boundary`, async () => {
    const binding = createBinding();
    let issued = 0, published = 0;
    const handler = async (...args: unknown[]) => {
      issued++;
      await Promise.resolve();
      (binding.bind as (...a: unknown[]) => void)(handler);
      (args.at(-1) as { assertAuthority?: () => void } | undefined)?.assertAuthority?.();
      published++;
      return { ok: true };
    };
    (binding.bind as (...a: unknown[]) => void)(handler);
    await assert.rejects(invoke(binding, { chatId: 7, threadId: 41 }, { assertAuthority() {} }), /binding.*changed/i);
    assert.equal(issued, 1);
    assert.equal(published, 0, "An issued effect cannot publish through a renewed binding lifetime");
  });

  test(`Thread ${kind} command binding refuses late success without an inner adapter fence`, async () => {
    const binding = createBinding();
    let current = true, issued = 0;
    (binding.bind as (...a: unknown[]) => void)(async () => {
      issued++; await Promise.resolve(); current = false;
      return { ok: true, threadName: expectedName };
    });
    await assert.rejects(invoke(binding, { chatId: 7, threadId: 41 }, {
      assertAuthority() { if (!current) throw new Error("Recipient authority lost."); },
    }), /Recipient authority lost/);
    assert.equal(issued, 1);
  });

  test(`Thread ${kind} command binding preserves unguarded adapter shape and captures optional Thread`, async () => {
    const binding = createBinding();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const target = { chatId: 7, threadId: undefined as number | undefined };
    let observed: unknown[] = [];
    (binding.bind as (...a: unknown[]) => void)(async (...args: unknown[]) => {
      observed = args; await held; return { ok: false, message: "ordinary refusal" };
    });
    const pending = invoke(binding, target);
    target.chatId = 8; target.threadId = 99;
    (binding.bind as (...a: unknown[]) => void)(async () => {
      throw new Error(`Replacement must not replay an ordinary ${kind}.`);
    });
    release();
    assert.deepEqual(await pending, { ok: false, message: "ordinary refusal" });
    assert.deepEqual(observed, kind === "rename" ? [{ chatId: 7 }, "Azure"] : [{ chatId: 7 }]);
  });
}

function createCommandRegistrationApiHarness() {
  const commands = new Map<string, RegisteredBridgeCommand>();
  const api = {
    registerCommand: (name: string, definition: RegisteredBridgeCommand) => {
      commands.set(name, definition);
    },
  } as unknown as ExtensionAPI;
  return { api, commands };
}

function getRequiredCommand(
  commands: Map<string, RegisteredBridgeCommand>,
  name: string,
): RegisteredBridgeCommand {
  const command = commands.get(name);
  assert.ok(command, `Expected command ${name}`);
  return command;
}

function createBridgeCommandContext(
  notify: (message: string) => void = () => {},
  confirm: (
    title: string,
    prompt: string,
  ) => Promise<boolean> | boolean = () => false,
  select?: (title: string, items: string[]) => Promise<string | undefined>,
): ExtensionCommandContext {
  return {
    cwd: "/repo",
    ui: {
      notify,
      confirm,
      select,
      theme: {
        fg: (_color: string, value: string) => value,
      },
    },
  } as unknown as ExtensionCommandContext;
}

test("Thread display-name headings escape printable-ASCII markup", () => {
  assert.equal(
    formatTelegramThreadDisplayNameSavedHeading("wasd<&>"),
    "<b>✅ Thread display name saved as <i>wasd&lt;&amp;&gt;</i>.</b>",
  );
});

test("Invalid instance-name guidance bolds only its heading and lists items with code dashes", () => {
  assert.equal(
    formatTelegramInvalidInstanceName(
      "Invalid Telegram instance name: it is empty after trimming; use A.",
    ),
    "<b>⚠️ Invalid Thread Display Name:</b>\n\n<code>-</code> It is empty after trimming.\n<code>-</code> Use A.",
  );
});

test("Command helpers expose Telegram bot command definitions", () => {
  assert.deepEqual(TELEGRAM_COMMAND_EMOJI.model, "🤖");
  assert.deepEqual(TELEGRAM_COMMAND_EMOJI.thinking, "🧠");
  assert.equal(formatTelegramCommandEmojiPrefix("model"), "🤖 ");
  assert.equal(
    formatTelegramPiCommandHtml("/telegram-connect <profile>"),
    "<code>/telegram-connect &lt;profile&gt;</code>",
  );
  for (const command of [
    "new",
    "start",
    "compact",
    "next",
    "continue",
    "abort",
    "stop",
  ]) {
    assert.match(TELEGRAM_APP_MENU_INTRO_HTML, new RegExp(` /${command} —`));
  }
  assert.doesNotMatch(
    TELEGRAM_APP_MENU_INTRO_HTML,
    /<code>\/(?:start|name|compact|next|continue|abort|stop|name)<\/code>/,
  );
  const expectedBuiltins = [
    {
      command: "start",
      description: "🟢 Open menu / Pair bridge",
    },
    { command: "compact", description: "🗜 Compact current session" },
    { command: "new", description: "🆕 Start a new session" },
    {
      command: "continue",
      description: "▶️ Queue continue prompt",
    },
    {
      command: "next",
      description: "⏩ Force next turn",
    },
    {
      command: "abort",
      description: "⏹️ Abort Pi",
    },
    {
      command: "stop",
      description: "🟥 Abort Pi & Clear queue",
    },
  ];
  assert.deepEqual(TELEGRAM_BOT_COMMANDS, expectedBuiltins);
});

test("Command helpers register Telegram bot commands through deps", async () => {
  const calls: unknown[] = [];
  await registerTelegramBotCommands({
    setMyCommands: async (commands) => {
      calls.push(commands);
    },
  });
  await createTelegramBotCommandRegistrar({
    setMyCommands: async (commands) => {
      calls.push(commands);
    },
  })();
  assert.deepEqual(calls, [TELEGRAM_BOT_COMMANDS, TELEGRAM_BOT_COMMANDS]);
});

test("Command helpers coalesce concurrent bot command sync", async () => {
  let calls = 0;
  let finish: (() => void) | undefined;
  const registrar = createTelegramBotCommandRegistrar({
    setMyCommands: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
    },
  });
  const first = registrar();
  const joined = registrar();
  await Promise.resolve();
  assert.equal(calls, 1);
  finish?.();
  await Promise.all([first, joined]);
  await registrar();
  assert.equal(calls, 2);
});

test("Guarded BotFather registrar shares only an identical captured recipient lifetime", async () => {
  const held = Promise.withResolvers<void>(), calls: unknown[] = [];
  let current = true;
  const firstGuard = () => { if (!current) throw new Error("recipient replaced"); };
  const secondGuard = () => {};
  const options = { assertAuthority: firstGuard };
  const registrar = createTelegramBotCommandRegistrar({
    async setMyCommands(commands, supplied) { calls.push([commands, supplied?.assertAuthority]); await held.promise; },
  });
  const first = registrar(options), ordinary = registrar(), second = registrar({ assertAuthority: secondGuard });
  assert.equal(registrar(options), first);
  assert.equal(registrar(), ordinary);
  assert.equal(registrar({ assertAuthority: secondGuard }), second);
  assert.notEqual(first, ordinary);
  assert.notEqual(first, second);
  assert.deepEqual(calls, [[TELEGRAM_BOT_COMMANDS, firstGuard], [TELEGRAM_BOT_COMMANDS, undefined], [TELEGRAM_BOT_COMMANDS, secondGuard]]);
  options.assertAuthority = secondGuard;
  assert.equal(registrar(options), second, "Replaced options cannot borrow the first lifetime");
  current = false;
  await assert.rejects(registrar({ assertAuthority: firstGuard }), /recipient replaced/);
  const result = assert.rejects(first, /recipient replaced/);
  held.resolve();
  await Promise.all([result, ordinary, second]);
  assert.equal(calls.length, 3, "An uncertain guarded request never reissues automatically");
  await registrar({ assertAuthority: secondGuard });
  assert.equal(calls.length, 4, "Settled in-flight state is not a sticky success cache");
});

for (const boundary of ["entry", "adapter", "response", "failure"] as const) {
  test(`Guarded BotFather registrar captures and fences ${boundary} without replay`, async () => {
    let current = boundary !== "entry", calls = 0;
    const held = Promise.withResolvers<void>();
    const options = { assertAuthority() { if (!current) throw new Error("recipient replaced"); } };
    const guard = options.assertAuthority;
    const deps = { async setMyCommands(commands: readonly { command: string; description: string }[], supplied?: Pick<TelegramApiCallOptions, "assertAuthority">) {
      assert.equal(supplied?.assertAuthority, guard);
      assert.deepEqual(commands, TELEGRAM_BOT_COMMANDS);
      calls++;
      if (boundary === "adapter") { current = false; supplied!.assertAuthority!(); }
      await held.promise;
      if (boundary === "failure") throw new Error("sync result lost");
    } };
    const registrar = createTelegramBotCommandRegistrar(deps), first = registrar(options);
    deps.setMyCommands = async () => assert.fail("Captured adapter cannot be replaced during a request");
    options.assertAuthority = () => {};
    if (boundary === "response") current = false;
    const refused = assert.rejects(first, boundary === "failure" ? /sync result lost/ : /recipient replaced/);
    held.resolve();
    await refused;
    assert.equal(calls, boundary === "entry" ? 0 : 1);
    await Promise.resolve();
    assert.equal(calls, boundary === "entry" ? 0 : 1);
  });
}

for (const boundary of ["current", "entry", "response", "parsing", "retry-wait", "guard-replaced"] as const) {
  test(`Guarded BotFather sync composes registrar/bus/direct/client at ${boundary}`, async () => {
    const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    let current = boundary !== "entry", sleeps = 0;
    const requests: Record<string, unknown>[] = [], diagnostics: unknown[] = [];
    const options = { assertAuthority() { if (!current) throw new Error("Private recipient replaced"); } };
    const guard = options.assertAuthority;
    globalThis.fetch = async (input, init) => {
      assert.ok(String(input).endsWith("/setMyCommands"));
      requests.push(JSON.parse(String(init?.body)));
      if (boundary === "response" || boundary === "guard-replaced") current = false;
      if (boundary === "guard-replaced") options.assertAuthority = () => {};
      if (boundary === "retry-wait") return new Response(JSON.stringify({ ok: false, description: "Too Many Requests" }), { status: 429 });
      const response = new Response(JSON.stringify({ ok: true, result: true }));
      if (boundary === "parsing") response.text = async () => { current = false; return JSON.stringify({ ok: true, result: true }); };
      return response;
    };
    const client = createTelegramApiClient(() => "123:fixture");
    const direct = createTelegramBridgeApiRuntime({ client: { ...client,
      call(method, body, supplied) {
        assert.equal(supplied?.assertAuthority, guard);
        return client.call(method, body, { ...supplied, sleep: async () => { sleeps++; current = false; } });
      } }, tempDir: "/unused", maxFileSizeBytes: 1, tempFileMaxAgeMs: 1,
      recordRuntimeEvent(_category, error) { diagnostics.push(error); },
    });
    const bus = createTelegramBusAwareApiRuntime({ directRuntime: direct, ownsDirect: () => true,
      callFollowerApi: async () => assert.fail("Guarded sync cannot become follower IPC") });
    try {
      const sync = createTelegramBotCommandRegistrar({ setMyCommands: bus.setMyCommands })(options);
      if (boundary === "current") await sync;
      else if (boundary === "entry") await assert.rejects(sync, /Private recipient replaced/);
      else await assert.rejects(sync, { name: "TelegramApiAuthorityError", requestIssued: true });
      assert.deepEqual(requests, boundary === "entry" ? [] : [{ commands: TELEGRAM_BOT_COMMANDS }]);
      assert.equal(sleeps, boundary === "retry-wait" ? 1 : 0);
      assert.equal(diagnostics.length, boundary === "current" || boundary === "entry" ? 0 : 1);
    } finally {
      globalThis.fetch = originalFetch;
      if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    }
  });
}

test("Command helpers keep extension Telegram bot commands hidden by default", async () => {
  clearTelegramExtensionCommands();
  const dispose = registerTelegramCommand({
    name: "fresh",
    description: "Start fresh",
    handler: async () => {},
  });
  const calls: unknown[] = [];
  await registerTelegramBotCommands({
    setMyCommands: async (commands) => {
      calls.push(commands);
    },
  });
  assert.deepEqual(calls, [TELEGRAM_BOT_COMMANDS]);
  dispose();
  clearTelegramExtensionCommands();
});

test("Command helpers register extension Telegram bot commands when visible", async () => {
  clearTelegramExtensionCommands();
  const dispose = registerTelegramCommand({
    name: "fresh",
    description: "Start fresh",
    showInMenu: true,
    emoji: "🆕",
    handler: async () => {},
  });
  const calls: unknown[] = [];
  await registerTelegramBotCommands({
    setMyCommands: async (commands) => {
      calls.push(commands);
    },
  });
  assert.deepEqual(calls, [
    [
      ...TELEGRAM_BOT_COMMANDS,
      { command: "fresh", description: "🆕 Start fresh" },
    ],
  ]);
  dispose();
  clearTelegramExtensionCommands();
});

test("Command helpers reject visible extension commands without emoji", () => {
  clearTelegramExtensionCommands();
  assert.throws(
    () =>
      registerTelegramCommand({
        name: "fresh",
        showInMenu: true,
        handler: () => {},
      }),
    /requires emoji/,
  );
  clearTelegramExtensionCommands();
});

test("Command helpers reject invalid and built-in extension command names", () => {
  clearTelegramExtensionCommands();
  assert.throws(
    () => registerTelegramCommand({ name: "compact-all", handler: () => {} }),
    /Invalid Telegram command name/,
  );
  assert.throws(
    () => registerTelegramCommand({ name: "start", handler: () => {} }),
    /conflicts with built-in command/,
  );
  clearTelegramExtensionCommands();
});

test("Native command exclusion captures genuine enrollment without handler or preparation", () => {
  clearTelegramExtensionCommands(); let effects = 0;
  const dispose = registerTelegramCommand({ name: "native_exclusion", handler() { effects++; }, selected: { prepare() { effects++; return undefined; } } });
  try {
    const capture = Commands.captureTelegramExtensionCommandExclusion;
    assert.equal(typeof capture, "function"); const proof = capture!("native_exclusion"); assert.ok(proof);
    assert.equal(proof.name, "native_exclusion"); assert.equal(Object.isFrozen(proof), true); assert.equal(proof.assertCurrent(), undefined);
    assert.equal(effects, 0); dispose(); assert.throws(proof.assertCurrent, /Command exclusion/); assert.equal(effects, 0);
  } finally { dispose(); clearTelegramExtensionCommands(); }
});


for (const kind of ["spread", "prototype", "proxy", "getters", "alias", "peer", "registry-copy", "map-copy"] as const)
test(`Native command exclusion refuses intrinsic foreign entry without probes or owner revocation (${kind})`, () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__";
  let probes = 0; const handler = () => { probes++; };
  const dispose = registerTelegramCommand({ name: "native_origin", handler }), registry = globals[key] as { commands: Map<string, unknown> }, map = registry.commands, entry = map.get("native_origin");
  const proof = Commands.captureTelegramExtensionCommandExclusion("native_origin"); assert.ok(proof);
  let peerDispose: (() => void) | undefined, peerRegistry: typeof registry | undefined;
  try {
    let requested = "native_origin";
    if (kind === "spread") registry.commands.set(requested, { ...(entry as object) });
    if (kind === "prototype") registry.commands.set(requested, Object.create(entry as object));
    if (kind === "proxy") registry.commands.set(requested, new Proxy(entry as object, { get() { probes++; throw Error("No proxy get"); }, getPrototypeOf() { probes++; throw Error("No proxy prototype"); }, has() { probes++; throw Error("No proxy has"); } }));
    if (kind === "getters") registry.commands.set(requested, Object.defineProperties({}, { name: { get() { probes++; return requested; } }, handler: { get() { probes++; return handler; } }, constructor: { get() { probes++; throw Error("No constructor"); } } }));
    if (kind === "alias") { requested = "native_alias"; registry.commands.set(requested, entry); }
    if (kind === "registry-copy") globals[key] = { ...registry };
    if (kind === "map-copy") registry.commands = new Map(registry.commands);
    if (kind === "peer") {
      peerRegistry = { commands: new Map() }; globals[key] = peerRegistry;
      peerDispose = registerTelegramCommand({ name: requested, handler }); const peer = peerRegistry.commands.get(requested);
      globals[key] = registry; registry.commands.set(requested, peer);
    }
    assert.equal(Commands.captureTelegramExtensionCommandExclusion(requested), undefined); assert.equal(probes, 0);
    globals[key] = registry;
  } finally {
    globals[key] = registry;
    registry.commands = map; map.set("native_origin", entry); map.delete("native_alias"); proof.assertCurrent();
    if (peerRegistry) { globals[key] = peerRegistry; assert.ok(Commands.captureTelegramExtensionCommandExclusion("native_origin")); peerDispose!(); globals[key] = registry; }
    dispose(); clearTelegramExtensionCommands();
  }
});

for (const kind of ["handler", "name", "handler-getter", "name-getter", "global-getter", "global-proxy", "global-absent", "commands-getter", "commands-proxy", "map-getter", "map-method", "map-prototype", "registry-copy", "map-copy", "removed", "disposed", "cleared"] as const)
test(`Native command exclusion matching observed loss is sticky before callbacks (${kind})`, () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__";
  let probes = 0; const handler = () => { probes++; };
  const dispose = registerTelegramCommand({ name: "native_loss", handler }), rootDescriptor = Object.getOwnPropertyDescriptor(globals, key)!, registry = globals[key] as { commands: Map<string, unknown> }, map = registry.commands;
  const entry = map.get("native_loss") as object, proof = Commands.captureTelegramExtensionCommandExclusion("native_loss"); assert.ok(proof);
  const nameDescriptor = Object.getOwnPropertyDescriptor(entry, "name")!, handlerDescriptor = Object.getOwnPropertyDescriptor(entry, "handler")!, mapDescriptor = Object.getOwnPropertyDescriptor(registry, "commands")!, prototypeGet = Object.getOwnPropertyDescriptor(Map.prototype, "get")!;
  const trip = () => { probes++; throw Error("No business callback or getter"); };
  let loss: unknown;
  try {
    if (kind === "handler") Object.defineProperty(entry, "handler", { value: trip });
    if (kind === "name") Object.defineProperty(entry, "name", { value: "native_other" });
    if (kind === "handler-getter") Object.defineProperty(entry, "handler", { get: trip });
    if (kind === "name-getter") Object.defineProperty(entry, "name", { get: trip });
    if (kind === "global-getter") Object.defineProperty(globals, key, { get: trip, configurable: true });
    if (kind === "global-proxy") globals[key] = new Proxy(registry, { get: trip, getOwnPropertyDescriptor: trip, getPrototypeOf: trip, has: trip });
    if (kind === "global-absent") delete globals[key];
    if (kind === "commands-getter") Object.defineProperty(registry, "commands", { get: trip, configurable: true });
    if (kind === "commands-proxy") registry.commands = new Proxy(map, { get: trip, getOwnPropertyDescriptor: trip, getPrototypeOf: trip, has: trip });
    if (kind === "map-getter") Object.defineProperty(map, "get", { get: trip, configurable: true });
    if (kind === "map-method") Object.defineProperty(map, "get", { value: trip, configurable: true });
    if (kind === "map-prototype") Object.defineProperty(Map.prototype, "get", { value: trip, configurable: true });
    if (kind === "registry-copy") globals[key] = { ...registry };
    if (kind === "map-copy") registry.commands = new Map(map);
    if (kind === "removed") map.delete("native_loss");
    if (kind === "disposed") { dispose(); map.set("native_loss", entry); }
    if (kind === "cleared") { clearTelegramExtensionCommands(); map.set("native_loss", entry); }
    try { proof.assertCurrent(); } catch (error) { loss = error; }
  } finally {
    Object.defineProperty(Map.prototype, "get", prototypeGet); delete (map as unknown as Record<string, unknown>).get;
    Object.defineProperty(globals, key, rootDescriptor); Object.defineProperty(registry, "commands", mapDescriptor);
    Object.defineProperty(entry, "name", nameDescriptor); Object.defineProperty(entry, "handler", handlerDescriptor); map.set("native_loss", entry);
  }
  try {
    assert.match(String(loss), /Command exclusion/); assert.equal(probes, 0);
    assert.throws(proof.assertCurrent, /Command exclusion/); assert.throws(() => Commands.captureTelegramExtensionCommandExclusion("native_loss"), /Command exclusion/);
    assert.equal(probes, 0);
  } finally { dispose(); clearTelegramExtensionCommands(); }
});

for (const kind of ["constructor", "selected", "description", "emoji", "showInMenu", "order"] as const)
test(`Native command exclusion ignores non-handler metadata without property probes (${kind})`, () => {
  clearTelegramExtensionCommands(); let probes = 0;
  const dispose = registerTelegramCommand({ name: "native_metadata", handler() { probes++; } });
  const entry = findTelegramExtensionCommand("native_metadata")!;
  try {
    Object.defineProperty(entry, kind, { get() { probes++; throw Error("Not exclusion authority"); }, configurable: true });
    const proof = Commands.captureTelegramExtensionCommandExclusion("native_metadata"); assert.ok(proof); proof.assertCurrent(); assert.equal(probes, 0);
  } finally { dispose(); clearTelegramExtensionCommands(); }
});

for (const name of ["", "Native_origin", "/native_origin", " native_origin", "native_origin@bot", "template_unknown", "stop", null, {}, Symbol("not a name")])
test(`Native command exclusion accepts canonical enrolled names only (${typeof name}/${String(name)})`, () => {
  clearTelegramExtensionCommands(); const dispose = registerTelegramCommand({ name: "native_origin", handler() { assert.fail("No handler"); } });
  try { assert.equal(Commands.captureTelegramExtensionCommandExclusion(name as never), undefined); }
  finally { dispose(); clearTelegramExtensionCommands(); }
});

test("Native command exclusion pins handler at enrollment rather than first passive lookup", () => {
  clearTelegramExtensionCommands(); const original = () => {}, replacement = () => {};
  const dispose = registerTelegramCommand({ name: "native_birth", handler: original }), entry = findTelegramExtensionCommand("native_birth")!;
  try {
    entry.handler = replacement;
    assert.throws(() => Commands.captureTelegramExtensionCommandExclusion("native_birth"), /Command exclusion/);
    entry.handler = original;
    assert.throws(() => Commands.captureTelegramExtensionCommandExclusion("native_birth"), /Command exclusion/);
  } finally { dispose(); clearTelegramExtensionCommands(); }
});

test("Native command exclusion preserves plain records, data descriptors and original ordinary receiver", () => {
  clearTelegramExtensionCommands(); let effects = 0, receiver: unknown;
  const dispose = registerTelegramCommand({ name: "native_shape", handler() { effects++; receiver = this; } });
  try {
    const entry = findTelegramExtensionCommand("native_shape")!;
    assert.equal(Object.getPrototypeOf(entry), Object.prototype); assert.deepEqual(Reflect.ownKeys(entry), ["name", "description", "order", "showInMenu", "emoji", "handler", "selected"]);
    assert.deepEqual(Object.getOwnPropertyDescriptor(entry, "handler"), { value: entry.handler, configurable: true, writable: true, enumerable: true });
    const proof = Commands.captureTelegramExtensionCommandExclusion("native_shape"); assert.ok(proof); proof.assertCurrent(); assert.equal(effects, 0);
    entry.handler({ name: entry.name, args: "", async reply() {}, async enqueuePrompt() {} });
    assert.equal(receiver, entry); assert.equal(effects, 1); proof.assertCurrent();
  } finally { dispose(); clearTelegramExtensionCommands(); }
});

test("Native command exclusion does not upgrade structural legacy command records", async () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__", saved = globals[key]; let calls = 0;
  const legacy = { name: "native_legacy", handler() { calls++; }, selected: { prepare() { calls++; return { kind: "generated-prompt" as const, prompt: "legacy prompt" }; } }, order: 0, showInMenu: false };
  try {
    globals[key] = { commands: new Map([[legacy.name, legacy]]) };
    assert.equal(findTelegramExtensionCommand(legacy.name), legacy); assert.equal(Commands.captureTelegramExtensionCommandExclusion(legacy.name), undefined); assert.equal(calls, 0);
    const prepared = await prepareTelegramSelectedExtensionCommand({ name: legacy.name, args: "" }, { assertSourceCurrent() {}, assertRecipientCurrent() {} });
    assert.equal(prepared?.plan.kind, "generated-prompt"); prepared!.assertRegistrationCurrent(); assert.equal(calls, 1);
  } finally { globals[key] = saved; clearTelegramExtensionCommands(); }
});

for (const mode of ["proxy-root", "accessor-map"] as const)
test(`Native command exclusion preserves trusted structural registration getter/receiver behavior (${mode})`, () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__", saved = globals[key], map = new Map(); let gets = 0, descriptors = 0;
  const root = mode === "proxy-root" ? new Proxy({ commands: map }, { get(target, prop, receiver) { if (prop === "commands") gets++; return Reflect.get(target, prop, receiver); }, getOwnPropertyDescriptor(target, prop) { descriptors++; return Reflect.getOwnPropertyDescriptor(target, prop); } }) : Object.defineProperty({}, "commands", { get() { gets++; return map; }, configurable: true });
  let dispose: (() => void) | undefined;
  try {
    globals[key] = root; dispose = registerTelegramCommand({ name: "native_structural", handler() {} }); assert.equal(gets, 3); assert.equal(descriptors, 0);
    const before = gets; assert.equal(Commands.captureTelegramExtensionCommandExclusion("native_structural"), undefined); assert.equal(gets, before); assert.equal(descriptors, 0);
    dispose(); assert.equal(gets, before + 2); dispose = undefined;
  } finally { dispose?.(); globals[key] = saved; clearTelegramExtensionCommands(); }
});

for (const end of ["dispose", "clear"] as const)
test(`Native command exclusion explicit retirement cannot revive and stale disposer preserves replacement (${end})`, () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__", handler = () => {};
  const oldDispose = registerTelegramCommand({ name: "native_retire", handler }), registry = globals[key] as { commands: Map<string, unknown> }, old = registry.commands.get("native_retire");
  const proof = Commands.captureTelegramExtensionCommandExclusion("native_retire"); assert.ok(proof);
  if (end === "dispose") oldDispose(); else clearTelegramExtensionCommands();
  registry.commands.set("native_retire", old);
  assert.throws(() => Commands.captureTelegramExtensionCommandExclusion("native_retire"), /Command exclusion/); assert.throws(proof.assertCurrent, /Command exclusion/);
  registry.commands.delete("native_retire"); const replacementDispose = registerTelegramCommand({ name: "native_retire", handler });
  try { oldDispose(); const fresh = Commands.captureTelegramExtensionCommandExclusion("native_retire"); assert.ok(fresh); fresh.assertCurrent(); assert.throws(proof.assertCurrent, /Command exclusion/); }
  finally { replacementDispose(); clearTelegramExtensionCommands(); }
});

for (const kind of ["absent", "pseudo-map", "invalid-handler"] as const)
test(`Native command exclusion never creates or repairs foreign registry state (${kind})`, () => {
  clearTelegramExtensionCommands(); const globals = globalThis as unknown as Record<string, unknown>, key = "__piTelegramCommandRegistry__", saved = Object.getOwnPropertyDescriptor(globals, key)!;
  let dispose: (() => void) | undefined;
  try {
    if (kind === "absent") delete globals[key];
    if (kind === "pseudo-map") globals[key] = { commands: Object.create(Map.prototype) };
    if (kind === "invalid-handler") {
      dispose = registerTelegramCommand({ name: "native_invalid", handler: undefined as never });
      assert.throws(() => Commands.captureTelegramExtensionCommandExclusion("native_invalid"), /Command exclusion/); return;
    }
    const before = globals[key]; assert.equal(Commands.captureTelegramExtensionCommandExclusion("native_unknown"), undefined); assert.equal(globals[key], before);
  } finally { dispose?.(); Object.defineProperty(globals, key, saved); clearTelegramExtensionCommands(); }
});

for (const mode of ["live-entry", "dispose", "clear"] as const)
test(`Native command exclusion obsolete capture collects without another registry (${mode})`, async () => {
  clearTelegramExtensionCommands(); let dispose: (() => void) | undefined = registerTelegramCommand({ name: "native_collect", handler() {} }), entry: object | undefined = findTelegramExtensionCommand("native_collect"), proof = Commands.captureTelegramExtensionCommandExclusion("native_collect");
  assert.ok(entry); assert.ok(proof); proof.assertCurrent(); const weakEntry = new WeakRef(entry), weakProof = new WeakRef(proof);
  let currentDispose: (() => void) | undefined, current: ReturnType<typeof Commands.captureTelegramExtensionCommandExclusion>;
  try {
    if (mode !== "live-entry") {
      if (mode === "dispose") dispose(); else clearTelegramExtensionCommands();
      assert.throws(proof.assertCurrent, /Command exclusion/); dispose = undefined; entry = undefined;
      currentDispose = registerTelegramCommand({ name: "native_collect", handler() {} });
    }
    current = Commands.captureTelegramExtensionCommandExclusion("native_collect"); assert.ok(current); current.assertCurrent(); proof = undefined;
    const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    if (gc) {
      let collected = false;
      for (let i = 0; i < 60; i++) {
        await new Promise(resolve => setImmediate(resolve)); gc(); await new Promise(resolve => setImmediate(resolve));
        if (weakProof.deref() === undefined && (mode === "live-entry" || weakEntry.deref() === undefined)) { collected = true; break; }
      }
      assert.ok(collected); current.assertCurrent();
      console.log(JSON.stringify({ kind: "native-command-gc", mode, captureCollected: true, obsoleteEntryCollected: mode !== "live-entry", currentEnrollmentOwned: true }));
    }
  } finally { currentDispose?.(); dispose?.(); clearTelegramExtensionCommands(); }
});

test("Command helpers register disposable extension commands", () => {
  clearTelegramExtensionCommands();
  const dispose = registerTelegramCommand({
    name: "/fresh",
    handler: () => {},
  });
  assert.equal(findTelegramExtensionCommand("fresh")?.name, "fresh");
  assert.throws(
    () => registerTelegramCommand({ name: "fresh", handler: () => {} }),
    /already registered/,
  );
  dispose();
  assert.equal(findTelegramExtensionCommand("fresh"), undefined);
  clearTelegramExtensionCommands();
});

function createSelectedExtensionPreparationFixture() {
  clearTelegramExtensionCommands();
  const current = { source: true, recipient: true };
  const authority = {
    assertSourceCurrent() { if (!current.source) throw new Error("Source changed"); },
    assertRecipientCurrent() { if (!current.recipient) throw new Error("Recipient changed"); },
  };
  const command = { name: "producer", args: "exact arguments" };
  let handlerCalls = 0;
  const handler = () => { handlerCalls++; };
  return { command, current, authority, handler, handlerCalls: () => handlerCalls };
}

for (const kind of ["command-only", "generated-prompt"] as const) test(`Selected extension preparation snapshots ${kind} without execution or extra ports`, async () => {
  const f = createSelectedExtensionPreparationFixture();
  const calls: SelectedCommandExecution[] = [];
  const execute = (ctx: SelectedCommandExecution) => { calls.push(ctx); };
  const plan: PreparedSelectedCommand = kind === "command-only" ? { kind, execute } : { kind, prompt: "  exact normal prompt\n" };
  let input: SelectedPreparationInput | undefined, resume!: () => void;
  const selected = { async prepare(value: SelectedPreparationInput) {
    input = value;
    await new Promise<void>(resolve => { resume = resolve; });
    return plan;
  } };
  const dispose = registerTelegramCommand({ name: "/Producer", handler: f.handler, selected });
  try {
    // Caller-owned registration objects cannot replace the captured callback.
    selected.prepare = async () => assert.fail("Preparation callback must be captured at registration");
    const pending = prepareTelegramSelectedExtensionCommand(f.command, f.authority);
    assert.deepEqual(input, { name: "producer", args: "exact arguments" });
    assert.equal(Object.isFrozen(input), true);
    assert.deepEqual(Object.keys(input!), ["name", "args"]);
    f.command.args = "later caller mutation";
    resume();
    const prepared = await pending;
    assert.ok(prepared);
    assert.notEqual(prepared.plan, plan);
    assert.deepEqual(prepared.plan, plan);
    assert.equal(Object.isFrozen(prepared), true);
    assert.equal(Object.isFrozen(prepared.plan), true);
    if (plan.kind === "generated-prompt") plan.prompt = "changed after capture";
    else plan.execute = () => assert.fail("Captured execution must not change");
    assert.deepEqual(prepared.plan, kind === "command-only" ? { kind, execute } : { kind, prompt: "  exact normal prompt\n" });
    assert.deepEqual(calls, []);
    assert.equal(f.handlerCalls(), 0);
    // This fence intentionally has no original/source lifetime; detached replies will combine it with recipient authority.
    f.current.source = false;
    prepared.assertRegistrationCurrent();
    dispose();
    const replacement = registerTelegramCommand({ name: "producer", handler: f.handler, selected: { prepare: () => plan } });
    try { assert.throws(prepared.assertRegistrationCurrent, /registration changed/); }
    finally { replacement(); }
  } finally { dispose(); clearTelegramExtensionCommands(); }
});

for (const outcome of ["missing", "undefined", "throw", "invalid"] as const) test(`Selected extension preparation refuses ${outcome} without invoking ordinary handlers`, async () => {
  const f = createSelectedExtensionPreparationFixture();
  const invalid: unknown[] = [null, [], {}, { kind: "control", prompt: "text" }, { kind: "command-only" },
    { kind: "command-only", execute: "not callable" }, { kind: "generated-prompt", prompt: " \n" },
    { kind: "generated-prompt", prompt: 42 }, { kind: "generated-prompt", prompt: ["one", "two"] },
    { kind: "generated-prompt", prompt: "text", execute() {} },
    { kind: "command-only", execute() {}, prompt: "text" },
    { kind: "generated-prompt", prompt: "text", [Symbol("extra effect")]: () => {} },
    { get kind() { throw new Error("Invalid plan accessor"); } },
    { kind: "generated-prompt", get prompt() { throw new Error("Invalid payload accessor"); } }];
  const values = outcome === "invalid" ? invalid : [undefined];
  try {
    for (const value of values) {
      const dispose = registerTelegramCommand({ name: "producer", handler: f.handler, selected: outcome === "missing" ? undefined : {
        prepare: async () => { if (outcome === "throw") throw new Error("Producer refused"); return value as PreparedSelectedCommand | undefined; },
      } });
      try {
        assert.equal(await prepareTelegramSelectedExtensionCommand(f.command, f.authority), undefined);
        assert.equal(findTelegramExtensionCommand("producer")?.handler, f.handler);
        assert.equal(f.handlerCalls(), 0);
      } finally { dispose(); }
    }
    assert.equal(await prepareTelegramSelectedExtensionCommand({ name: "absent", args: "" }, f.authority), undefined);
  } finally { clearTelegramExtensionCommands(); }
});

for (const boundary of ["before", "await", "copy"] as const) for (const loss of ["source", "recipient", "registration"] as const)
  test(`Selected extension preparation refuses ${loss} loss at ${boundary}`, async () => {
    const f = createSelectedExtensionPreparationFixture();
    let calls = 0, resume!: () => void, replacement: (() => void) | undefined;
    const revoke = () => {
      if (loss !== "registration") f.current[loss] = false;
      else {
        dispose();
        replacement = registerTelegramCommand({ name: "producer", handler: f.handler, selected: { prepare: () => assert.fail("No replacement preparation") } });
      }
    };
    const plan = { kind: "generated-prompt" as const, get prompt() {
      if (boundary === "copy") revoke();
      return "prepared payload";
    } };
    const dispose = registerTelegramCommand({ name: "producer", handler: f.handler, selected: { prepare: async () => {
      calls++;
      if (boundary === "await") await new Promise<void>(resolve => { resume = resolve; });
      return plan;
    } } });
    try {
      if (boundary === "before") {
        if (loss === "registration") {
          // A guard may unregister synchronously before the producer can be invoked.
          f.authority.assertSourceCurrent = revoke;
        } else revoke();
      }
      const pending = prepareTelegramSelectedExtensionCommand(f.command, f.authority);
      if (boundary === "await") { revoke(); resume(); }
      assert.equal(await pending, undefined);
      assert.equal(calls, boundary === "before" ? 0 : 1);
      assert.equal(f.handlerCalls(), 0);
    } finally { dispose(); replacement?.(); clearTelegramExtensionCommands(); }
  });

for (const args of ["--internal", "--internal new", "--internal new forged", "--internal future forged", "--internal=new forged", "work --internal new forged", "--INTERNAL new forged", "--internalize new forged", "--internal new forged extra"]) {
  test(`Connect refuses unavailable or malformed internal dispatch without connection effects (${args})`, async () => {
    const harness = createCommandRegistrationApiHarness();
    const effects: string[] = [], notices: string[] = [];
    registerTelegramBridgeCommands(harness.api, {
      promptForConfig: async () => { effects.push("setup"); },
      getStatusLines: () => [],
      reloadConfig: async () => { effects.push("reload"); },
      hasBotToken: () => { effects.push("token"); return true; },
      startPolling: async () => { effects.push("start"); },
      stopPolling: async () => { effects.push("stop"); },
      updateStatus: () => { effects.push("status"); },
      getSessionGeneration: () => { effects.push("generation"); return 1; },
      activateProfileConfig: async () => { effects.push("profile"); return true; },
    });
    await getRequiredCommand(harness.commands, "telegram-connect").handler(args, createBridgeCommandContext(message => notices.push(message)));
    assert.deepEqual(effects, []);
    assert.deepEqual(notices, [TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE]);
  });
}

test("Connect keeps internal as an ordinary profile name", async () => {
  const harness = createCommandRegistrationApiHarness();
  const profiles: string[] = [];
  let starts = 0;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => assert.fail("Existing named profile must not enter setup"),
    getStatusLines: () => [], reloadConfig: async () => assert.fail("Do not activate default profile"),
    hasBotToken: () => true,
    startPolling: async () => { starts++; }, stopPolling: async () => {}, updateStatus() {},
    activateProfileConfig: async (_ctx, profile) => { profiles.push(profile); return true; },
  });
  for (const profile of ["internal", "new"])
    await getRequiredCommand(harness.commands, "telegram-connect").handler(profile, createBridgeCommandContext());
  assert.deepEqual(profiles, ["internal", "new"]);
  assert.equal(starts, 2);
});

test("Connect reports an unresolved token reference before prompting setup", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  const events: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {
      events.push("setup");
    },
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => false,
    getBotTokenDiagnostic: () =>
      "Telegram bot token environment variable WORK_BOT_TOKEN is not set.",
    startPolling: async () => {
      events.push("start");
    },
    stopPolling: async () => {},
    updateStatus: () => {},
  });
  const connect = getRequiredCommand(harness.commands, "telegram-connect");
  await connect.handler(
    "",
    createBridgeCommandContext((message) => notifications.push(message)),
  );
  assert.deepEqual(events, ["setup"]);
  assert.deepEqual(notifications, [
    "Telegram bot token environment variable WORK_BOT_TOKEN is not set.",
  ]);
});

test("Command helpers register pi setup and status commands", async () => {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {
      events.push("setup");
    },
    getStatusLines: options => [options?.verbose ? "view: full" : "view: summary"],
    reloadConfig: async () => {
      events.push("reload");
    },
    hasBotToken: () => false,
    startPolling: async () => {
      events.push("start");
    },
    stopPolling: async () => {
      events.push("stop");
    },
    updateStatus: () => {
      events.push("update-status");
    },
  });
  const notifications: string[] = [];
  const ctx = createBridgeCommandContext((message) => {
    notifications.push(message);
  });
  assert.deepEqual(
    [
      "telegram-setup",
      "telegram-status",
      "telegram-connect",
      "telegram-disconnect",
    ].map((name) => getRequiredCommand(harness.commands, name).description),
    [
      "<profile> — Configure Telegram bot token",
      "Show Telegram bridge status [full]",
      "[profile] [--leader] [--name <Thread name>] — Start Telegram bridge",
      "Stop Telegram and delete current thread in Threaded Mode",
    ],
  );
  await getRequiredCommand(harness.commands, "telegram-setup").handler("", ctx);
  await getRequiredCommand(harness.commands, "telegram-status").handler(
    "",
    ctx,
  );
  assert.deepEqual(events, ["setup"]);
  const status = getRequiredCommand(harness.commands, "telegram-status");
  assert.deepEqual(notifications, ["view: summary"]);
  for (const args of ["full", "--debug", "debug", "--verbose", "verbose"]) {
    await status.handler(args, ctx);
    assert.equal(notifications.at(-1), "view: full");
  }
  await assert.rejects(async () => status.handler("full bad", ctx), /Usage:/);
  await status.handler("full", { ...ctx, mode: "tui", hasUI: true,
    ui: { ...ctx.ui, theme: { fg: (key: string, value: string) => key + ":" + value } },
  } as typeof ctx);
  assert.equal(notifications.at(-1), "dim:view: full");
  assert.equal(harness.commands.has("telegram-name"), false);
});

test("Connect rejects legacy as= Thread naming and points to --name", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  let starts = 0;
  let statusUpdates = 0;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {},
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => true,
    startPolling: async () => {
      starts += 1;
    },
    stopPolling: async () => {},
    updateStatus: () => {
      statusUpdates += 1;
    },
  });

  const connect = getRequiredCommand(harness.commands, "telegram-connect");
  const ctx = createBridgeCommandContext((message) => {
    notifications.push(message);
  });
  await connect.handler("as=Navigator", ctx);
  await connect.handler("work as=Navigator", ctx);

  assert.equal(starts, 0);
  assert.equal(statusUpdates, 2);
  assert.deepEqual(notifications, [
    "Use --name <Thread name> to name the Telegram Thread.",
    "Use --name <Thread name> to name the Telegram Thread.",
  ]);
});

test("Connect --leader reuses the requested connection or connects once before requesting leadership", async () => {
  const harness = createCommandRegistrationApiHarness(), events: string[] = [], notices: string[] = [];
  let connected = true, refused = false;
  const ctx = createBridgeCommandContext(message => notices.push(message), () => assert.fail("Unexpected takeover"));
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => assert.fail(), getStatusLines: () => [], hasBotToken: () => true,
    reloadConfig: async () => { events.push("default"); }, stopPolling: async () => {}, updateStatus() {},
    activateProfileConfig: async (_, name) => { events.push(name); return true; },
    isConnected: (_, name) => connected && name === "work",
    startPolling: () => { events.push("start"); return { ok: !refused, canTakeover: refused }; },
    connectThreadName: { cancel() {}, validate: () => undefined, request: (_, name) => events.push(name) },
    requestLeadership: async current => { assert.equal(current, ctx); events.push("leader"); return "Already leader."; },
  });
  const connect = getRequiredCommand(harness.commands, "telegram-connect");
  await connect.handler("work --leader --name My --leader", ctx);
  assert.deepEqual(events.splice(0), ["My --leader", "leader"]);
  assert.equal(notices.at(-1), "Already leader.");
  connected = false;
  for (const prefix of ["", "default ", "work "]) {
    await connect.handler(prefix + "--leader", ctx);
    assert.deepEqual(events.splice(0), [prefix.trim() || "default", "start", "leader"]);
  }
  refused = true;
  await connect.handler("--leader", ctx);
  assert.deepEqual(events.splice(0), ["default", "start"]);
  await connect.handler("--leader --leader", ctx);
  assert.deepEqual(events, []);
});

test("Connect --leader without transfer support refuses before activation", async () => {
  const harness = createCommandRegistrationApiHarness(), notices: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => assert.fail(), getStatusLines: () => [], hasBotToken: () => true,
    reloadConfig: async () => assert.fail(), stopPolling: async () => {}, updateStatus() {},
    startPolling: () => assert.fail(),
  });
  await getRequiredCommand(harness.commands, "telegram-connect").handler("--leader", createBridgeCommandContext(m => notices.push(m)));
  assert.match(notices.join(" "), /unavailable/i);
});

test("Connect --name arguments keep the profile prefix and consume the rest of the line", () => {
  const parse = Commands.parseTelegramConnectArguments;
  assert.deepEqual(parse(""), { profileArgs: "" });
  assert.deepEqual(parse("work"), { profileArgs: "work" });
  assert.deepEqual(parse("--name abc"), { profileArgs: "", threadName: "abc" });
  assert.deepEqual(parse("--name=abc"), { profileArgs: "", threadName: "abc" });
  assert.deepEqual(parse("work --name My Project"), {
    profileArgs: "work",
    threadName: "My Project",
  });
  assert.deepEqual(parse('work --name "My Project"'), {
    profileArgs: "work",
    threadName: "My Project",
  });
  assert.deepEqual(parse("--NAME abc"), { profileArgs: "", threadName: "abc" });
  assert.deepEqual(parse("work --name"), { profileArgs: "work", threadName: "" });
  assert.deepEqual(parse("--named abc"), { profileArgs: "--named abc" });
});

test("Connect --name validates before connecting and requests the name only after success", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  const events: string[] = [];
  let result: { ok: boolean; message?: string } | undefined;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {},
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => true,
    startPolling: async () => {
      events.push("start");
      return result;
    },
    stopPolling: async () => {},
    updateStatus: () => {},
    activateProfileConfig: async (_ctx, profileName) => {
      events.push(`profile:${profileName}`);
      return true;
    },
    connectThreadName: {
      validate: (name) => (name === "Z" ? "reserved" : undefined),
      request: (_ctx, name) => events.push(`request:${name}`),
      cancel: () => events.push("cancel"),
    },
  });
  const connect = getRequiredCommand(harness.commands, "telegram-connect");
  const ctx = createBridgeCommandContext((message) => {
    notifications.push(message);
  });

  await connect.handler("--name Z", ctx);
  await connect.handler("--name", ctx);
  assert.deepEqual(events, []);
  assert.deepEqual(notifications, [
    "reserved",
    Commands.TELEGRAM_CONNECT_NAME_USAGE,
  ]);

  await connect.handler("work --name My Project", ctx);
  assert.deepEqual(events, [
    "cancel",
    "profile:work",
    "start",
    "request:My Project",
  ]);

  events.length = 0;
  result = { ok: false, message: "refused" };
  await connect.handler("--name abc", ctx);
  assert.deepEqual(events, ["cancel", "start"]);

  events.length = 0;
  result = undefined;
  await connect.handler("", ctx);
  assert.deepEqual(events, ["cancel", "start"]);
});

test("Connect --name reports unavailable support without connecting", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  let starts = 0;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {},
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => true,
    startPolling: async () => {
      starts += 1;
    },
    stopPolling: async () => {},
    updateStatus: () => {},
  });
  const connect = getRequiredCommand(harness.commands, "telegram-connect");
  await connect.handler(
    "--name abc",
    createBridgeCommandContext((message) => notifications.push(message)),
  );
  assert.equal(starts, 0);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0] ?? "", /unavailable/);
});

function createConnectThreadNameHarness(
  options: {
    threadModeDisabled?: boolean;
    rename?: Commands.TelegramThreadDisplayNameRenamePort;
    timeoutMs?: number;
  } = {},
) {
  let target: { chatId: number; threadId?: number } | undefined;
  let current = true, profile = "default";
  const renames: Array<{ target: unknown; name: string }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const runtime = Commands.createTelegramConnectThreadNameRuntime<string>({
    getLocalTarget: () => target,
    isThreadModeDisabled: () => options.threadModeDisabled === true,
    rename:
      options.rename ??
      (async (renameTarget, name) => {
        renames.push({ target: renameTarget, name });
        return { ok: true, threadName: name };
      }),
    validate: () => undefined,
    captureConnection() {
      const expected = profile;
      return () => current && profile === expected;
    },
    notify: (_ctx, message, level) => notifications.push({ message, level }),
    timeoutMs: options.timeoutMs ?? 60_000,
  });
  return {
    runtime,
    renames,
    notifications,
    setTarget(next: typeof target) {
      target = next;
      runtime.onTargetChanged();
    },
    loseSession() {
      current = false;
    },
    changeProfile() {
      profile = "replacement";
    },
  };
}

const settleMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("Connect Thread name applies once when the local Thread target appears", async () => {
  const harness = createConnectThreadNameHarness();
  harness.runtime.request("ctx", "My Project");
  await settleMicrotasks();
  assert.deepEqual(harness.renames, []);

  harness.setTarget({ chatId: 7 });
  await settleMicrotasks();
  assert.deepEqual(harness.renames, []);

  harness.setTarget({ chatId: 7, threadId: 42 });
  harness.setTarget({ chatId: 7, threadId: 42 });
  await settleMicrotasks();
  assert.deepEqual(harness.renames, [
    { target: { chatId: 7, threadId: 42 }, name: "My Project" },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: 'Telegram Thread named "My Project".', level: "info" },
  ]);

  harness.setTarget({ chatId: 7, threadId: 43 });
  await settleMicrotasks();
  assert.equal(harness.renames.length, 1);
});

test("Connect Thread name applies immediately to an existing target and reports rename failures", async () => {
  const harness = createConnectThreadNameHarness({
    rename: async () => ({ ok: false, message: "Leader is busy." }),
  });
  harness.setTarget({ chatId: 7, threadId: 42 });
  harness.runtime.request("ctx", "abc");
  await settleMicrotasks();
  assert.deepEqual(harness.notifications, [
    {
      message: "Telegram Thread name was not applied: Leader is busy.",
      level: "warning",
    },
  ]);
});

test("Connect Thread name is dropped after session replacement or cancel", async () => {
  const replaced = createConnectThreadNameHarness();
  replaced.runtime.request("ctx", "abc");
  replaced.loseSession();
  replaced.setTarget({ chatId: 7, threadId: 42 });
  await settleMicrotasks();
  assert.deepEqual(replaced.renames, []);
  assert.deepEqual(replaced.notifications, []);

  const cancelled = createConnectThreadNameHarness();
  cancelled.runtime.request("ctx", "abc");
  cancelled.runtime.cancel();
  cancelled.setTarget({ chatId: 7, threadId: 42 });
  await settleMicrotasks();
  assert.deepEqual(cancelled.renames, []);
});

for (const invalidation of ["supersede", "disconnect", "session", "profile", "target-round-trip"] as const)
for (const boundary of ["before-effect", "after-effect"] as const)
test(`Connect Thread name cannot use or report obsolete authority (${invalidation}/${boundary})`, async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const effects: string[] = [];
  const harness = createConnectThreadNameHarness({ async rename(_target, name, options) {
    assert.equal(options?.source, "connect");
    assert.ok(options.assertAuthority);
    if (name === "Original" && boundary === "before-effect") {
      entered.resolve(); await release.promise;
    }
    options.assertAuthority(); effects.push(name);
    if (name === "Original" && boundary === "after-effect") {
      entered.resolve(); await release.promise;
    }
    return { ok: true, threadName: name };
  } });
  harness.setTarget({ chatId: 7, threadId: 42 });
  harness.runtime.request("ctx", "Original");
  await entered.promise;
  if (invalidation === "supersede") harness.runtime.request("ctx", "Replacement");
  if (invalidation === "disconnect") harness.runtime.cancel();
  if (invalidation === "session") harness.loseSession();
  if (invalidation === "profile") harness.changeProfile();
  if (invalidation === "target-round-trip") {
    harness.setTarget({ chatId: 7, threadId: 43 });
    harness.setTarget({ chatId: 7, threadId: 42 });
  }
  release.resolve(); await settleMicrotasks();
  assert.deepEqual(effects, [...(boundary === "after-effect" ? ["Original"] : []), ...(invalidation === "supersede" ? ["Replacement"] : [])]);
  assert.deepEqual(harness.notifications, invalidation === "supersede"
    ? [{ message: 'Telegram Thread named "Replacement".', level: "info" }] : []);
});

test("Connect Thread name refuses classic mode and times out without a Thread", async () => {
  const classic = createConnectThreadNameHarness({ threadModeDisabled: true });
  classic.runtime.request("ctx", "abc");
  await settleMicrotasks();
  assert.deepEqual(classic.renames, []);
  assert.match(classic.notifications[0]?.message ?? "", /Threaded Mode is off/);

  const waiting = createConnectThreadNameHarness({ timeoutMs: 5 });
  waiting.runtime.request("ctx", "abc");
  await new Promise((resolve) => setTimeout(resolve, 20));
  waiting.setTarget({ chatId: 7, threadId: 42 });
  await settleMicrotasks();
  assert.deepEqual(waiting.renames, []);
  assert.match(
    waiting.notifications[0]?.message ?? "",
    /no Workspace Thread became available/,
  );
});

test("Bare and explicit default setup/connect commands select the same profile", async () => {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async (_ctx, profileName) => {
      events.push(`setup:${profileName ?? "default"}`);
    },
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => true,
    startPolling: async () => {
      events.push("start");
    },
    stopPolling: async () => {},
    updateStatus: () => {},
    activateDefaultProfileConfig: async () => {
      events.push("activate:default");
    },
    activateProfileConfig: async (_ctx, profileName) => {
      events.push(`unexpected:${profileName}`);
      return false;
    },
  });
  const ctx = createBridgeCommandContext();
  const setup = getRequiredCommand(harness.commands, "telegram-setup");
  const connect = getRequiredCommand(harness.commands, "telegram-connect");

  await setup.handler("", ctx);
  await setup.handler("default", ctx);
  await connect.handler("", ctx);
  await connect.handler("default", ctx);

  assert.deepEqual(events, [
    "setup:default",
    "setup:default",
    "activate:default",
    "start",
    "activate:default",
    "start",
  ]);
});

test("Connect checks original context admission before reading an already stale session manager", async () => {
  const harness = createCommandRegistrationApiHarness();
  let reads = 0, effects = 0;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => { effects++; }, getStatusLines: () => [], reloadConfig: async () => { effects++; },
    hasBotToken: () => true, startPolling: async () => { effects++; }, stopPolling: async () => {}, updateStatus() {},
    isContextCurrent: () => false,
  });
  const ctx = createBridgeCommandContext();
  Object.defineProperty(ctx, "sessionManager", { get() { reads++; throw new Error("Stale SDK context"); } });
  await getRequiredCommand(harness.commands, "telegram-connect").handler("", ctx);
  assert.equal(reads, 0); assert.equal(effects, 0);
});

for (const fault of ["none", "intent", "session", "caught-loss"] as const)
test(`Connect carries its original command admission into startup (${fault})`, async () => {
  const { createTelegramConnectionIntentRuntime } = await import("../lib/lifecycle.ts");
  const harness = createCommandRegistrationApiHarness(), intent = createTelegramConnectionIntentRuntime({ store: {} });
  let session = "original", effects = 0, contexts = 0, entered!: () => void, release!: () => void, assertOriginal: (() => void) | undefined;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {}, getStatusLines: () => [], reloadConfig: async () => {}, hasBotToken: () => true,
    async startPolling(_ctx, options) {
      assertOriginal = options?.assertAuthority; entered(); await gate; assert.ok(assertOriginal);
      if (fault !== "caught-loss") { assertOriginal(); effects++; }
      return { ok: true };
    },
    stopPolling: async () => {}, updateStatus() {}, isContextCurrent: () => true, connectionIntent: intent,
    queueAgentConnectionContext() { contexts++; },
  });
  const ctx = createBridgeCommandContext();
  Object.defineProperty(ctx, "sessionManager", { value: { getSessionId: () => session } });
  const pending = getRequiredCommand(harness.commands, "telegram-connect").handler("", ctx);
  try {
    await waiting;
    if (fault === "intent") intent.suspend({ reason: "resume", cwd: "/repo", targetSessionFile: "/destination", connected: false });
    if (fault === "session") session = "replacement";
    if (fault === "caught-loss") { session = "replacement"; assert.throws(assertOriginal!); session = "original"; }
    release(); await pending;
    assert.equal(effects, fault === "none" ? 1 : 0);
    assert.equal(contexts, fault === "none" ? 1 : 0, "A producer's caught refusal and successful return cannot republish connected context");
  } finally { release(); await pending; }
});

test("Connect fences invalidated Pi getters and preserves pending intent before inspecting the command context", async () => {
  const { createTelegramConnectionIntentRuntime } = await import("../lib/lifecycle.ts");
  const cases = (["config", "polling", "polling-error"] as const)
    .flatMap((phase) => [false, true].map((withIntent) => ({ phase, withIntent })));
  for (const { phase, withIntent } of cases) {
    const store = {};
    const connectionIntent = withIntent ? createTelegramConnectionIntentRuntime({ store }) : undefined;
    const harness = createCommandRegistrationApiHarness();
    const notifications: string[] = [];
    const events: string[] = [];
    let current = true;
    let generation = 1;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    registerTelegramBridgeCommands(harness.api, {
      promptForConfig: async () => { events.push("setup"); },
      getStatusLines: () => [],
      reloadConfig: async () => {
        events.push("config");
        if (phase === "config") await pending;
      },
      hasBotToken: () => true,
      startPolling: async () => {
        events.push("polling");
        if (phase !== "config") await pending;
        if (phase === "polling-error") {
          throw new Error("This extension ctx is stale after session replacement");
        }
        return { ok: true, message: "Telegram bridge connected." };
      },
      stopPolling: async () => {},
      queueAgentConnectionContext: () => { events.push("context"); },
      updateStatus: () => { events.push("status"); },
      isContextCurrent: (ctx) => !!ctx.sessionManager,
      getSessionGeneration: () => generation,
      connectionIntent,
    });
    const ctx = createBridgeCommandContext((message) => {
      if (!current) throw new Error("This extension ctx is stale after session replacement");
      notifications.push(message);
    });
    Object.defineProperty(ctx, "sessionManager", {
      get() {
        if (!current) throw new Error("This extension ctx is stale after session replacement");
        return {};
      },
    });
    const command = getRequiredCommand(harness.commands, "telegram-connect").handler("", ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    connectionIntent?.suspend({ reason: "resume", cwd: "/repo",
      targetSessionFile: "/destination.jsonl", connected: false });
    current = false;
    generation += 1;
    release();
    await command;
    assert.deepEqual(events, phase === "config" ? ["config"] : ["config", "polling"]);
    assert.deepEqual(notifications, []);
    if (withIntent) {
      assert.ok(createTelegramConnectionIntentRuntime({ store }).resume({ reason: "resume",
        cwd: "/repo", sessionFile: "/destination.jsonl" }));
    }
  }
});

test("Command helpers register pi connect and disconnect commands", async () => {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  let hasToken = false;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {
      events.push("setup");
    },
    getStatusLines: () => [],
    reloadConfig: async () => {
      events.push("reload");
    },
    hasBotToken: () => hasToken,
    startPolling: async () => {
      events.push("start");
    },
    stopPolling: async () => {
      events.push("stop");
    },
    queueAgentConnectionContext: (connected) => {
      events.push(`context:${connected ? "connected" : "disconnected"}`);
    },
    updateStatus: () => {
      events.push("update-status");
    },
  });
  const ctx = createBridgeCommandContext();
  await getRequiredCommand(harness.commands, "telegram-connect").handler(
    "",
    ctx,
  );
  hasToken = true;
  await getRequiredCommand(harness.commands, "telegram-connect").handler(
    "",
    ctx,
  );
  await getRequiredCommand(harness.commands, "telegram-disconnect").handler(
    "",
    ctx,
  );
  assert.deepEqual(events, [
    "reload",
    "setup",
    "reload",
    "start",
    "context:connected",
    "update-status",
    "stop",
    "context:disconnected",
    "update-status",
  ]);
});

test("Command helpers confirm destructive Threaded Mode disconnects", async () => {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  const prompts: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => undefined,
    getStatusLines: () => [],
    reloadConfig: async () => undefined,
    hasBotToken: () => true,
    startPolling: async () => undefined,
    stopPolling: async () => {
      events.push("stop");
    },
    getDisconnectThreadName: () => "Cinder",
    updateStatus: () => {
      events.push("status");
    },
  });
  const command = getRequiredCommand(
    harness.commands,
    "telegram-disconnect",
  );
  const cancelled = createBridgeCommandContext(
    () => undefined,
    (_title, prompt) => {
      prompts.push(prompt);
      return false;
    },
  );
  await command.handler("", cancelled);
  assert.deepEqual(events, ["status"]);
  assert.match(prompts[0] ?? "", /Cinder/);
  assert.match(prompts[0] ?? "", /Delete Telegram thread/);

  const confirmed = createBridgeCommandContext(
    () => undefined,
    () => true,
  );
  await command.handler("", confirmed);
  assert.deepEqual(events, ["status", "stop", "status"]);
});

test("Command helpers keep failed disconnects actionable and retryable", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  const diagnostics: unknown[] = [];
  let statusUpdates = 0;
  registerTelegramBridgeCommands(harness.api, {
    recordConnectionEvent: (error) => { diagnostics.push(error); },
    promptForConfig: async () => undefined,
    getStatusLines: () => [],
    reloadConfig: async () => undefined,
    hasBotToken: () => true,
    startPolling: async () => undefined,
    stopPolling: async () => {
      throw new Error("Telegram thread deletion was not confirmed");
    },
    updateStatus: () => {
      statusUpdates += 1;
    },
  });
  const command = getRequiredCommand(
    harness.commands,
    "telegram-disconnect",
  );
  const ctx = createBridgeCommandContext((message) => {
    notifications.push(message);
  });

  await command.handler("", ctx);
  assert.equal(statusUpdates, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0] ?? "", /keep Pi open/);
  assert.match(notifications[0] ?? "", /telegram-status --debug/);
  assert.match(String(diagnostics[0]), /deletion was not confirmed/);
  assert.ok(!notifications[0]!.includes("deletion was not confirmed"));
});



test("Connection failures keep opaque details in redacted diagnostics, never the TUI", async () => {
  const { createTelegramRuntimeEventRecorder } = await import("../lib/status.ts");
  for (const phase of ["config", "polling", "result"] as const) {
    const harness = createCommandRegistrationApiHarness();
    const notices: string[] = [];
    const recorder = createTelegramRuntimeEventRecorder({ getBotToken: () => "123:secret" });
    const detail = "This extension ctx is stale after session replacement. token 123:secret; use captured withSession internals";
    registerTelegramBridgeCommands(harness.api, {
      promptForConfig: async () => {}, getStatusLines: () => [], hasBotToken: () => true,
      reloadConfig: async () => { if (phase === "config") throw new Error(detail); },
      startPolling: async () => {
        if (phase === "polling") throw new Error(detail);
        return { ok: false, message: detail };
      }, stopPolling: async () => {}, updateStatus() {},
      recordConnectionEvent: (error, eventPhase) => recorder.record("connection", error, { phase: eventPhase }),
    });
    await getRequiredCommand(harness.commands, "telegram-connect").handler("",
      createBridgeCommandContext((text) => { notices.push(text); }));
    assert.deepEqual(notices, ["Telegram connection failed. Check /telegram-status --debug."]);
    const diagnostics = JSON.stringify(recorder.getEvents());
    assert.match(diagnostics, /withSession/);
    assert.match(diagnostics, /redacted-token/);
    assert.ok(!diagnostics.includes("123:secret"));
  }
});

test("Connection recovery diagnostics preserve native issuance and guard refusals without retry advice", async () => {
  const Status = await import("../lib/status.ts");
  const { TelegramFileTransactionGuardError } = await import("../lib/locks.ts");
  const { TelegramBusLocalAuthorityError } = await import("../lib/bus.ts");
  const { TelegramApiAuthorityError, TelegramApiCommitUnknownError } = await import("../lib/telegram-api.ts");
  const generic = "Telegram connection failed. Check /telegram-status --debug.";
  const unconfirmed = "Telegram request outcome is unconfirmed. Do not repeat it; check /telegram-status --debug.";
  const cases: Array<{ error: Error; notice: string; details: Record<string, unknown> }> = [];
  for (const reason of ["invalid-layout", "invalid-owner", "unavailable-owner"] as const)
    for (const phase of ["acquire", "release"] as const)
      cases.push({ error: new TelegramFileTransactionGuardError("/private/fetch failed/123:secret", reason, { phase }),
        notice: "Telegram state guard cannot be verified. Connection blocked. Check /telegram-status --debug.",
        details: { errorCode: "guard-unverifiable", guardReason: reason, guardPhase: phase } });
  for (const requestIssued of [false, true])
    for (const error of [new TelegramApiAuthorityError(requestIssued), new TelegramBusLocalAuthorityError(requestIssued)])
      cases.push({ error, notice: requestIssued ? unconfirmed : generic, details: { requestIssued } });
  cases.push({ error: new TelegramApiCommitUnknownError("createForumTopic", Object.assign(new Error("fetch failed 123:secret"), { code: "ETIMEDOUT" })),
    notice: unconfirmed, details: { outcome: "commit-unknown" } });
  for (const faultAt of ["config", "polling"] as const)
    for (const { error, notice, details } of cases) {
      const harness = createCommandRegistrationApiHarness(), notices: string[] = [];
      const recorder = Status.createTelegramRuntimeEventRecorder({ getBotToken: () => "123:secret" });
      let starts = 0, stops = 0;
      registerTelegramBridgeCommands(harness.api, {
        promptForConfig: async () => {}, getStatusLines: () => [], hasBotToken: () => true,
        reloadConfig: async () => { if (faultAt === "config") throw error; },
        startPolling: async () => { starts++; throw error; }, stopPolling: async () => { stops++; }, updateStatus() {},
        recordConnectionEvent: (original, phase) => {
          assert.equal(original, error, "Presentation must retain the original producer error");
          recorder.record("connection", original, { phase });
        },
      });
      await getRequiredCommand(harness.commands, "telegram-connect").handler("", createBridgeCommandContext(text => { notices.push(text); }));
      assert.deepEqual(notices, [notice]);
      const events = recorder.getEvents();
      assert.equal(events.length, 1);
      assert.deepEqual(events[0]!.details, { phase: "connect", ...details });
      const debug = Status.buildTelegramRuntimeEventLines(events).join("\n");
      assert.doesNotMatch(JSON.stringify(events), /123:secret/);
      assert.deepEqual(parseYaml(debug).recent[0].details, { phase: "connect", ...details });
      assert.doesNotMatch(notice, /private|secret|Retry \/telegram-connect|takeover|reset/iu);
      assert.equal(starts, faultAt === "config" ? 0 : 1);
      assert.equal(stops, 0, "Diagnostic classification grants no reset, stop or retry effect");
    }
});

test("Delayed disconnect errors never touch replaced Pi context getters", async () => {
  const harness = createCommandRegistrationApiHarness();
  let generation = 1;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {}, getStatusLines: () => [], reloadConfig: async () => {},
    hasBotToken: () => true, startPolling: async () => {},
    stopPolling: async () => { await pending; throw new Error("disconnect failed"); },
    updateStatus() { assert.fail("No stale status publication"); },
    getSessionGeneration: () => generation,
    isContextCurrent: () => { assert.equal(generation, 1, "Generation checked before context"); return true; },
  });
  const command = getRequiredCommand(harness.commands, "telegram-disconnect").handler("",
    createBridgeCommandContext(() => { assert.fail("No stale notice"); }));
  generation++;
  release();
  await command;
});

test("Connect diagnoses unrelated startup errors without a raw Pi error banner", async () => {
  const harness = createCommandRegistrationApiHarness();
  const notifications: string[] = [];
  const diagnostics: unknown[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => undefined,
    getStatusLines: () => [],
    reloadConfig: async () => undefined,
    hasBotToken: () => true,
    startPolling: async () => {
      throw new Error("network unavailable");
    },
    stopPolling: async () => undefined,
    recordConnectionEvent: (error) => { diagnostics.push(error); },
    updateStatus: () => undefined,
  });

  await getRequiredCommand(harness.commands, "telegram-connect").handler(
    "", createBridgeCommandContext((text) => { notifications.push(text); }),
  );
  assert.deepEqual(notifications, ["Telegram network unavailable. Retry /telegram-connect."]);
  assert.ok(diagnostics.some((error) => String(error).includes("network unavailable")));
});


test("Command helpers move pi polling ownership after confirmation", async () => {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => undefined,
    getStatusLines: () => [],
    reloadConfig: async () => {
      events.push("reload");
    },
    hasBotToken: () => true,
    startPolling: async (_ctx, options) => {
      events.push(options?.force ? "start-force" : "start");
      return options?.force
        ? { ok: true, message: "connected" }
        : { ok: false, canTakeover: true, message: "active elsewhere" };
    },
    stopPolling: async () => undefined,
    updateStatus: () => {
      events.push("update-status");
    },
  });
  const notifications: string[] = [];
  const ctx = createBridgeCommandContext(
    (message) => {
      notifications.push(message);
    },
    () => {
      events.push("confirm");
      return true;
    },
  );
  await getRequiredCommand(harness.commands, "telegram-connect").handler(
    "",
    ctx,
  );
  assert.deepEqual(events, [
    "reload",
    "start",
    "confirm",
    "start-force",
    "update-status",
  ]);
  assert.deepEqual(notifications, ["connected"]);
});

test("Command helpers parse slash commands with args", () => {
  assert.deepEqual(parseTelegramCommand(" /Model@DemoBot  claude opus "), {
    name: "model",
    args: "claude opus",
  });
  assert.deepEqual(parseTelegramCommand("/status"), {
    name: "status",
    args: "",
  });
});

test("Command helpers ignore non-command input and empty names", () => {
  assert.equal(parseTelegramCommand("hello /status"), undefined);
  assert.equal(parseTelegramCommand("/"), undefined);
});

test("Command helpers resolve message reply targets", () => {
  assert.deepEqual(
    getTelegramCommandMessageTarget({ chat: { id: 1 }, message_id: 2 }),
    { chatId: 1, replyToMessageId: 2, threadId: undefined },
  );
  assert.deepEqual(
    getTelegramCommandMessageTarget({
      chat: { id: 1 },
      message_id: 2,
      message_thread_id: 42,
    }),
    { chatId: 1, replyToMessageId: 2, threadId: 42 },
  );
});

test("Command control enqueue adapter builds and enqueues control items", async () => {
  const calls: string[] = [];
  const enqueueControlItem = createTelegramCommandControlEnqueueAdapter<string>(
    {
      createControlItem: (options) => ({
        kind: "control",
        queueLane: "control",
        queueOrder: 0,
        laneOrder: 0,
        chatId: options.chatId,
        replyToMessageId: options.replyToMessageId,
        controlType: options.controlType,
        statusSummary: options.statusSummary,
        execute: options.execute,
      }),
      enqueueControlItem: (item, ctx) => {
        calls.push(`${item.controlType}:${item.statusSummary}:${ctx}`);
        void item.execute(ctx);
      },
    },
  );
  enqueueControlItem(
    { chatId: 7, replyToMessageId: 11 },
    "ctx",
    "status",
    "⚡ status",
    async (ctx) => {
      calls.push(`execute:${ctx}`);
    },
  );
  assert.deepEqual(calls, ["status:⚡ status:ctx", "execute:ctx"]);
});

test("Command target queue runtime binds control queue and chat targets", async () => {
  const calls: string[] = [];
  const runtime = createTelegramCommandTargetQueueRuntime<
    { chat: { id: number }; message_id: number },
    string
  >({
    createControlItem: (options) => ({
      kind: "control",
      queueLane: "control",
      queueOrder: 0,
      laneOrder: 0,
      chatId: options.chatId,
      replyToMessageId: options.replyToMessageId,
      controlType: options.controlType,
      statusSummary: options.statusSummary,
      ...(options.admissionReceipts
        ? { admissionReceipts: options.admissionReceipts }
        : {}),
      execute: options.execute,
    }),
    appendControlItem: (item, ctx) => {
      calls.push(`append:${item.chatId}:${item.replyToMessageId}:${ctx}`);
      void item.execute(ctx);
    },
    dispatchNextQueuedTelegramTurn: (ctx) => {
      calls.push(`dispatch:${ctx}`);
    },
    showStatus: async () => {},
    openModelMenu: async () => {},
    sendTextReply: async () => {},
  });
  runtime.enqueueControlItem(
    { chat: { id: 7 }, message_id: 11 },
    "ctx",
    "status",
    "⚡ status",
    async (ctx) => {
      calls.push(`execute:${ctx}`);
    },
  );
  assert.deepEqual(calls, ["append:7:11:ctx", "execute:ctx", "dispatch:ctx"]);
});

test("Command target queue runtime binds source ids to exact control receipts", () => {
  const events: string[] = [];
  const queuedReceipts: unknown[] = [];
  const reportedReceipts: unknown[] = [];
  const runtime = createTelegramCommandTargetQueueRuntime<
    {
      chat: { id: number };
      message_id: number;
      pi_telegram_source_update_id?: number;
    },
    string
  >({
    createControlItem: (options) => ({
      kind: "control",
      queueLane: "control",
      queueOrder: 0,
      laneOrder: 0,
      chatId: options.chatId,
      replyToMessageId: options.replyToMessageId,
      controlType: options.controlType,
      statusSummary: options.statusSummary,
      ...(options.admissionReceipts
        ? { admissionReceipts: options.admissionReceipts }
        : {}),
      execute: options.execute,
    }),
    appendControlItem: (item) => {
      events.push("append");
      queuedReceipts.push(item.admissionReceipts);
    },
    dispatchNextQueuedTelegramTurn: () => { events.push("dispatch"); },
    getAdmissionScope: () => "profile-a:bot-a",
    getAdmissionJournalBinding: () => "source-journal",
    onControlQueued: (_message, receipt) => {
      events.push("report");
      reportedReceipts.push(receipt);
    },
    showStatus: async () => {},
    openModelMenu: async () => {},
    sendTextReply: async () => {},
  });

  runtime.enqueueControlItem(
    {
      chat: { id: 7 },
      message_id: 11,
      pi_telegram_source_update_id: 91,
    },
    "ctx",
    "status",
    "status",
    async () => {},
  );
  assert.deepEqual(events, ["append", "report", "dispatch"]);
  assert.deepEqual(queuedReceipts, [reportedReceipts]);
  assert.equal((reportedReceipts[0] as Queue.TelegramQueueAdmissionReceipt).journalBindingKey, "source-journal");
  assert.deepEqual(
    (reportedReceipts[0] as { sourceUpdateIds: number[] }).sourceUpdateIds,
    [91],
  );
});

test("Command target runtime binds chat reply targets to command ports", async () => {
  const calls: string[] = [];
  const runtime = createTelegramCommandTargetRuntime<
    { chat: { id: number }; message_id: number },
    string
  >({
    enqueueControlItem: (target, ctx, controlType, statusSummary, execute) => {
      calls.push(
        `enqueue:${target.chatId}:${target.replyToMessageId}:${ctx}:${controlType}:${statusSummary}`,
      );
      void execute(ctx);
    },
    showStatus: async (chatId, replyToMessageId, ctx, threadId) => {
      calls.push(`status:${chatId}:${replyToMessageId}:${ctx}:${threadId}`);
    },
    openModelMenu: async (chatId, replyToMessageId, ctx, threadId) => {
      calls.push(`model:${chatId}:${replyToMessageId}:${ctx}:${threadId}`);
    },
    sendTextReply: async (chatId, replyToMessageId, text, options) => {
      calls.push(
        `reply:${chatId}:${replyToMessageId}:${text}:${options?.parseMode ?? "plain"}:${options?.target?.threadId}`,
      );
    },
  });
  const message = { chat: { id: 7 }, message_id: 11, message_thread_id: 42 };
  runtime.enqueueControlItem(
    message,
    "ctx",
    "status",
    "⚡ status",
    async () => {
      calls.push("execute");
    },
  );
  await runtime.showStatus(message, "ctx");
  await runtime.openModelMenu(message, "ctx");
  await runtime.openSettingsMenu(message, "ctx");
  await runtime.sendTextReply(message, "hello", { parseMode: "HTML" });
  assert.deepEqual(calls, [
    "enqueue:7:11:ctx:status:⚡ status",
    "execute",
    "status:7:11:ctx:42",
    "model:7:11:ctx:42",
    "reply:7:11:<b>🚫 Settings menu is unavailable.</b>:HTML:42",
    "reply:7:11:hello:HTML:42",
  ]);
});

test("Command helpers build command actions", () => {
  assert.deepEqual(buildTelegramCommandAction("stop"), {
    kind: "stop",
    executionMode: "immediate",
  });
  assert.deepEqual(buildTelegramCommandAction("compact"), {
    kind: "compact",
    executionMode: "immediate",
  });
  assert.deepEqual(buildTelegramCommandAction("status"), {
    kind: "ignore", executionMode: "ignored",
  });
  assert.deepEqual(buildTelegramCommandAction("model"), {
    kind: "model",
    executionMode: "immediate",
  });
  assert.deepEqual(buildTelegramCommandAction("continue"), {
    kind: "continue",
    executionMode: "immediate",
  });
  assert.deepEqual(buildTelegramCommandAction("help"), {
    kind: "help",
    commandName: "help",
    executionMode: "immediate",
  });
  assert.deepEqual(buildTelegramCommandAction("start"), {
    kind: "help",
    commandName: "start",
    executionMode: "immediate",
  });
  const reserved = ["stop", "name", "new", "leader", "reload", "quit", "abort", "next", "continue", "queue", "compact", "model", "thinking", "settings", "group", "access", "allow", "revoke", "block", "unblock", "help", "start"];
  assert.deepEqual(TELEGRAM_RESERVED_COMMAND_NAMES, [...reserved, "status"]);
  assert.equal(isTelegramReservedCommandName("status"), true);
  for (const name of reserved) {
    assert.equal(isTelegramReservedCommandName(name), true);
    assert.deepEqual(buildTelegramCommandAction(name), name === "start" || name === "help"
      ? { kind: "help", commandName: name, executionMode: "immediate" }
      : { kind: name, executionMode: "immediate" });
  }
  for (const name of ["constructor", "__proto__", "toString"]) {
    assert.equal(isTelegramReservedCommandName(name), false);
    assert.deepEqual(buildTelegramCommandAction(name), { kind: "ignore", executionMode: "ignored" });
  }
  assert.equal(isTelegramReservedCommandName("start"), true);
  assert.equal(isTelegramReservedCommandName("unknown"), false);
  assert.deepEqual(buildTelegramCommandAction("unknown"), {
    kind: "ignore",
    executionMode: "ignored",
  });
  assert.deepEqual(buildTelegramCommandAction(undefined), {
    kind: "ignore",
    executionMode: "ignored",
  });
});

test("Command execution mode contract keeps Telegram controls immediate", () => {
  const cases: Array<[string | undefined, string]> = [
    ["stop", "immediate"],
    ["compact", "immediate"],
    ["help", "immediate"],
    ["start", "immediate"],
    ["continue", "immediate"],
    ["model", "immediate"],
    ["unknown", "ignored"],
    [undefined, "ignored"],
  ];
  assert.deepEqual(
    cases.map(([commandName, _mode]) => [
      commandName,
      buildTelegramCommandAction(commandName).executionMode,
    ]),
    cases,
  );
});

test("Command helpers run stop command side effects", async () => {
  const events: string[] = [];
  await handleTelegramStopCommand({
    hasAbortHandler: () => false,
    clearPendingModelSwitch: () => {
      events.push("clear");
    },
    cancelNextTransitionAnnouncements: () => {
      events.push("cancel-next");
    },
    clearQueuedTelegramItems: () => {
      events.push("clear-queue:2");
      return 2;
    },
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    abortCurrentTurn: () => {
      events.push("unexpected:abort");
    },
    updateStatus: () => {
      events.push("status");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
  });
  await handleTelegramStopCommand({
    hasAbortHandler: () => true,
    clearPendingModelSwitch: () => {
      events.push("clear");
    },
    cancelNextTransitionAnnouncements: () => {
      events.push("cancel-next");
    },
    clearQueuedTelegramItems: () => {
      events.push("clear-queue:1");
      return 1;
    },
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    abortCurrentTurn: () => {
      events.push("abort");
    },
    updateStatus: () => {
      events.push("status");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
  });
  assert.deepEqual(events, [
    "clear",
    "cancel-next",
    "clear-queue:2",
    "fold:false",
    "status",
    "reply:<b>💤 No active turn. Cleared 2 queued turns.</b>",
    "clear",
    "cancel-next",
    "clear-queue:1",
    "fold:false",
    "abort",
    "status",
    "reply:<b>⏹️ Aborted current turn. Cleared 1 queued turn.</b>",
  ]);
});

test("Next command renders an emphasized empty queue notice", async () => {
  const replies: Array<{ text: string; parseMode?: "HTML" }> = [];
  await handleTelegramNextCommand({
    hasAbortHandler: () => false,
    isIdle: () => true,
    hasQueuedItems: () => false,
    clearPendingModelSwitch: () => {},
    abortCurrentTurn: () => {},
    dispatchNextQueuedTurn: () => {},
    clearFoldForDispatch: () => {},
    updateStatus: () => {},
    sendTextReply: async (text, options) => {
      replies.push({ text, parseMode: options?.parseMode });
    },
  });

  assert.deepEqual(replies, [
    { text: "<b>⌛ Queue is empty</b>", parseMode: "HTML" },
  ]);
});

test("Next command defers its announcement to queue dispatch before aborting", async () => {
  const events: string[] = [];
  await handleTelegramNextCommand({
    hasAbortHandler: () => true,
    isIdle: () => false,
    hasQueuedItems: () => true,
    clearPendingModelSwitch: () => {},
    abortCurrentTurn: () => events.push("abort"),
    dispatchNextQueuedTurn: () => events.push("dispatch"),
    requestNextDispatchAnnouncement: () => events.push("request-announcement"),
    markActiveTurnNextAbortAnnouncement: () => {
      events.push("mark-abort-announcement");
      return true;
    },
    clearFoldForDispatch: () => events.push("clear-fold"),
    updateStatus: () => events.push("status"),
    sendTextReply: async () => {
      events.push("command-reply");
    },
    getActiveTurnReply: () => {
      events.push("active-turn-snapshot");
      return async () => {
        events.push("active-turn-reply");
      };
    },
  });

  assert.deepEqual(events, [
    "clear-fold",
    "request-announcement",
    "mark-abort-announcement",
    "abort",
    "status",
  ]);
});

test("Idle Next requests a prompt-owned announcement before dispatch", async () => {
  const events: string[] = [];
  await handleTelegramNextCommand({
    hasAbortHandler: () => false,
    isIdle: () => true,
    hasQueuedItems: () => true,
    clearPendingModelSwitch: () => {},
    abortCurrentTurn: () => events.push("abort"),
    dispatchNextQueuedTurn: () => events.push("dispatch"),
    requestNextDispatchAnnouncement: () => events.push("request-announcement"),
    clearFoldForDispatch: () => {},
    updateStatus: () => events.push("status"),
    sendTextReply: async () => {
      events.push("command-reply");
    },
  });
  assert.deepEqual(events, ["request-announcement", "dispatch", "status"]);
});

test("Command helpers scope abort history preservation to Telegram-owned turns", async () => {
  const events: string[] = [];
  const baseDeps = {
    hasAbortHandler: () => true,
    clearPendingModelSwitch: () => {
      events.push("clear");
    },
    cancelNextTransitionAnnouncements: () => {
      events.push("cancel-next");
    },
    abortCurrentTurn: () => {
      events.push("abort");
    },
    setFoldQueuedPromptsIntoHistory: (fold: boolean) => {
      events.push(`fold:${fold}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    sendTextReply: async (text: string) => {
      events.push(`reply:${text}`);
    },
  };
  await handleTelegramAbortCommand({
    ...baseDeps,
    hasActiveTelegramTurn: () => true,
  });
  await handleTelegramAbortCommand({
    ...baseDeps,
    hasActiveTelegramTurn: () => false,
  });
  assert.deepEqual(events, [
    "clear",
    "cancel-next",
    "fold:true",
    "abort",
    "status",
    "reply:<b>⏹️ Aborted current turn.</b>",
    "clear",
    "cancel-next",
    "fold:false",
    "abort",
    "status",
    "reply:<b>⏹️ Aborted current turn.</b>",
  ]);
});

test("Command helpers guard and complete compact command flow", async () => {
  const events: string[] = [];
  await handleTelegramCompactCommand({
    isIdle: () => false,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress) => {
      events.push(`set:${inProgress}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    compact: () => {
      events.push("unexpected:compact");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
  });
  let complete: (() => void) | undefined;
  await handleTelegramCompactCommand({
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress) => {
      events.push(`set:${inProgress}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    compact: (callbacks) => {
      events.push("compact");
      complete = callbacks.onComplete;
    },
    startTypingLoop: () => {
      events.push("typing:start");
    },
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
  });
  complete?.();
  assert.deepEqual(events, [
    "reply:<b>⏳ Cannot compact while Pi or the Telegram queue is busy. Wait for queued turns to finish or send /abort first.</b>",
    "set:true",
    "status",
    "typing:start",
    "compact",
    "reply:<b>🗜 Compaction started.</b>",
    "typing:stop",
    "set:false",
    "status",
    "dispatch",
    "reply:<b>✅ Compaction completed.</b>",
  ]);
});

function commandConfirmationFixture(operatorId = 42, threadId = 123) {
  const handles: Delivery.TelegramConfirmHandle[] = [];
  const runtime = Delivery.createTelegramDeliveryRuntime({
    generation: "command-confirmations",
    getConfirmationAuthority: () => ({ profile: "default", operatorId }),
    getActiveTurnTarget: () => undefined, getInstanceTarget: () => ({ chatId: operatorId, threadId }),
    getAggregateTarget: () => undefined, isExplicitTargetAuthorized: target => target.chatId === operatorId,
    renderView: view => [{ text: view.text, parseMode: view.parseMode ?? "plain" }],
    async sendChunk() { assert.fail("A native question must retain its publisher"); },
    async editChunk() { assert.fail("A native choice retains its own UI feedback"); },
    async deleteMessage() {}, async sendChatAction() {},
  });
  const confirmations: Delivery.TelegramDeliveryConfirmationPort = {
    async openConfirmation(request, owned) {
      const opened = await runtime.openConfirmation!(request, owned);
      if (opened.ok) handles.push(opened.handle);
      return opened;
    },
    acceptConfirmation: (query, guard) => runtime.acceptConfirmation!(query, guard),
  };
  return { runtime, confirmations, handles };
}

test("Command helpers confirm new sessions before requesting replacement", async t => {
  const events: string[] = [], fixture = commandConfirmationFixture();
  t.after(() => fixture.runtime.shutdown());
  const target = { chatId: 42, threadId: 123, replyToMessageId: 99 };
  const deps = { confirmations: fixture.confirmations,
    sendInteractiveMessage: async (chatId: number, text: string, mode: string,
      markup: Delivery.TelegramDeliveryView["replyMarkup"], options?: { target?: { chatId: number; threadId?: number } }) => {
      events.push(`${chatId}:${mode}:${text}`, JSON.stringify(markup!.inline_keyboard), JSON.stringify(options));
      return 77;
    } };
  await openTelegramNewConfirmation(target, deps);
  const id = fixture.handles.at(-1)!.id;
  assert.deepEqual(events, ["42:html:<b>Start a new session?</b>",
    JSON.stringify([[{ text: "🆕 Yes, start new", callback_data: `tgconfirm:${id}:yes` },
      { text: "❌ No", callback_data: `tgconfirm:${id}:no` }]]),
    '{"target":{"chatId":42,"threadId":123}}']);
  events.length = 0;
  const cancelledQuery = { id: "cancel", data: `tgconfirm:${id}:no`, from: { id: 42 },
    message: { chat: { id: 42 }, message_id: 77, message_thread_id: 123 } };
  const cancelled = fixture.confirmations.acceptConfirmation(cancelledQuery);
  assert.ok(cancelled.handled && cancelled.accepted);
  assert.equal(await handleTelegramNewConfirmationCallback(cancelledQuery, {
    ctx: {}, answerCallbackQuery: async id => { events.push(`answer:${id}`); },
    editInteractiveMessage: async (_chat, _message, text, _mode, markup) => {
      events.push(text, JSON.stringify(markup.inline_keyboard));
    },
    deleteMessage: async () => assert.fail("Cancelled dialogs never delete"),
    runNew: async () => assert.fail("Cancelled dialogs never run"),
  }, cancelled), true);
  assert.deepEqual(events, ["<b>🚫 New session cancelled.</b>", "[]", "answer:cancel"]);
  await openTelegramNewConfirmation(target, deps);
  events.length = 0;
  const confirmedQuery = { ...cancelledQuery, id: "confirm", data: `tgconfirm:${fixture.handles.at(-1)!.id}:yes` };
  const confirmed = fixture.confirmations.acceptConfirmation(confirmedQuery);
  assert.ok(confirmed.handled && confirmed.accepted);
  assert.equal(await handleTelegramNewConfirmationCallback(confirmedQuery, {
    ctx: { id: "ctx" }, answerCallbackQuery: async id => { events.push(`answer:${id}`); },
    editInteractiveMessage: async (_chat, _message, text) => { events.push(text); },
    deleteMessage: async (chat, message) => { events.push(`delete:${chat}:${message}`); },
    runNew: async ctx => { events.push(`run:${ctx.id}`); },
  }, confirmed), true);
  assert.deepEqual(events, ["answer:confirm", "delete:42:77", "run:ctx"]);
  assert.deepEqual(fixture.confirmations.acceptConfirmation(confirmedQuery), { handled: true, accepted: false });
});

test("Command helpers open compact confirmation and handle callbacks", async t => {
  const events: string[] = [], fixture = commandConfirmationFixture();
  t.after(() => fixture.runtime.shutdown());
  const message = { chat: { id: 42 }, message_id: 99, message_thread_id: 123 };
  const handleCommand = createTelegramCommandHandler({
    hasAbortHandler: () => false, clearPendingModelSwitch() {}, hasQueuedTelegramItems: () => false,
    clearQueuedTelegramItems: () => 0, setFoldQueuedPromptsIntoHistory() {}, abortCurrentTurn() {},
    isIdle: () => true, hasPendingMessages: () => false, hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false, isCompactionInProgress: () => false,
    setCompactionInProgress() { assert.fail("Opening a question cannot start compaction"); },
    updateStatus() {}, dispatchNextQueuedTelegramTurn() {}, compact() {}, enqueueContinueTurn: async () => {},
    enqueueControlItem() {}, showStatus: async () => {}, openModelMenu: async () => {},
    openThinkingMenu: async () => {}, openQueueMenu: async () => {}, getAllowedUserId: () => 42,
    registerBotCommands: async () => {}, sendTextReply: async () => {},
    confirmations: fixture.confirmations,
    sendInteractiveMessage: async (chatId, text, mode, markup, options) => {
      events.push(`${chatId}:${mode}:${text}`, JSON.stringify(markup.inline_keyboard), JSON.stringify(options));
      return 77;
    },
  });
  assert.equal(await handleCommand("compact", message, {}), true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const id = fixture.handles.at(-1)!.id;
  assert.deepEqual(events, ["42:html:<b>Compact session?</b>",
    JSON.stringify([[{ text: "🗜 Yes, compact", callback_data: `tgconfirm:${id}:yes` },
      { text: "❌ No", callback_data: `tgconfirm:${id}:no` }]]),
    '{"target":{"chatId":42,"threadId":123}}']);
  events.length = 0;
  const cancelledQuery = { id: "cb-cancel", data: `tgconfirm:${id}:no`, from: { id: 42 },
    message: { chat: { id: 42 }, message_id: 77, message_thread_id: 123 } };
  const cancelled = fixture.confirmations.acceptConfirmation(cancelledQuery);
  assert.ok(cancelled.handled && cancelled.accepted);
  assert.equal(await handleTelegramCompactConfirmationCallback(cancelledQuery, {
    ctx: {}, answerCallbackQuery: async id => { events.push(`answer:${id}`); },
    editInteractiveMessage: async (chat, message, text, mode, markup) => {
      events.push(`${chat}:${message}:${mode}:${text}`, JSON.stringify(markup.inline_keyboard));
    },
    runCompact: async () => assert.fail("Cancelled dialogs never compact"),
  }, cancelled), true);
  assert.deepEqual(events, ["42:77:html:<b>🚫 Compaction cancelled.</b>", "[]", "answer:cb-cancel"]);
  await handleCommand("compact", message, {});
  await new Promise<void>(resolve => setImmediate(resolve));
  events.length = 0;
  const confirmedQuery = { ...cancelledQuery, id: "cb-confirm", data: `tgconfirm:${fixture.handles.at(-1)!.id}:yes` };
  const confirmed = fixture.confirmations.acceptConfirmation(confirmedQuery);
  assert.ok(confirmed.handled && confirmed.accepted);
  assert.equal(await handleTelegramCompactConfirmationCallback(confirmedQuery, {
    ctx: { id: "ctx" }, answerCallbackQuery: async id => { events.push(`answer:${id}`); },
    editInteractiveMessage: async (chat, message, text, mode, markup) => {
      events.push(`${chat}:${message}:${mode}:${text}`, JSON.stringify(markup.inline_keyboard));
    },
    runCompact: async (ctx, chat, message, target) => { events.push(`run:${ctx.id}:${chat}:${message}:${target?.chatId}:${target?.threadId}`); },
  }, confirmed), true);
  assert.deepEqual(events, ["42:77:html:<b>🗜 Compaction started.</b>", "[]", "answer:cb-confirm", "run:ctx:42:77:42:123"]);
});

test("Legacy confirmation strings are consumed as expired without operation authority", async () => {
  const events: string[] = [];
  for (const command of ["new", "compact"] as const) {
    const query = { id: "legacy", data: `${command}:confirm`, message: { chat: { id: 42 }, message_id: 77 } };
    const shared = { ctx: {}, answerCallbackQuery: async (_id: string, text?: string) => { events.push(text!); },
      editInteractiveMessage: async () => assert.fail("Stale dialogs cannot edit current UI") };
    assert.equal(command === "new"
      ? await handleTelegramNewConfirmationCallback(query, { ...shared, deleteMessage: async () => assert.fail("No delete grant"), runNew: async () => assert.fail("No replacement grant") })
      : await handleTelegramCompactConfirmationCallback(query, { ...shared, runCompact: async () => assert.fail("No compaction grant") }), true);
  }
  assert.deepEqual(events, ["Interactive message expired", "Interactive message expired"]);
});

for (const command of ["new", "compact"] as const) {
for (const boundary of command === "new" ? ["entry", "ack", "delete"] : ["entry", "edit", "ack"]) {
test(`Native ${command} confirmation refuses source loss at ${boundary}`, async t => {
  const f = commandConfirmationFixture();
  t.after(() => f.runtime.shutdown());
  const opened = await f.confirmations.openConfirmation({
    owner: "@llblab/pi-telegram", scope: { kind: "instance" }, question: "Proceed?",
    confirmLabel: "✅ Yes", cancelLabel: "❌ No", timeoutMs: 60_000, signal: new AbortController().signal,
  }, { confirmedData: `${command}:confirm`, cancelledData: `${command}:cancel`, publish: async () => 77 });
  assert.ok(opened.ok);
  const query = { id: "source", data: `tgconfirm:${opened.handle.id}:yes`, from: { id: 42 },
    message: { chat: { id: 42 }, message_thread_id: 123, message_id: 77 } };
  const accepted = f.confirmations.acceptConfirmation(query);
  assert.ok(accepted.handled && accepted.accepted);
  let current = boundary !== "entry", effects = 0;
  const shared = { ctx: {}, assertCurrent() { if (!current) throw new Error("Source expired"); },
    async answerCallbackQuery() { if (boundary === "ack") { current = false; shared.assertCurrent = () => {}; } },
    async editInteractiveMessage() { if (boundary === "edit") { current = false; shared.assertCurrent = () => {}; } } };
  const result = command === "new"
    ? handleTelegramNewConfirmationCallback(query, { ...shared,
        async deleteMessage() { if (boundary === "delete") current = false; }, runNew: async () => { effects++; } }, accepted)
    : handleTelegramCompactConfirmationCallback(query, { ...shared, runCompact: async () => { effects++; } }, accepted);
  await assert.rejects(result, /Source expired/u);
  assert.equal(effects, 0);
  assert.deepEqual(f.confirmations.acceptConfirmation(query), { handled: true, accepted: false });
});
}
}

test("Command helpers defer compact-complete queue dispatch", async () => {
  const events: string[] = [];
  let complete: (() => void) | undefined;
  let deferredDispatch: (() => void) | undefined;
  await handleTelegramCompactCommand({
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress) => {
      events.push(`set:${inProgress}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      events.push("defer");
      deferredDispatch = dispatch;
    },
    compact: (callbacks) => {
      events.push("compact");
      complete = callbacks.onComplete;
    },
    startTypingLoop: () => {
      events.push("typing:start");
    },
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
  });
  complete?.();
  assert.deepEqual(events, [
    "set:true",
    "status",
    "typing:start",
    "compact",
    "reply:<b>🗜 Compaction started.</b>",
    "typing:stop",
    "set:false",
    "status",
    "defer",
    "reply:<b>✅ Compaction completed.</b>",
  ]);
  deferredDispatch?.();
  assert.deepEqual(events.at(-1), "dispatch");
});

for (const outcome of ["onComplete", "onError"] as const) {
  test(`Compaction ${outcome} releases the queue once despite an unconfirmed notice`, async () => {
    const events: unknown[] = [];
    const failure = new Error("notice ACK lost");
    let finish!: () => void;
    await handleTelegramCompactCommand({
      isIdle: () => true, hasPendingMessages: () => false, hasActiveTelegramTurn: () => false,
      hasDispatchPending: () => false, hasQueuedTelegramItems: () => false, isCompactionInProgress: () => false,
      setCompactionInProgress: active => { events.push(active); }, updateStatus() {},
      compact: hooks => { finish = () => hooks[outcome](new Error("compaction failed")); },
      dispatchNextQueuedTelegramTurn: () => { events.push("dispatch"); },
      suppressStartNotice: true,
      async sendTextReply() { events.push("send"); throw failure; },
      recordRuntimeEvent(category, error) { if (category === "compact-notice") events.push(error); },
    });
    finish();
    await Promise.resolve();
    assert.deepEqual(events, [true, false, "dispatch", "send", failure]);
  });
}

test("Command helpers report compact errors", async () => {
  const events: string[] = [];
  const recordRuntimeEvent = (category: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    events.push(`event:${category}:${message}`);
  };
  let fail: ((error: unknown) => void) | undefined;
  await handleTelegramCompactCommand({
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress) => {
      events.push(`set:${inProgress}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    compact: (callbacks) => {
      events.push("compact");
      fail = callbacks.onError;
    },
    startTypingLoop: () => {
      events.push("typing:start");
    },
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
    recordRuntimeEvent,
  });
  fail?.(new Error("boom"));
  await handleTelegramCompactCommand({
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress) => {
      events.push(`throw-set:${inProgress}`);
    },
    updateStatus: () => {
      events.push("throw-status");
    },
    dispatchNextQueuedTelegramTurn: () => {},
    compact: () => {
      throw new Error("sync boom!");
    },
    startTypingLoop: () => {
      events.push("throw-typing:start");
    },
    stopTypingLoop: () => {
      events.push("throw-typing:stop");
    },
    sendTextReply: async (text) => {
      events.push(`reply:${text}`);
    },
    recordRuntimeEvent,
  });
  assert.deepEqual(events, [
    "set:true",
    "status",
    "typing:start",
    "compact",
    "reply:<b>🗜 Compaction started.</b>",
    "typing:stop",
    "set:false",
    "status",
    "dispatch",
    "event:compact:boom",
    "reply:<b>⚠️ Compaction failed! boom.</b>",
    "throw-set:true",
    "throw-status",
    "throw-typing:start",
    "throw-typing:stop",
    "throw-set:false",
    "throw-status",
    "event:compact:sync boom!",
    "reply:<b>⚠️ Compaction failed! sync boom!</b>",
  ]);
});

test("Command helpers execute model controls immediately", async () => {
  const events: string[] = [];
  await handleTelegramModelCommand({
    ctx: "ctx",
    openModelMenu: async (ctx) => {
      events.push(`model:${ctx}`);
    },
  });
  assert.deepEqual(events, ["model:ctx"]);
});

test("Command menu controls propagate non-stale errors", async () => {
  await assert.rejects(
    () =>
      handleTelegramModelCommand({
        ctx: "ctx",
        openModelMenu: async () => {
          throw new Error("menu broke");
        },
      }),
    /menu broke/,
  );
});

test("Command helpers build the unified app menu from commands and status", () => {
  clearTelegramExtensionCommands();
  assert.equal(
    buildTelegramAppMenuHtml(
      "<b>Status:</b> <code>idle</code>\n<b>Context:</b> <code>1%</code>",
    ),
    `${TELEGRAM_APP_MENU_INTRO_HTML}\n\n<b>Status:</b> <code>idle</code>\n<b>Context:</b> <code>1%</code>`,
  );
  assert.equal(
    buildTelegramAppMenuHtml("<b>Status:</b> <code>idle</code>", [
      { command: "review", description: "Review <changes>\nWith details" },
    ]),
    `${TELEGRAM_APP_MENU_INTRO_HTML}\n\n🧩 /review — Review &lt;changes&gt; With details\n\n<b>Status:</b> <code>idle</code>`,
  );
  const disposeFirst = registerTelegramCommand({
    name: "grow_loop",
    description: "Start Grow Loop",
    order: 10,
    showInMenu: true,
    emoji: "🌱",
    handler: () => {},
  });
  const disposeSecond = registerTelegramCommand({
    name: "drying_loop",
    description: "Start Active Drying Loop",
    order: 20,
    showInMenu: true,
    emoji: "🌬️",
    handler: () => {},
  });
  const extensionBlock =
    "🌱 /grow_loop — Start Grow Loop\n🌬️ /drying_loop — Start Active Drying Loop";
  assert.equal(
    buildTelegramAppMenuHtml("<b>Status:</b> <code>idle</code>"),
    `${TELEGRAM_APP_MENU_INTRO_HTML}\n\n${extensionBlock}\n\n<b>Status:</b> <code>idle</code>`,
  );
  assert.equal(
    buildTelegramAppMenuHtml("<b>Status:</b> <code>idle</code>", [
      { command: "review", description: "Review changes" },
    ]),
    `${TELEGRAM_APP_MENU_INTRO_HTML}\n\n${extensionBlock}\n\n🧩 /review — Review changes\n\n<b>Status:</b> <code>idle</code>`,
  );
  disposeFirst();
  disposeSecond();
  clearTelegramExtensionCommands();
  const buildAppMenuHtml = createTelegramAppMenuHtmlBuilder({
    buildStatusHtml: (ctx: string) => `<b>Status ${ctx}</b>`,
  });
  assert.equal(
    buildAppMenuHtml("ctx"),
    `${TELEGRAM_APP_MENU_INTRO_HTML}\n\n<b>Status ctx</b>`,
  );
});

test("Command handler target runtime binds command targets into command handling", async () => {
  const calls: string[] = [];
  let busy = false;
  let queued = false;
  const handleCommand = createTelegramCommandHandlerTargetRuntime<
    {
      chat: { id: number; type?: string };
      message_id: number;
      from?: { id?: number };
    },
    string
  >({
    hasAbortHandler: () => busy,
    clearPendingModelSwitch: () => {},
    hasQueuedTelegramItems: () => queued,
    clearQueuedTelegramItems: () => {
      const count = queued ? 1 : 0;
      queued = false;
      return count;
    },
    setFoldQueuedPromptsIntoHistory: () => {},
    abortCurrentTurn: () => {
      calls.push("abort");
    },
    isIdle: () => !busy,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: (ctx) => {
      calls.push(`dispatch:${ctx}`);
    },
    requestNextDispatchAnnouncement: () => {
      calls.push("request-next-notice");
    },
    markActiveTurnNextAbortAnnouncement: () => {
      calls.push("mark-next-abort");
      return true;
    },
    cancelNextTransitionAnnouncements: () => {
      calls.push("cancel-next-notices");
    },
    enqueueContinueTurn: async (_message, ctx) => {
      calls.push(`continue:${ctx}`);
    },
    compact: () => {},
    requestNewSession: () => assert.fail("A missing confirmation port cannot grant session replacement"),
    allocateItemOrder: () => 0,
    allocateControlOrder: () => 0,
    appendControlItem: (item, ctx) => {
      calls.push(
        `append:${item.chatId}:${item.replyToMessageId}:${item.controlType}:${ctx}`,
      );
    },
    showStatus: async (_chatId, _replyToMessageId, ctx) => {
      calls.push(`show:${ctx}`);
    },
    openModelMenu: async () => {},
    openThinkingMenu: async () => {},
    openQueueMenu: async () => {},
    validateThreadName: (name) => name === "bad" ? "Invalid name." : undefined,
    renameCurrentThread: async (_target, name) => {
      calls.push(`rename:${name}`);
      return { ok: true, threadName: name };
    },
    openThreadNameDialog: async () => {
      calls.push("name-dialog");
    },
    getAllowedUserId: () => 7,
    setMyCommands: async () => {},
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      calls.push(`reply:${text}`);
    },
  });
  assert.equal(
    await handleCommand("start", { chat: { id: 7, type: "private" }, message_id: 11, from: { id: 7 } }, "ctx"),
    true,
  );
  assert.equal(
    await handleCommand(
      "name",
      { chat: { id: 7 }, message_id: 12 },
      "ctx",
      "Navigator",
    ),
    true,
  );
  assert.equal(
    await handleCommand(
      "name",
      { chat: { id: 7 }, message_id: 13 },
      "ctx",
      "A",
    ),
    true,
  );
  assert.equal(
    await handleCommand(
      "name",
      { chat: { id: 7 }, message_id: 14 },
      "ctx",
    ),
    true,
  );
  assert.equal(
    await handleCommand(
      "start",
      {
        chat: { id: -1007, type: "supergroup" },
        message_id: 12,
        from: { id: 7 },
      },
      "ctx",
    ),
    true,
  );
  assert.equal(
    await handleCommand("new", { chat: { id: 7 }, message_id: 15 }, "ctx"),
    true,
  );
  busy = true;
  queued = true;
  assert.equal(
    await handleCommand("next", { chat: { id: 7 }, message_id: 16 }, "ctx"),
    true,
  );
  assert.equal(
    await handleCommand("stop", { chat: { id: 7 }, message_id: 17 }, "ctx"),
    true,
  );
  assert.deepEqual(calls, [
    "show:ctx",
    "rename:Navigator",
    "reply:<b>✅ Thread display name saved as <i>Navigator</i>.</b>",
    "rename:A",
    "reply:<b>✅ Thread display name saved as <i>A</i>.</b>",
    "name-dialog",
    "show:ctx",
    "reply:<b>🚫 Confirmation delivery is unavailable.</b>",
    "request-next-notice",
    "mark-next-abort",
    "abort",
    "cancel-next-notices",
    "abort",
    "reply:<b>⏹️ Aborted current turn. Cleared 1 queued turn.</b>",
  ]);
});

for (const surface of ["held", "selected"] as const) for (const name of ["continue", "selected_template"] as const) for (const fault of ["current", "same-target", "captured-target", "busy", "enqueue-lost", "report-lost", "recipient-before", "recipient-after", "source-changed",
  "scope-lost", "native-ack-lost", "partial-ack", "worker-stopped", "effect-owner", "bad-receipt", "missing-reader", "missing-disposer", "scope-owner", "scope-binding",
  ...(name === "selected_template" ? ["template-drift", "template-owner", "template-path", "template-before-append", "template-slash"] as const : []),
  ...(surface === "selected" ? ["carrier-anchor-drift", "carrier-chat-drift"] as const : [])] as const) {
  test(`Shared queue registry preserves queue custody and observes only scoped native removal (${surface}/${name}/${fault})`, async () => {
    const f = createFencedCommandTargetFixture(), dir = mkdtempSync(join(tmpdir(), "pi-held-continue-")), path = join(dir, "journal.json");
    const identity = { instanceId: "recipient", processId: process.pid, processBirthId: `${process.pid}:held-continue`, sessionGeneration: 1 };
    const binding = createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => undefined, getBotToken: () => "fixture", getBotId: () => undefined,
      getJournalPath: () => path, getQueueRuntimeIdentity: () => identity, withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) })()!;
    const journal = binding.journal, store = Queue.createTelegramQueueStore<typeof f.ctx>();
    const neighbor: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, queueOrder: 1, replyToMessageId: 1, target: { chatId: 7, threadId: 10 },
      queueLane: "default", laneOrder: 1, statusSummary: "old work", historyText: "old work", sourceMessageIds: [1], content: [], queuedAttachments: [] };
    store.setQueuedItems([neighbor]);
    let recipientCurrent = false, enqueues = 0, removals = 0, publication = 0, ordinary = 0, expansions = 0;
    const template = { command: "selected_template", path: join(dir, "template.md") },
      expectedText = fault === "template-slash" ? "/stop quoted argument" : "Use quoted argument; tail; quoted argument tail";
    writeFileSync(template.path, `---\ndescription: fixture\n---\n${fault === "template-slash" ? "/stop $1" : "Use $1; $2; $@"}`, "utf8");
    const target = { chatId: 7, threadId: 42 }, originals = { update_id: 100, message: { ...f.message, message_thread_id: fault === "same-target" ? 42 : 10,
      text: name === "continue" ? "/continue@fixture ignored args" : '/selected_template@fixture "quoted argument" tail',
      reply_to_message: { message_id: 2, text: "captured old reply" },
      quote: { text: "captured quote", is_manual: true } } };
    let item: Queue.PendingTelegramTurn | undefined, selectedOriginal: typeof f.message | undefined;
    f.deps.assertExecutionCurrent = assertTelegramUpdateExecutionCurrent;
    f.deps.enqueueContinueTurn = async () => assert.fail("Held continue cannot fall back to ordinary command admission");
    f.deps.heldTurn = { ...(name === "selected_template" ? { templates: {
      getCommands: () => [template], expand(command: string, args: string) { expansions++; return expandTelegramPromptTemplateCommand(command, args, [template]); },
    } } : {}), async enqueue(message, context, kind, admission) {
      enqueues++; assert.equal(kind, name === "continue" ? "continue" : "prompt"); assert.equal(context, f.ctx); admission.assertCurrent();
      if (fault === "enqueue-lost") throw new Error("Turn preparation unavailable");
      if (fault === "recipient-before") recipientCurrent = false;
      admission.assertCurrent();
      const turn = await Turns.buildTelegramPromptTurnRuntime({ messages: [message], telegramPrefix: "[telegram]", queueOrder: 2,
        rawText: name === "continue" ? "continue" : String(Reflect.get(message, "text")),
        files: [], inferImageMimeType: () => undefined, admissionScope: "held-continue", admissionJournalBinding: binding.recoveryKey });
      if (fault === "template-before-append") writeFileSync(template.path, "Changed expansion");
      admission.assertCurrent();
      item = name === "continue" ? { ...turn, queueLane: "control", laneOrder: 1, statusSummary: "continue" } : turn;
      store.setQueuedItems([...store.getQueuedItems(), item]);
      assert.equal(item.replyToMessageId, fault === "same-target" ? 11 : 0);
      assert.equal(Reflect.get(message, "reply_to_message") !== undefined, fault === "same-target");
      assert.deepEqual(Reflect.get(message, "quote"), originals.message.quote);
      if (fault === "bad-receipt") item.admissionReceipts![0]!.sourceUpdateIds = [101];
      admission.report(item.admissionReceipts ?? []);
      if (fault === "recipient-after") recipientCurrent = false;
      if (fault === "report-lost") throw new Error("Queue report result lost");
    } };
    const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
    let publicationOwner: Parameters<typeof commands.prepareHeldQueueReceipt>[1] | undefined;
    const worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({
      journal: { ...journal, inspectSourceCompletion: fault === "missing-reader" ? undefined : journal.inspectSourceCompletion,
        completeQueuedExact: fault === "missing-disposer" ? undefined : (...args) => {
          removals++; const result = journal.completeQueuedExact(...args);
          if (fault === "native-ack-lost") throw new Error("Native removal ACK lost");
          return fault === "partial-ack" ? { ...result, removedUpdateIds: [] } : result;
        } }, getJournalBindingKey: () => binding.recoveryKey, getQueueOwnerIdentity: () => identity,
      hasAuthority: () => true, isContextCurrent: context => context === f.ctx,
      async defaultHandle(update) {
        ordinary++;
        if (surface === "held") assert.fail("Held command cannot replay an update handler");
        selectedOriginal = update.message as typeof f.message;
        reportTelegramUpdateDeferred(selectedOriginal);
      },
      beforeQueueReceiptPublished(receipt, owner, context, current) {
        publicationOwner = { ...owner };
        publication++;
        if (fault === "source-changed") {
          const { exists: _exists, serializedBytes: _bytes, ...snapshot } = journal.read();
          (snapshot.entries[0]!.update.message as { text: string }).text = "changed queued original";
          writeFileSync(path, JSON.stringify(snapshot));
        }
        const scopes = commands.prepareHeldQueueReceipt(fault === "scope-binding" ? { ...receipt, journalBindingKey: "foreign" } : receipt,
          fault === "scope-owner" ? { ...owner, instanceId: "foreign" } : owner, context, current);
        if (fault === "scope-lost") throw new Error("Scope publication result lost");
        return scopes;
      },
    });
    let queueOwnerChecks = 0;
    if (fault === "worker-stopped") {
      const prepare = worker.prepareDeferredQueueAdmission!;
      worker.prepareDeferredQueueAdmission = input => {
        input.signal.addEventListener("abort", event => event.stopImmediatePropagation(), { once: true });
        const queue = prepare.call(worker, input);
        if (!queue) return undefined;
        const current = queue.isCurrent;
        queue.isCurrent = () => { queueOwnerChecks++; return current.call(queue); };
        return queue;
      };
    }
    const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<typeof f.ctx>({
      resolveBinding: () => binding, createWorker: () => worker,
    });
    try {
      await lifecycle.onSessionStart(f.ctx); await worker.waitForDrain();
      const held = surface === "held" ? worker.prepareLiveInput!(f.ctx, [100])! : undefined;
      journal.appendBatch([originals]); worker.signal(); await worker.waitForDrain();
      if (held) assert.ok(held.confirmSaved());
      const readiness = held?.prepareSourceCompletion!();
      assert.equal(commands.canPrepareHeldCommand(name, {}), true);
      assert.equal(expansions, 0, "Registry availability cannot read/expand template bodies");
      const guards = { target, assertSourceCurrent() {}, assertRecipientCurrent() { if (!recipientCurrent) throw new Error("Recipient unavailable"); } };
      const selected = surface === "selected" ? commands.prepareSelectedQueueCommand(parseTelegramCommand(originals.message.text)!, [selectedOriginal!], f.ctx, guards) : undefined;
      const heldPlan = readiness && commands.prepareHeldCommand(name, readiness, f.ctx, guards, {});
      const plan = selected ?? heldPlan;
      assert.ok(plan); const expectedSource = plan.source;
      assert.equal(enqueues, 0); assert.equal(plan.inspectCompletion(), undefined);
      if (heldPlan) assert.ok(held!.prepareStatusConsumption!({ source: plan.source, assertCurrent: guards.assertRecipientCurrent,
        bindCarrier: heldPlan.bindCarrier, execute: heldPlan.execute }));
      const deferred = selectedOriginal && prepareTelegramLiveDeferredInput([selectedOriginal], () => true);
      if (surface === "selected") assert.ok(deferred?.confirmSaved());
      if (fault === "effect-owner") f.deps.heldTurn.enqueue = async () => assert.fail("Replacement cannot inherit issuance");
      if (fault === "template-drift") writeFileSync(template.path, "Changed expansion");
      if (fault === "template-owner") f.deps.heldTurn.templates!.expand = () => assert.fail("Replacement cannot inherit expansion");
      if (fault === "template-path") template.path = join(dir, "other-template.md");
      if (fault === "captured-target") {
        guards.target.chatId = 99; guards.target.threadId = 99;
      }
      if (fault === "carrier-anchor-drift") selectedOriginal!.message_thread_id = 42;
      if (fault === "carrier-chat-drift") selectedOriginal!.chat.id = 99;
      const unissued = ["effect-owner", "template-drift", "template-owner", "template-path", "carrier-anchor-drift", "carrier-chat-drift"].includes(fault);
      recipientCurrent = true;
      if (held) assert.ok(held.release(() => true));
      else { assert.ok(deferred!.beginRelease(() => true)); await plan.execute().catch(() => false); }
      await worker.waitForDrain();
      for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(enqueues, unissued ? 0 : 1); assert.equal(ordinary, surface === "held" ? 0 : 1); assert.deepEqual(f.effects, [], "Admission cannot abort, fold or reply");
      assert.equal(store.getQueuedItems()[0], neighbor, "Existing old-target work stays exact");
      assert.equal(plan.inspectCompletion(), undefined, "Receipt acceptance alone is not source removal");
      const admitted = !unissued && !["enqueue-lost", "recipient-before", "bad-receipt", "template-before-append"].includes(fault);
      assert.equal(publication, admitted ? 1 : 0);
      const ready = admitted && !["recipient-after", "source-changed", "scope-lost", "missing-reader", "missing-disposer", "scope-owner", "scope-binding"].includes(fault);
      const settlement = createTelegramQueueAdmissionSettlementRuntime(worker);
      if (item) {
        assert.deepEqual(item.target, { chatId: 7, threadId: 42 }); assert.equal(item.queueLane, name === "continue" ? "control" : "default");
        assert.equal(item.historyText, name === "continue" ? "continue" : expectedText);
        assert.equal(settlement.isItemReady(item), ready);
        if (fault === "current") {
          const receipt = item.admissionReceipts![0]!;
          const expectedOwner = lifecycle.getQueueReceiptOwner(receipt)!;
          assert.deepEqual(expectedOwner, publicationOwner);
          assert.throws(() => lifecycle.offerQueueReceiptHandoff({ ...receipt, expectedOwner,
            recipientOwner: { ...identity, instanceId: "peer", processId: process.pid + 1, processBirthId: "peer-birth" },
            handoffToken: "z".repeat(32), isCurrent: () => true }), /handoff authority/);
          assert.equal(journal.read().entries[0]?.queueHandoff, undefined);
          assert.ok(settlement.isItemReady(item), "Only ordinary transfer is excluded, not local scoped settlement");
        }
      }
      if (fault === "worker-stopped") {
        await worker.stop();
        const before = queueOwnerChecks;
        assert.throws(() => commands.prepareHeldQueueReceipt(item!.admissionReceipts![0]!, publicationOwner!, f.ctx, () => true), /publication authority changed/);
        assert.equal(queueOwnerChecks, before, "A terminal receipt marker refuses fallback without consulting the obsolete queue/context closure");
      }
      if (ready && fault !== "busy" && fault !== "worker-stopped") {
        const result = settlement.onPromptHandedOff(item!, f.ctx);
        assert.equal(result, !["native-ack-lost", "partial-ack"].includes(fault));
      }
      const completed = ready && !["busy", "worker-stopped", "native-ack-lost", "partial-ack"].includes(fault);
      if (admitted && !completed) {
        const beforeScopeInspection = settlement.isItemReady(item!);
        try {
          const scopes = commands.prepareHeldQueueReceipt(item!.admissionReceipts![0]!, publicationOwner!, f.ctx, () => true);
          assert.ok(scopes?.length, "An indexed unconfirmed receipt cannot become ordinary fallback");
        } catch (error) { assert.match(String(error), /Held queue receipt (publication authority changed|original scope is unavailable)/); }
        assert.equal(settlement.isItemReady(item!), beforeScopeInspection, "Read-only scope preparation never repairs publication readiness");
      }
      assert.deepEqual(plan.inspectCompletion(), completed ? expectedSource : undefined);
      assert.equal(removals, ready && fault !== "busy" && fault !== "worker-stopped" ? 1 : 0);
      if (unissued) await assert.rejects(plan.execute(), /owner is unavailable|owner changed/);
      else assert.equal(await plan.execute(), false, "Issued uncertainty never admits a second continuation");
      assert.equal(enqueues, unissued ? 0 : 1);
      if (completed) assert.deepEqual(plan.inspectCompletion(), expectedSource);
      const retained = journal.read().entries.find(entry => entry.updateId === 100);
      if (retained && fault !== "source-changed") assert.deepEqual(retained.update, originals);
    } finally { await lifecycle.onSessionShutdown(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("Selected queue registry cannot derive native authority from raw messages or groups", () => {
  const f = createFencedCommandTargetFixture();
  f.deps.heldTurn = { async enqueue() { assert.fail("No queue admission"); } };
  const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
  const original = { ...f.message, text: "/continue" }, guards = { target: { chatId: 7, threadId: 42 },
    assertSourceCurrent() { assert.fail("No source activation"); }, assertRecipientCurrent() { assert.fail("No recipient activation"); } };
  assert.equal(commands.prepareSelectedQueueCommand({ name: "continue", args: "" }, [original], f.ctx, guards), undefined);
  for (const messages of [[], [original, original]])
    assert.equal(commands.prepareSelectedQueueCommand({ name: "continue", args: "" }, messages, f.ctx, guards), undefined);
  for (const name of ["abort", "stop", "next", "new", "compact", "unknown"]) {
    const changed = { ...original, text: `/${name}` };
    assert.equal(commands.prepareSelectedQueueCommand({ name, args: "" }, [changed], f.ctx, guards), undefined);
  }
  assert.deepEqual(f.effects, []);
});

for (const mode of ["unregistered", "duplicate", "bad-path", "reserved", "extension", "missing-expander", "unreadable", "wrong-command"] as const) {
  test(`Held template eligibility/preparation refuses without source admission or fallback (${mode})`, () => {
    const f = createFencedCommandTargetFixture(), name = mode === "reserved" ? "model" : "selected_template";
    const command = { command: name, path: mode === "bad-path" ? "" : "/unused/fixture.md" };
    const dispose = mode === "extension" ? registerTelegramCommand({ name, handler() { assert.fail("Extension collision cannot execute"); } }) : undefined;
    let expansions = 0;
    f.deps.heldTurn = { async enqueue() { assert.fail("Refused preparation cannot enqueue"); }, templates: {
      getCommands: () => mode === "unregistered" ? [] : mode === "duplicate" ? [command, { ...command }] : [command],
      expand() { expansions++; throw new Error("Template unavailable"); },
    } };
    if (mode === "missing-expander") f.deps.heldTurn.templates!.expand = undefined!;
    const commands = createTelegramCommandHandlerTargetRuntime(f.deps), availability = mode === "unreadable" || mode === "wrong-command";
    const unreadable = { get snapshot() {
      if (!availability) assert.fail("Unavailable registry entry cannot inspect the original");
      return { update: { update_id: 1, message: { ...f.message, text: mode === "wrong-command" ? "/other_template" : `/${name}` } },
        source: { updateId: 1, journalBindingKey: "fixture", sourceSha256: "a".repeat(64) } };
    }, isCurrent() { assert.fail("Refused expansion cannot acquire a source owner"); }, bindCarrier() { assert.fail("Refused expansion cannot bind a carrier"); } };
    try {
      assert.equal(commands.canPrepareHeldCommand(name, {}), availability); assert.equal(expansions, 0);
      assert.equal(commands.prepareHeldCommand(name, unreadable, f.ctx, { target: { chatId: 7, threadId: 42 },
        assertSourceCurrent() { assert.fail("Refusal cannot activate source authority"); }, assertRecipientCurrent() { assert.fail("Refusal cannot activate a recipient"); } }, {}), undefined);
      assert.equal(expansions, mode === "unreadable" ? 1 : 0); assert.deepEqual(f.effects, []);
    } finally { dispose?.(); }
  });
}

test("/leader schedules only the exact private human operator command without confirmation", async t => {
  const f = createFencedCommandTargetFixture();
  t.after(() => f.confirmationRuntime.shutdown());
  const message = Object.assign(f.message, { text: "/leader" });
  let operator: number | undefined = 7;
  f.deps.getAllowedUserId = () => operator;
  f.deps.requestLeadership = (source, ctx) => {
    assert.equal(source, message);
    assert.equal(ctx, f.ctx);
    f.effects.push("scheduled");
    return true;
  };
  const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  assert.equal(await handle("leader", message, f.ctx), true);
  assert.deepEqual(f.effects.splice(0), ["scheduled"]);
  for (const change of [{ chat: { id: 7, type: "group" } }, { from: { id: 8, is_bot: false } },
    { from: { id: 7, is_bot: true } }, { message_thread_id: 0 }, { text: "/leader extra" },
    { guest_bot_caller_user: { id: 7 } }, { guest_query_id: "query" }, { edit_date: 1 }, { caption: "/leader" }]) {
    const original = { ...message };
    Object.assign(message, change);
    await handle("leader", message, f.ctx);
    Object.assign(message, original);
    for (const key of Object.keys(change)) if (!(key in original)) Reflect.deleteProperty(message, key);
  }
  operator = undefined;
  await handle("leader", message, f.ctx);
  assert.deepEqual(f.effects, []);
});

function createFencedCommandTargetFixture() {
  const confirmation = commandConfirmationFixture(7, 41);
  const message = { chat: { id: 7, type: "private" }, message_id: 11, message_thread_id: 41, from: { id: 7, is_bot: false } };
  const ctx = { session: "same-live-session" }, effects: string[] = [], diagnostics: string[] = [];
  let current = true, contextCurrent = true;
  const deps: TelegramCommandHandlerTargetRuntimeDeps<typeof message, typeof ctx> = {
    confirmations: confirmation.confirmations,
    assertExecutionCurrent(value) {
      assert.equal(value, message);
      if (!current) throw new Error("Command source authority revoked");
    },
    hasAbortHandler: () => true,
    clearPendingModelSwitch: () => { effects.push("clear-model"); },
    hasQueuedTelegramItems: () => false,
    clearQueuedTelegramItems: () => { effects.push("clear-queue"); return 0; },
    setFoldQueuedPromptsIntoHistory: () => { effects.push("fold"); },
    abortCurrentTurn: () => { effects.push("abort"); },
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: () => { effects.push("compact"); },
    updateStatus: () => { effects.push("update"); },
    isContextActive: value => value === ctx && contextCurrent,
    dispatchNextQueuedTelegramTurn: () => { effects.push("dispatch"); },
    enqueueContinueTurn: async () => { effects.push("continue"); },
    compact: () => { effects.push("compact"); },
    requestNewSession: () => { effects.push("new-session"); },
    allocateItemOrder: () => 0,
    allocateControlOrder: () => 0,
    appendControlItem: () => { effects.push("control"); },
    showStatus: async (chat, reply, value, thread) => {
      assert.deepEqual([chat, reply, value, thread], [7, 11, ctx, 41]);
      effects.push("status");
    },
    openModelMenu: async () => { effects.push("model"); },
    openThinkingMenu: async () => { effects.push("thinking"); },
    openQueueMenu: async () => { effects.push("queue"); },
    getAllowedUserId: () => 7,
    setMyCommands: async () => { effects.push("bot-sync"); },
    sendTextReply: async (chat, reply, _text, options) => {
      assert.deepEqual([chat, reply, options?.target?.threadId], [7, 11, 41]);
      effects.push("reply");
    },
    recordRuntimeEvent(_category, error, detail) {
      diagnostics.push(`${detail?.phase}:${(error as Error).message}`);
    },
  };
  return { message, ctx, deps, effects, diagnostics, confirmationRuntime: confirmation.runtime,
    revoke: () => { current = false; }, replaceContext: () => { contextCurrent = false; } };
}

async function withControlCommandSurface(surface: "selected" | "held", f: ReturnType<typeof createFencedCommandTargetFixture>, name: "stop" | "next",
  admission: Parameters<ReturnType<typeof createTelegramCommandHandlerTargetRuntime<typeof f.message, typeof f.ctx>>["prepareSelectedCommand"]>[3],
  run: (dispatch: () => Promise<boolean>, waitForExecution: () => Promise<void>) => Promise<void>): Promise<void> {
  if (surface === "selected") {
    const handler = createTelegramCommandHandlerTargetRuntime(f.deps), prepare = handler.prepareSelectedCommand;
    const dispatch = prepare({ name, args: "" }, [f.message], f.ctx, admission);
    assert.ok(dispatch);
    await run(dispatch, async () => {});
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-held-control-surface-"));
  const options = { path: join(dir, "journal.json"), botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }) };
  const journal = createTelegramUpdateJournalStore(options), key = createTelegramUpdateJournalBindingKey(options);
  const worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({ journal,
    getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: ctx => ctx === f.ctx,
    getQueueOwnerIdentity: () => ({ instanceId: "held-control", processId: process.pid, processBirthId: `${process.pid}:control`, sessionGeneration: 1 }),
    async defaultHandle() { assert.fail("Held control cannot replay through ordinary admission"); } });
  worker.start(f.ctx);
  try {
    await worker.waitForDrain();
    const held = worker.prepareLiveInput!(f.ctx, [100])!;
    journal.appendBatch([{ update_id: 100, message: { ...f.message, text: `/${name}` } }]);
    worker.signal(); await worker.waitForDrain(); assert.equal(held.confirmSaved(), true);
    const readiness = held.prepareSourceCompletion!()!, bind = readiness.bindCarrier;
    let completed = false;
    readiness.bindCarrier = value => {
      const native = bind(value);
      return native && { ...native, reportCompleted() {
        if (!admission.reportCompleted()) return false;
        completed = native.reportCompleted();
        return completed;
      } };
    };
    f.deps.assertExecutionCurrent = assertTelegramUpdateExecutionCurrent;
    const send = f.deps.sendTextReply;
    const plan = createTelegramCommandHandlerTargetRuntime(f.deps).prepareHeldCommand(name, readiness, f.ctx,
      { target: { chatId: 7, threadId: 42 }, assertSourceCurrent: admission.assertSourceCurrent, assertRecipientCurrent: admission.assertRecipientCurrent },
      { sendTextReply: (chat, anchor, text, options) => send(chat, anchor, text, options) });
    assert.ok(plan);
    const started = Promise.withResolvers<boolean>();
    assert.equal(held.prepareStatusConsumption!({ source: plan.source, assertCurrent: admission.assertRecipientCurrent, bindCarrier: plan.bindCarrier,
      execute() {
        const result = plan.execute();
        void result.then(started.resolve, started.reject);
        return result;
      } }), true);
    let released = false;
    await run(() => {
      if (released) return plan.execute();
      released = true;
      assert.equal(held.release(() => true), true);
      return started.promise;
    }, worker.waitForDrain);
    assert.deepEqual(plan.inspectCompletion(), completed ? readiness.snapshot.source : undefined);
    assert.equal(journal.read().entries.length, completed ? 0 : 1, "Only an exact native completion ACK disposes of the command source");
  } finally { await worker.stop(); rmSync(dir, { recursive: true, force: true }); }
}

for (const mode of ["current", "stale-before", "source-before", "source-during", "failure", "unissued", "issued", "diagnostic-throw", "reset-late"] as const) {
  test(`Detached command scheduling tracks pre-API work and conservative outcome (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), publication = createTelegramActivityPublicationRuntime();
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(); let effects = 0;
    f.deps.beginCommandEffectWork = () => { const work = publication.beginWork();
      if (mode === "stale-before") f.replaceContext(); if (mode === "source-before") f.revoke(); return work; };
    f.deps.openModelMenu = async () => { effects++; entered.resolve(); await finish.promise;
      if (mode === "unissued") throw new TelegramApiAuthorityError(false);
      if (mode === "issued") throw new TelegramApiAuthorityError(true);
      if (["failure", "diagnostic-throw", "reset-late"].includes(mode)) throw new Error("Unconfirmed started command effect"); };
    if (mode === "diagnostic-throw") f.deps.recordRuntimeEvent = () => { throw new Error("Diagnostics failed"); };
    const command = createTelegramCommandHandlerTargetRuntime(f.deps), accepted = command("model", f.message, f.ctx);
    assert.equal(publication.hasPending(), true, "Reservation precedes the first microtask and source completion"); assert.equal(await accepted, true);
    if (!["stale-before", "source-before"].includes(mode)) {
      await entered.promise; assert.equal(publication.hasPending(), true);
      let ordered = false; await publication.enqueue(async () => { ordered = true; }); assert.equal(ordered, true, "No new serialization");
      if (mode === "source-during") f.revoke();
      if (mode === "reset-late") { publication.reset(); assert.equal(publication.hasPending(), true); }
    }
    finish.resolve(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(publication.hasPending(), false); assert.equal(effects, ["stale-before", "source-before"].includes(mode) ? 0 : 1);
    assert.equal(publication.hasUnconfirmed(), ["source-during", "failure", "issued", "diagnostic-throw"].includes(mode));
    publication.reset(); assert.equal(publication.hasUnconfirmed(), false);
  });
}

async function createSelectedExtensionExecutionFixture(execute: (ctx: SelectedCommandExecution) => void | Promise<void>) {
  clearTelegramExtensionCommands();
  const f = createFencedCommandTargetFixture();
  let sourceCurrent = true, recipientCurrent = true, reports = 0;
  const dispose = registerTelegramCommand({ name: "producer", handler: () => assert.fail("No ordinary handler"),
    selected: { prepare: () => ({ kind: "command-only", execute }) } });
  const admission = {
    assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source changed"); },
    assertRecipientCurrent() { if (!recipientCurrent) throw new Error("Recipient changed"); },
    reportCompleted() { reports++; sourceCurrent = false; f.revoke(); return true; },
  };
  const prepared = await prepareTelegramSelectedExtensionCommand({ name: "producer", args: "exact" }, admission);
  assert.ok(prepared);
  return { ...f, prepared, admission, dispose, reports: () => reports,
    revokeSource() { sourceCurrent = false; f.revoke(); },
    revokeRecipient() { recipientCurrent = false; },
    cleanup() { dispose(); clearTelegramExtensionCommands(); } };
}

test("Selected extension execution explicitly reports once without awaiting detached replies", async () => {
  let execution!: SelectedCommandExecution, calls = 0, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await createSelectedExtensionExecutionFixture(ctx => {
    calls++; execution = ctx;
    ctx.assertCurrent();
    assert.equal(ctx.reportCompleted(), true);
    assert.equal(ctx.reportCompleted(), false);
    ctx.reply("first");
  });
  const replies: string[] = [];
  f.deps.sendTextReply = async (_chat, _reply, text, options) => {
    options?.assertAuthority?.(); replies.push(text); await held; options?.assertAuthority?.();
  };
  try {
    const issue = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedExtensionCommand(f.prepared, [f.message], f.ctx, f.admission);
    assert.ok(issue);
    // The plan and all ports must be captured before ordinary adapter replacement.
    f.admission.reportCompleted = () => assert.fail("No replacement report");
    f.admission.assertRecipientCurrent = () => {};
    f.deps.sendTextReply = async () => assert.fail("No replacement send");
    await issue();
    assert.equal(f.reports(), 1);
    assert.deepEqual(Object.keys(execution), ["assertCurrent", "reportCompleted", "reply"]);
    assert.equal(Object.isFrozen(execution), true);
    assert.throws(execution.assertCurrent, /Source|source/);
    execution.reply("after disposal");
    await issue();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(replies, ["first", "after disposal"]);
    f.revokeRecipient();
    assert.throws(() => execution.reply("stale"), /Recipient/);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reports(), 1);
    assert.equal(f.diagnostics.length, 2, "Late delivery success refuses without semantic replay");
  } finally { release(); f.cleanup(); }
});

for (const mode of ["return", "throw", "reject", "report-refused", "report-lost", "report-then-throw"] as const)
  test(`Selected extension execution never infers completion or replays (${mode})`, async () => {
    let calls = 0, reportCalls = 0;
    const f = await createSelectedExtensionExecutionFixture(ctx => {
      calls++;
      if (mode.startsWith("report")) {
        if (mode === "report-lost") assert.throws(ctx.reportCompleted, /Report lost/);
        else assert.equal(ctx.reportCompleted(), mode === "report-then-throw");
        assert.equal(ctx.reportCompleted(), false);
      }
      if (mode === "reject") return Promise.reject(new Error("Producer failed"));
      if (mode === "throw" || mode === "report-then-throw") throw new Error("Producer failed");
    });
    f.admission.reportCompleted = () => {
      reportCalls++;
      if (mode === "report-lost") throw new Error("Report lost");
      return mode === "report-then-throw";
    };
    try {
      const issue = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedExtensionCommand(f.prepared, [f.message], f.ctx, f.admission);
      assert.ok(issue);
      if (["throw", "reject", "report-then-throw"].includes(mode)) await assert.rejects(issue(), /Producer failed/);
      else await issue();
      await issue();
      assert.equal(calls, 1);
      assert.equal(reportCalls, mode.startsWith("report") ? 1 : 0);
      assert.deepEqual(f.effects, []);
    } finally { f.cleanup(); }
  });

for (const loss of ["source", "recipient", "registration", "context"] as const)
  for (const boundary of ["preparation", "issuance", "await"] as const)
    test(`Selected extension execution fences ${loss} at ${boundary}`, async () => {
      let calls = 0, release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const f = await createSelectedExtensionExecutionFixture(async ctx => {
        calls++; await held;
        assert.throws(ctx.assertCurrent, /changed|revoked|context/i);
        ctx.reportCompleted();
      });
      const revoke = () => {
        if (loss === "source") f.revokeSource();
        if (loss === "recipient") f.revokeRecipient();
        if (loss === "registration") f.dispose();
        if (loss === "context") f.replaceContext();
      };
      try {
        if (boundary === "preparation") revoke();
        const issue = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedExtensionCommand(f.prepared, [f.message], f.ctx, f.admission);
        if (boundary === "preparation") { assert.equal(issue, undefined); return; }
        assert.ok(issue);
        if (boundary === "issuance") revoke();
        const pending = issue();
        if (boundary === "await") { await issue(); assert.equal(calls, 1); revoke(); release(); }
        await assert.rejects(pending, /changed|revoked|context/i);
        await issue();
        assert.equal(calls, boundary === "await" ? 1 : 0);
        assert.equal(f.reports(), 0);
      } finally { release(); f.cleanup(); }
    });

test("Selected extension command leaf refuses groups and generated branch without effects", async () => {
  const f = await createSelectedExtensionExecutionFixture(() => assert.fail("No execution"));
  try {
    const owner = createTelegramCommandHandlerTargetRuntime(f.deps);
    assert.equal(owner.prepareSelectedExtensionCommand(f.prepared, [], f.ctx, f.admission), undefined);
    assert.equal(owner.prepareSelectedExtensionCommand(f.prepared, [f.message, f.message], f.ctx, f.admission), undefined);
    assert.equal(owner.prepareSelectedExtensionCommand({ ...f.prepared, plan: { kind: "generated-prompt", prompt: "exact" } }, [f.message], f.ctx, f.admission), undefined);
    assert.deepEqual(f.effects, []);
    assert.equal(f.reports(), 0);
  } finally { f.cleanup(); }
});

for (const mode of ["current", "response-loss", "registration-loss", "context-loss", "failed"] as const)
  test(`Selected extension replies retain recipient-only rendered/direct authority (${mode})`, async () => {
    let execution!: SelectedCommandExecution;
    const f = await createSelectedExtensionExecutionFixture(ctx => { execution = ctx; ctx.reportCompleted(); });
    resetTransportReplyDedup();
    const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    const requests: Record<string, unknown>[] = [], ownership: number[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body))); await held;
      if (mode === "failed") throw new Error("Supplied delivery failure");
      if (mode === "response-loss") f.revokeRecipient();
      if (mode === "registration-loss") f.dispose();
      if (mode === "context-loss") f.replaceContext();
      return new Response(JSON.stringify({ ok: true, result: { message_id: requests.length } }));
    };
    const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
    const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
      renderTelegramMessage: () => [{ text: "first" }, { text: "tail" }],
      sendMessage: api.sendMessage, editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage,
      recordOwnership({ messageId }) { ownership.push(messageId); },
    });
    let finishDelivery!: () => void;
    const delivered = new Promise<void>(resolve => { finishDelivery = resolve; });
    f.deps.sendTextReply = async (...args) => {
      try { await rendered.sendTextReply(...args); } finally { finishDelivery(); }
    };
    try {
      const issue = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedExtensionCommand(f.prepared, [f.message], f.ctx, f.admission);
      assert.ok(issue); await issue();
      // Neither a disposed original, carrier drift nor an ended chooser may cancel this reply.
      f.message.chat.id = 99; f.message.message_thread_id = 88; f.message.message_id = 77;
      execution.reply("exact reply");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.chat_id, 7);
      assert.equal(requests[0]?.message_thread_id, 41);
      assert.deepEqual(requests[0]?.reply_parameters, { message_id: 11, allow_sending_without_reply: true });
      release();
      await delivered;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.reports(), 1);
      assert.equal(requests.length, mode === "current" ? 2 : 1);
      assert.deepEqual(ownership, mode === "current" ? [1, 2] : []);
      assert.equal(f.diagnostics.length, mode === "current" ? 0 : 1);
    } finally {
      release(); globalThis.fetch = originalFetch;
      if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
      f.cleanup(); resetTransportReplyDedup();
    }
  });

for (const mode of ["current", "save-retry", "no-owner", "no-native", "wrong-command", "plan-refused", "plan-throw", "owner-replaced", "plan-replaced", "target-mismatch", "drop-branch", "local-lost", "release-lost", "execute-lost", "ack-lost", "peek-recipient", "source-stopped", "getter-copy", "proof-wrong", "proof-missing", "proof-copy", "ipc-current", "ipc-lost", "ipc-late", "ipc-wrong-source", "ipc-execute-lost", "ipc-ack-lost", "ipc-recipient-lost", "ipc-recipient-late", "captured-recipient", "captured-recipient-disposed"] as const) {
  test(`Captured status peer composes native save/apply/release with independent warm ACK (${mode})`, async () => {
    await withWorkspaceRestoreFixture(async w => {
      w.request.source.updateIds = [100];
      const f = createFencedCommandTargetFixture(), registration = createTelegramBusFollowerRegistrationState();
      const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: ["live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2", "live-thread-rebind-command-set-v1", "selected-menu-delivery-v1", "held-menu-aliases-v1"] });
      registration.setRegistered(true, w.request.binding.target, { slot: "A", generation: "registration", leaderProtocol: protocol });
      const options = { path: `${w.path}.recipient.json`, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }) }, journal = createTelegramUpdateJournalStore(options), key = createTelegramUpdateJournalBindingKey(options);
      let defaults = 0, prepares = 0, getters = 0, appends = 0, removals = 0, menus = 0, applications = 0, available = true, recipientAvailable = true, observingQuery = false;
      let worker!: ReturnType<typeof createTelegramUpdateWorkerRuntime<typeof f.ctx>>;
      const lifecycle = historicalLiveLifecycle(f.ctx, { resolveBinding: () => ({ runtimeKey: "status-peer", recoveryKey: key,
        journal: { ...journal, appendBatch(updates) { appends++; return journal.appendBatch(updates); }, removeCompletedExact(...args: Parameters<typeof journal.removeCompletedExact>) {
          removals++; const result = journal.removeCompletedExact(...args); if (mode === "ack-lost" || mode === "ipc-ack-lost") throw new Error("ACK lost"); return result;
        } } }), createWorker(source) {
        const deps = { journal: source, getJournalBindingKey: () => key, hasAuthority: () => true, isContextCurrent: (ctx: typeof f.ctx) => ctx === f.ctx,
          getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:peer`, sessionGeneration: 1 }) };
        return worker = mode === "no-native" ? createTelegramUpdateWorkerRuntime({ ...deps, executeUpdate() { defaults++; return { kind: "complete" }; } })
          : createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({ ...deps, async defaultHandle() { defaults++; } });
      } });
      let recipient = () => {
        const intent = w.store.listLiveRebindings()[0];
        if (!available || !recipientAvailable || !intent || intent.phase !== "released") throw new Error("Recipient unavailable");
        assert.deepEqual(registration.getTarget(), w.request.target);
      };
      f.deps.getAllowedUserId = () => 7; f.deps.assertExecutionCurrent = () => { if (!available) throw new Error("Source stale"); };
      f.deps.showStatus = async (_chat, _reply, _ctx, thread, options) => { menus++; assert.equal(thread, w.request.target.threadId); assert.equal(options?.assertAuthority, recipient); };
      const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
      let plan: ReturnType<typeof commands.prepareHeldCommand>;
      const owner = { isCurrent: () => available, assertRecipientCurrent: recipient,
        prepare(readiness: Parameters<typeof commands.prepareHeldCommand>[1], ctx: typeof f.ctx, input: Parameters<typeof commands.prepareHeldCommand>[3]) {
          prepares++; if (mode === "plan-refused") return undefined; if (mode === "plan-throw") throw new Error("Preparation return lost");
          plan = commands.prepareHeldCommand("start", readiness, ctx, input);
          if (plan && (mode === "execute-lost" || mode === "ipc-execute-lost")) { const execute = plan.execute; plan.execute = async () => { await execute(); throw new Error("Execution return lost"); }; }
          return plan;
        } };
      const targetOwner = createTelegramBusFollowerLiveRebindTarget({ instanceId: "old", getContextAuthority: () => ({ executor: w.auth.executor,
        profileBindingKey: "scope", operatorUserId: 7, cwd: "/repo", sessionId: "session", generation: 1, leaderProtocol: protocol }),
        readLiveRebindIntent: () => w.store.listLiveRebindings()[0], topicTargetStore: w.threads,
        registrationState: { ...registration, setRegistered(...args) { applications++; registration.setRegistered(...args); if (mode === "local-lost") throw new Error("Local reply lost"); } },
        getWorkspaceAdmission: () => createTelegramWorkspaceAdmissionLedger({ path: `${w.path}.status-admission`, profileKey: "scope",
          owner: { processId: process.pid, processBirthId: `${process.pid}:status` }, getProcessLiveness: () => "alive" }) });
      if (mode.startsWith("captured-recipient")) {
        const captured = targetOwner.prepareLiveCommandRecipient({ operationId: w.request.operationId, registrationGeneration: "registration", sessionId: "session", sourceUpdateIds: [100], target: w.request.target }, f.ctx);
        assert.ok(captured); assert.equal(captured.isCurrent(), true); assert.throws(captured.assertRecipientCurrent, /released intent/);
        recipient = captured.assertRecipientCurrent; owner.assertRecipientCurrent = recipient; owner.isCurrent = captured.isCurrent;
      }
      const peer = createTelegramBusFollowerLiveRebindRuntime({ getAdmission: () => lifecycle,
        getCommandOwner(input) { getters++; if (mode === "no-owner" || parseTelegramCommand((input.updates[0]!.message as Record<string, unknown>).text as string)?.name !== "start") return undefined;
          if (mode === "getter-copy") { input.selectedCommand!.target.threadId = 99; input.updates[0]!.message = { text: "/abort" }; }
          return owner;
        }, async applyTarget(input, ctx) { const result = await targetOwner(input, ctx); if (mode === "release-lost" && input.liveRebind?.release) throw new Error("Release reply lost");
          if (observingQuery && mode === "ipc-recipient-late") recipientAvailable = false;
          return result; } });
      const envelope = { kind: "leader.prepareLiveRebind" as const, requestId: "save", recipientInstanceId: "old", recipientRegistrationGeneration: "registration", recipientSessionId: "session",
        recipientBindingKey: key, operationId: w.request.operationId, selectedCommand: { name: "start" as const, target: { ...w.request.target } }, sentAtMs: 1000,
        updates: [{ update_id: 100, message: { message_id: 11, message_thread_id: w.request.target.threadId, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: mode === "wrong-command" ? "/model" : "/start" } }] };
      const fields = { requestId: "apply", recipientInstanceId: "old", recipientRegistrationGeneration: "registration", recipientSessionId: "session", recipientBindingKey: key,
        operationId: w.request.operationId, sourceUpdateIds: [100], preparedSource: undefined as TelegramBusPreparedCommandSource | undefined,
        selectedCommand: { name: "start" as const, target: { ...w.request.target } }, sentAtMs: 1000 };
      const apply = { ...fields, kind: "leader.applyLiveRebind" as const, mode: "apply" as const }, release = { ...fields, kind: "leader.settleLiveRebind" as const, mode: "release" as const };
      await lifecycle.onSessionStart(f.ctx); await worker.waitForDrain();
      try {
        const refusal = ["no-owner", "no-native", "wrong-command", "plan-refused", "plan-throw"].includes(mode);
        if (refusal) { await assert.rejects(() => peer.save(envelope, f.ctx, () => true)); assert.equal(appends, ["plan-refused", "plan-throw"].includes(mode) ? 1 : 0);
          if (prepares) { await assert.rejects(() => peer.save(envelope, f.ctx, () => true)); assert.equal(prepares, 1); }
          assert.equal(defaults, 0); assert.equal(menus, 0); assert.equal(applications, 0); return; }
        const saved = await peer.save(envelope, f.ctx, () => true); assert.deepEqual(saved.selectedCommand, fields.selectedCommand);
        assert.ok(saved.preparedSource); assert.deepEqual(saved.preparedSource, plan!.source);
        apply.preparedSource = { ...saved.preparedSource }; release.preparedSource = { ...saved.preparedSource };
        if (mode === "save-retry") assert.deepEqual(await peer.save(envelope, f.ctx, () => true), saved);
        assert.equal(prepares, 1); assert.equal(getters, 1); assert.equal(appends, 1); assert.equal(menus, 0); assert.equal(defaults, 0);
        const before = readFileSync(options.path, "utf8");
        if (mode === "proof-wrong") apply.preparedSource!.sourceSha256 = "f".repeat(64);
        if (mode === "proof-missing") apply.preparedSource = undefined;
        if (mode === "proof-copy") saved.preparedSource!.sourceSha256 = "f".repeat(64);
        if (mode === "owner-replaced") owner.prepare = () => undefined;
        if (mode === "plan-replaced") plan!.execute = async () => true;
        const committed = (await w.store.commitLiveRebind(w.request, { kind: "follower", instanceId: "old", sessionId: "session", generation: "registration" }, w.auth))!;
        if (["owner-replaced", "plan-replaced", "target-mismatch", "drop-branch", "proof-wrong", "proof-missing"].includes(mode)) {
          await assert.rejects(peer.apply({ ...apply, selectedCommand: mode === "drop-branch" ? undefined : mode === "target-mismatch" ? { name: "start", target: { chatId: 7, threadId: 99 } } : apply.selectedCommand }, f.ctx, () => true));
          assert.equal(applications, 0); assert.equal(readFileSync(options.path, "utf8"), before); assert.equal(defaults, 0); return;
        }
        if (mode === "local-lost") { await assert.rejects(peer.apply(apply, f.ctx, () => true)); assert.equal((await peer.apply({ ...apply, mode: "inspect" }, f.ctx, () => true)).status, "applied"); }
        else assert.equal((await peer.apply(apply, f.ctx, () => true)).status, "applied");
        assert.equal(applications, 1); assert.equal(menus, 0); assert.equal(readFileSync(options.path, "utf8"), before);
        w.store.advanceLiveRebind(committed, "release", w.auth);
        if (mode === "release-lost") await assert.rejects(peer.settle(release, f.ctx, () => true)); else assert.equal((await peer.settle(release, f.ctx, () => true)).status, "released");
        await worker.waitForDrain(); await new Promise(resolve => setImmediate(resolve)); await worker.waitForDrain();
        assert.equal(defaults, 0); assert.equal(menus, 1); assert.equal(removals, 1); assert.equal(prepares, 1);
        if (mode === "source-stopped") await worker.stop();
        if (mode === "source-stopped") { await assert.rejects(peer.settle({ ...release, mode: "observe-command" }, f.ctx, () => true)); return; }
        else { const observed = await peer.settle({ ...release, mode: "observe-command" }, f.ctx, () => true);
          assert.ok(observed.status === "command-observed");
          assert.equal(observed.command, mode === "execute-lost" || mode === "ipc-execute-lost" ? "unknown" : "completed");
          assert.equal(!!observed.sourceAck, mode !== "ack-lost" && mode !== "ipc-ack-lost");
          if (mode === "peek-recipient") await assert.rejects(peer.settle({ ...release, mode: "observe-command", recipientSessionId: "other" }, f.ctx, () => true)); }
        if (mode.startsWith("ipc-")) {
          const socketPath = getTelegramBusFollowerSocketPath("old", dirname(w.path)); let observations = 0, dropped = false;
          const receive = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId: "old", getAuthSecret: () => "secret", getRegistrationGeneration: () => "registration",
            getRecipientBindingKey: () => "manual:old", getLiveRebindJournalBindingKey: () => key, getSessionId: () => "session", getContext: () => f.ctx,
            getLeaderProtocol: () => protocol, getLocalProtocol: () => protocol, isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true,
            isLiveRebindSettleEnabled: () => true, isLiveRebindCommandSetEnabled: () => available, handleLiveRebindSave: peer.save, handleLiveRebindApply: peer.apply,
            async handleLiveRebindSettle(envelope, ctx, current) { observations++; const result = await peer.settle(envelope, ctx, current);
              if (mode === "ipc-late") available = false;
              return mode === "ipc-wrong-source" && "sourceAck" in result ? { ...result, sourceAck: { ...result.sourceAck!, sourceSha256: "f".repeat(64) } } : result;
            }, durableAdmission: { async admit() { assert.fail("Observation cannot enter ordinary admission"); } } });
          const server = mode === "ipc-lost" ? createTelegramBusLocalServer({ socketPath, async handleEnvelope(envelope: TelegramBusEnvelope) {
            assert.equal(envelope.kind, "leader.settleLiveRebind"); if (envelope.kind !== "leader.settleLiveRebind") throw new Error("Wrong query");
            observations++; const result = await peer.settle(envelope, f.ctx, () => true); if (!dropped) { dropped = true; return undefined; }
            return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result };
          } }) : receive;
          let observationId = 0;
          const control = createTelegramBusLiveRebindController({ getFollower: () => ({ instanceId: "old", sessionId: "session", registrationGeneration: "registration", slot: "A", cwd: "/repo",
            pid: process.pid, processBirthId: `${process.pid}:status`, sessionGeneration: 1, busSocketPath: socketPath, target: registration.getTarget(), protocol, connectedAtMs: 1, lastHeartbeatMs: 1 }),
            localProtocolIdentity: protocol, getAuthSecret: () => "secret", createRequestId: () => `observe-command-${++observationId}`, timeoutMs: 250 });
          const query = { operationId: w.request.operationId, instanceId: "old", sessionId: "session", recipientBindingKey: key, isCurrent: () => true, mode: "observe-command" as const,
            sourceUpdateIds: [100], slot: "A", target: w.request.target, oldTarget: w.request.binding.target, selectedCommand: release.selectedCommand, preparedSource: release.preparedSource };
          const sourceBefore = readFileSync(options.path, "utf8"); observingQuery = true;
          if (mode === "ipc-recipient-lost") recipientAvailable = false;
          try { await server.start(); if (mode === "ipc-lost") await assert.rejects(control(query), /Timed out|closed/);
            const result = await control(query);
            if (["ipc-late", "ipc-wrong-source", "ipc-recipient-lost", "ipc-recipient-late"].includes(mode)) assert.equal(result, undefined);
            else { assert.equal(result?.status, "command-observed"); if (result?.status === "command-observed") {
              assert.equal(result.command, mode === "ipc-execute-lost" ? "unknown" : "completed"); assert.equal(!!result.sourceAck, mode !== "ipc-ack-lost"); } }
            assert.equal(observations, mode === "ipc-lost" ? 2 : 1); assert.equal(prepares, 1); assert.equal(appends, 1); assert.equal(applications, 1); assert.equal(menus, 1); assert.equal(removals, 1);
            assert.equal(readFileSync(options.path, "utf8"), sourceBefore);
          } finally { await server.stop(); }
          if (mode === "ipc-late" || mode === "ipc-recipient-lost" || mode === "ipc-recipient-late") return;
        }
        assert.equal((await peer.settle(release, f.ctx, () => true)).status, "released"); assert.equal(menus, 1); assert.equal(removals, 1);
        if (mode === "captured-recipient-disposed") { await worker.stop(); recipient(); assert.equal(plan!.inspectCompletion(), undefined); }
        else if (mode === "captured-recipient") recipient();
      } finally { await lifecycle.onSessionShutdown(); }
    }, "follower");
  });
}

test("Held command registry refuses unsupported names and unavailable declared effects before reading a source", () => {
  const f = createFencedCommandTargetFixture(), commands = createTelegramCommandHandlerTargetRuntime(f.deps);
  const unreadable = { get snapshot() { return assert.fail("Rejected preparation cannot read or hold a source"); } } as unknown as Parameters<typeof commands.prepareHeldCommand>[1];
  const admission = { target: { chatId: 7, threadId: 42 }, assertSourceCurrent() { assert.fail("Preparation cannot execute"); },
    assertRecipientCurrent() { assert.fail("Preparation cannot activate a recipient"); } };
  for (const name of ["__proto__", "constructor", "extension", "stop", "continue"]) {
    assert.equal(commands.canPrepareHeldCommand(name), false);
    assert.equal(commands.prepareHeldCommand(name, unreadable, f.ctx, admission), undefined);
  }
  const effects = { showStatus: f.deps.showStatus, sendTextReply: f.deps.sendTextReply };
  for (const name of ["start", "abort"] as const) {
    for (const invalid of [null, {}, { [name === "start" ? "sendTextReply" : "showStatus"]: effects[name === "start" ? "sendTextReply" : "showStatus"] }]) {
      assert.equal(commands.canPrepareHeldCommand(name, invalid as Parameters<typeof commands.prepareHeldCommand>[4]), false);
      assert.equal(commands.prepareHeldCommand(name, unreadable, f.ctx, admission, invalid as Parameters<typeof commands.prepareHeldCommand>[4]), undefined);
    }
  }
  assert.equal(commands.canPrepareHeldCommand("abort"), false);
  assert.equal(commands.canPrepareHeldCommand("start"), true);
  for (const name of ["start", "abort"]) assert.equal(commands.canPrepareHeldCommand(name, effects), true);
  assert.equal(commands.prepareHeldCommand("abort", unreadable, f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

test("Held control registry refuses incomplete semantic ports before source observation", () => {
  const f = createFencedCommandTargetFixture();
  const unavailable = () => assert.fail("Registry availability cannot execute command semantics or delivery");
  const effects = { sendTextReply: async () => unavailable() };
  const complete = { ...f.deps, cancelNextTransitionAnnouncements: unavailable,
    requestNextDispatchAnnouncement: unavailable, markActiveTurnNextAbortAnnouncement: unavailable };
  const unreadable = { get snapshot() { return assert.fail("Incomplete composition cannot read or hold a source"); } } as unknown as Parameters<ReturnType<typeof createTelegramCommandHandlerTargetRuntime>["prepareHeldCommand"]>[1];
  const admission = { target: { chatId: 7, threadId: 42 }, assertSourceCurrent: unavailable, assertRecipientCurrent: unavailable };
  for (const name of ["stop", "next"] as const) {
    assert.equal(createTelegramCommandHandlerTargetRuntime(complete).canPrepareHeldCommand(name, effects), true);
    const ports = name === "stop" ? ["cancelNextTransitionAnnouncements", "clearQueuedTelegramItems"] : ["requestNextDispatchAnnouncement", "markActiveTurnNextAbortAnnouncement"];
    for (const port of ports) {
      const deps = { ...complete }; Reflect.deleteProperty(deps, port);
      const handler = createTelegramCommandHandlerTargetRuntime(deps);
      assert.equal(handler.canPrepareHeldCommand(name, effects), false);
      assert.equal(handler.prepareHeldCommand(name, unreadable, f.ctx, admission, effects), undefined);
    }
  }
  assert.deepEqual(f.effects, []);
});

for (const [name, idle, semantics, delivery] of [
  ["start", false, [], "menu"],
  ["abort", false, ["clear-model", "cancel-next", "fold:true", "abort", "update"], "reply"],
  ["continue", false, ["enqueue"], undefined],
  ["stop", false, ["clear-model", "cancel-next", "clear-queue", "fold:false", "abort", "update"], "reply"],
  ["next", false, ["clear-model", "fold:false", "announce-dispatch", "announce-abort", "abort", "update"], undefined],
  ["next", true, ["clear-model", "announce-dispatch", "dispatch", "update"], undefined],
] as const) {
  // The key, target and reattachment fences are shared; exercise those cuts once.
  const faults = name === "abort" ? ["none", "bind-busy", "semantic-busy", "semantic-busy-replaced", "semantic-busy-entered", "semantic-busy-revoked", "execute-busy", "execute-busy-replaced", "reply-busy", "reply-busy-replaced", "reply-busy-lost", "release-ack", "completion-ack", "completion-refused", "wrong-target", "wrong-key", "wrong-secret", "stale-registration", "still-held"]
    : name === "continue" ? ["none", "release-ack", "completion-ack", "completion-refused"]
    : ["none", "release-ack", "completion-ack"];
  if (!idle) faults.push("coordinator");
  if (name === "continue") faults.push("coordinator-busy-observation", "coordinator-late-withdrawn", "coordinator-busy-admission", "coordinator-late-superseded", "coordinator-late-stale", "coordinator-late-timeout", "coordinator-late-drift");
  if (name === "abort") faults.push("coordinator-source", "coordinator-donor-busy", "coordinator-donor-lost", "coordinator-release-ack", "coordinator-apply-read", "coordinator-proof-rebound", "coordinator-proof-release", "coordinator-proof-issue-input", "coordinator-proof-stale", "coordinator-ack-busy", "coordinator-after-ack-busy", "coordinator-replaced", "coordinator-expired", "coordinator-drift", "coordinator-redraw");
  for (const fault of faults) test(`Held /${name} consumes the selected polling original once (${idle ? "idle/" : ""}${fault})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "held-command-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = createFencedCommandTargetFixture(), target = { chatId: 7, threadId: 42 };
    let proofBusy = false, refusedEntries = 0, invalidateProof: (() => void) | undefined;
    const leaderTransaction: typeof withTelegramRuntimeStateTransaction = (path, operation, options) => {
      if (proofBusy) {
        proofBusy = false;
        invalidateProof?.();
        refusedEntries++;
        throw new TelegramFileTransactionBusyError("Telegram State SQLite mutex is busy.");
      }
      return withTelegramRuntimeStateTransaction(path, operation, options);
    };
    const source = unregisteredForwardingSource<typeof f.ctx>(dir, "old", "manual:owner", () => assert.fail("Unexpected forward"),
      undefined, leaderTransaction);
    const update = source.select(100, !fault.startsWith("coordinator"), `/${name}`);
    let before = source.read(), proof = source.proof(100);
    const recoveryKey = proof.journalBindingKey;
    const deliveries: unknown[] = [];
    f.deps.isIdle = () => idle;
    f.deps.hasActiveTelegramTurn = () => !idle;
    f.deps.hasQueuedTelegramItems = () => true;
    f.deps.setFoldQueuedPromptsIntoHistory = fold => {
      f.effects.push(`fold:${fold}`);
      if (fault.startsWith("semantic-busy")) blockEntry = true;
    };
    f.deps.cancelNextTransitionAnnouncements = () => { f.effects.push("cancel-next"); };
    f.deps.requestNextDispatchAnnouncement = () => { f.effects.push("announce-dispatch"); };
    f.deps.markActiveTurnNextAbortAnnouncement = () => { f.effects.push("announce-abort"); return true; };
    let ordinary = 0, releases = 0;
    let blockEntry = false, ackReads = 0;
    if (fault.startsWith("semantic-busy")) {
      const abort = f.deps.abortCurrentTurn;
      f.deps.abortCurrentTurn = () => {
        withTelegramRuntimeStateTransaction(source.statePath, () => {}, { attempts: 1 });
        abort();
      };
      if (fault === "semantic-busy-revoked") f.deps.getAllowedUserId = () => refusedEntries ? undefined : 7;
    }
    const replyGate = Promise.withResolvers<void>(), replyDone = Promise.withResolvers<"settled" | "unconfirmed">();
    if (fault.startsWith("reply-busy")) {
      resetTransportReplyDedup();
      t.after(resetTransportReplyDedup);
      f.deps.beginCommandEffectWork = () => ({ settle: replyDone.resolve });
    }
    const removalAttempts: string[][] = [];
    let item: Queue.PendingTelegramTurn | undefined;
    if (name === "continue") {
      f.deps.enqueueContinueTurn = async () => assert.fail("Ordinary continue admission");
      f.deps.heldTurn = { async enqueue(message, ctx, kind, admission) {
        admission.assertCurrent();
        assert.equal(ctx, f.ctx);
        assert.equal(kind, "continue");
        f.effects.push("enqueue");
        const turn = await Turns.buildTelegramPromptTurnRuntime({ messages: [message], telegramPrefix: "[telegram]", queueOrder: 1,
          rawText: "continue", files: [], inferImageMimeType: () => undefined, admissionScope: "held-continue", admissionJournalBinding: recoveryKey });
        admission.assertCurrent();
        item = { ...turn, queueLane: "control", laneOrder: 1, statusSummary: "continue" };
        admission.report(item.admissionReceipts ?? []);
      } };
    }
    f.deps.assertExecutionCurrent = assertTelegramUpdateExecutionCurrent;
    const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
    let worker!: ReturnType<typeof createTelegramUpdateWorkerRuntime<typeof f.ctx>>;
    const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<typeof f.ctx>({
      resolveBinding: source.input.resolveBinding,
      createWorker(journal): typeof worker {
        if (name === "continue") {
          const dispose = journal.completeQueuedExact!;
          journal.completeQueuedExact = (...args) => {
            removalAttempts.push([...f.effects]);
            // The pre-release digest cannot spend the now-queued original.
            if (fault === "completion-refused") return dispose(args[0], [{ ...args[1][0]!, sourceSha256: proof.sourceSha256 }]);
            const result = dispose(...args);
            if (fault === "completion-ack") throw new Error("Queue completion ACK lost");
            return result;
          };
        }
        const remove = journal.removeCompletedExact!;
        journal.removeCompletedExact = (...args) => {
          removalAttempts.push([...f.effects]);
          if (fault === "completion-refused") throw new Error("Removal unavailable");
          const result = remove(...args);
          if (fault === "completion-ack") throw new Error("Removal ACK lost");
          return result;
        };
        return worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({
          journal, getJournalBindingKey: () => recoveryKey, getQueueOwnerIdentity: source.getOwner,
          hasAuthority: () => true, isContextCurrent: ctx => ctx === f.ctx,
          prepareUpdateForExecution(update) {
            if (fault === "bind-busy") blockEntry = true;
            return update;
          },
          beforeQueueReceiptPublished: (...args) => commands.prepareHeldQueueReceipt(...args),
          async defaultHandle() { ordinary++; assert.fail("Command escaped into ordinary dispatch"); },
        });
      },
    });
    await lifecycle.onSessionStart(f.ctx);
    t.after(() => lifecycle.onSessionShutdown());
    assert.equal(lifecycle.getJournalBindingKey(), undefined);
    const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: [
      TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY, TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT,
      "live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2",
      "live-thread-rebind-command-set-v1", "selected-menu-delivery-v1", "held-menu-aliases-v1", "live-rebind-pre-dispatch-reader-v2", "live-rebind-pre-dispatch-v1"] });
    const { statePath, leader, owner } = source;
    const auth = { executor: { instanceId: owner.instanceId!, leaderEpoch: String(owner.leaderEpoch) },
      operatorUserId: 7, isCurrent: () => leader.owns() };
    const storage = { path: statePath, telegramProfile: "default", getNowMs: () => 1000 };
    let appliedRead = false, verifiedRead = false;
    const writer = createTelegramTopicTargetStore({ ...storage, consolidated: {
      captureAuthority: () => auth.isCurrent, publishIfOwned: leader.publishStateSectionIfOwned!, stateTransaction: leaderTransaction,
    } });
    const reader = createTelegramTopicTargetStore({ ...storage, canPersist: () => false, consolidated: {
      captureAuthority: () => undefined, publishIfOwned() { assert.fail("Follower cannot publish Workspace"); },
      stateTransaction(path, operation, options) {
        if (blockEntry) {
          blockEntry = false;
          refusedEntries++;
          if (fault === "semantic-busy-entered") withTelegramRuntimeStateTransaction(path, operation, options);
          if (fault === "semantic-busy-replaced" || fault === "execute-busy-replaced" || fault === "reply-busy-replaced") registration.setRegistered(true, target, { slot: "A", generation: "new", leaderProtocol: protocol });
          throw new TelegramFileTransactionBusyError("Telegram State SQLite mutex is busy.");
        }
        return withTelegramRuntimeStateTransaction(path, operation, options);
      },
    } });
    const restore = { profileName: "default", tokenSha256: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }).tokenSha256, getNowMs: storage.getNowMs };
    await writer.load();
    await withWorkspaceRestoreFixture(async w => {
      writer.upsert(w.request.owner);
      writer.upsertWorkspaceBinding(w.request.binding);
      await writer.persist();
      await writer.load();
    }, "follower");
    await reader.load();
    const workspace = writer.workspaceRestore(restore), intents = reader.workspaceRestore(restore);
    if (fault === "coordinator-proof-rebound") {
      const commit = workspace.commitLiveRebind;
      workspace.commitLiveRebind = async (...args) => {
        const intent = await commit.apply(workspace, args);
        if (intent?.phase === "rebound") proofBusy = true;
        return intent;
      };
    } else if (fault.startsWith("coordinator-proof-")) {
      const advance = workspace.advanceLiveRebind;
      workspace.advanceLiveRebind = (intent, step, grant) => {
        const next = advance.call(workspace, intent, step, grant);
        if (next && (fault === "coordinator-proof-" + step || (step === "issue-input" && fault === "coordinator-proof-stale"))) proofBusy = true;
        return next;
      };
    }
    if (fault === "coordinator-apply-read") {
      const list = workspace.listLiveRebindings;
      workspace.listLiveRebindings = () => {
        if (appliedRead) {
          appliedRead = false;
          // A concurrent State writer must not enter between the intent read and registration rotation.
          assert.throws(() => withTelegramRuntimeStateTransaction(statePath, () => {}, { attempts: 1 }),
            TelegramFileTransactionBusyError);
          verifiedRead = true;
        }
        return list.call(workspace);
      };
    }
    const binding = writer.listWorkspaceBindings()[0]!, oldTarget = binding.target, record = writer.list()[0]!;
    const operationId = "restore", instanceId = record.instanceId, sessionId = binding.sessionId;
    assert.ok(instanceId && sessionId);
    const socketPath = getTelegramBusFollowerSocketPath(instanceId, dir);
    const registry = createTelegramBusFollowerRegistry(), registration = createTelegramBusFollowerRegistrationState();
    const identity = { ...source.getOwner(), cwd: binding.cwd };
    let activeSecret: string | undefined;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: statePath, stateProfile: "default",
      profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "fixture" }),
      owner: { processId: process.pid, processBirthId: identity.processBirthId }, getProcessLiveness: () => "alive" });
    const targetOwner = createTelegramBusFollowerLiveRebindTarget<typeof f.ctx>({ instanceId,
      getContextAuthority: createTelegramBusFollowerTargetContextGetter({ capability: "live-thread-rebind-apply-v1",
        isContextCurrent: ctx => ctx === f.ctx, getSessionId: () => sessionId, getCwd: () => identity.cwd,
        getGeneration: () => identity.sessionGeneration, getProfileBindingKey: ledger.getProfileKey, getOperatorUserId: () => 7,
        getAuthenticatedSecret: () => activeSecret, getLeaderProtocol: registration.getLeaderProtocol,
        getLeaderState: leader.getState, ownsWorkerEndpoint: lock => leader.owns() && lock.busSocketPath === owner.busSocketPath }),
      readLiveRebindIntent: id => intents.listLiveRebindings().find(intent => intent.request.operationId === id),
      topicTargetStore: reader, registrationState: registration, getWorkspaceAdmission: () => ledger });
    const samples: unknown[] = [];
    const peer = createTelegramBusFollowerLiveRebindRuntime<typeof f.ctx>({
      getAdmission: () => lifecycle,
      observeWork(previous) {
        samples.push(previous);
        return { sessionBusy: true, targetWork: false, deliveryPending: false, unknown: false };
      },
      getCommandOwner(input, context) {
        const recipient = targetOwner.prepareLiveCommandRecipient({ operationId: input.operationId,
          registrationGeneration: input.recipientRegistrationGeneration, sessionId: input.recipientSessionId,
          sourceUpdateIds: input.updates.map(value => value.update_id), target: input.selectedCommand!.target }, context);
        assert.ok(recipient);
        if (fault.startsWith("reply-busy")) return createTelegramFollowerSelectedCommandBinding({
          name, ctx: context, target, operationId, registrationGeneration: input.recipientRegistrationGeneration, recipient,
          command: {
            canPrepareHeldCommand: commands.canPrepareHeldCommand,
            prepareHeldCommand(command, readiness, ctx, admission, effects) {
              const send = effects!.sendTextReply!;
              return commands.prepareHeldCommand(command, readiness, ctx, admission, {
                async sendTextReply(...args) {
                  await replyGate.promise;
                  blockEntry = true;
                  return send(...args);
                },
              });
            },
          },
          async deliver(effect, assertAuthority) {
            assertAuthority();
            assert.equal(effect.kind, "send-text");
            deliveries.push(["reply", target, effect.replyToMessageId]);
            if (fault === "reply-busy-lost") throw new TelegramApiCommitUnknownError("sendMessage", new Error("lost reply"));
            return { operationId, registrationGeneration: input.recipientRegistrationGeneration, effect: effect.kind,
              recipient: { sessionId, sessionGeneration: identity.sessionGeneration, processId: identity.processId,
                processBirthId: identity.processBirthId, profileKey: record.profileKey, journalBindingKey: recoveryKey, target },
              messageId: 123 };
          },
          recordOwnership() {},
        });
        return { ...recipient,
          prepare(readiness, ctx, admission) {
            const plan = commands.prepareHeldCommand(name, readiness, ctx, admission, {
              async showStatus(chatId, anchor, context, threadId, options) {
                options!.assertAuthority!();
                deliveries.push(["menu", { chatId, threadId }, anchor, context]);
              },
              async sendTextReply(_chatId, anchor, _text, options) {
                options.assertAuthority();
                deliveries.push(["reply", options.target, anchor]);
              },
            });
            if (plan && fault.startsWith("execute-busy")) {
              const execute = plan.execute;
              plan.execute = () => {
                blockEntry = true;
                return execute.call(plan);
              };
            }
            if (plan && fault === "coordinator-after-ack-busy") {
              const inspect = plan.inspectCompletion;
              plan.inspectCompletion = () => {
                const ack = inspect.call(plan);
                ackReads++;
                blockEntry = true;
                return ack;
              };
            }
            return plan;
          },
        };
      },
      async applyTarget(input, context) {
        const release = input.liveRebind.release;
        if (release) releases++;
        if (release && fault === "wrong-target")
          input.liveRebind.release = (grant, actual) => release(grant, { ...actual, threadId: 43 });
        const result = await targetOwner(input, context);
        if (fault === "coordinator-ack-busy" && input.mode === "inspect" && !release && !input.liveRebind.observeWork)
          blockEntry = true;
        if (release && (fault === "release-ack" || fault === "coordinator-release-ack")) throw new Error("Release ACK lost");
        return result;
      },
    });
    const failures: string[] = [];
    const silent = Promise.withResolvers<void>();
    let observationsReceived = 0;
    const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId,
      getAuthSecret: () => activeSecret, getRegistrationGeneration: registration.getGeneration,
      getRecipientBindingKey: () => record.profileKey, getLiveRebindJournalBindingKey: lifecycle.getJournalBindingKey,
      getSessionId: () => sessionId, getContext: () => f.ctx, getLeaderProtocol: registration.getLeaderProtocol,
      getLocalProtocol: () => protocol, isLiveRebindSaveEnabled: () => true, isLiveRebindApplyEnabled: () => true,
      isLiveRebindSettleEnabled: () => true, isLiveRebindCommandSetEnabled: () => true,
      handleLiveRebindSave: peer.save, handleLiveRebindApply: peer.apply,
      async handleLiveRebindSettle(envelope, ctx, current) {
        if (fault === "coordinator-late-timeout" && envelope.mode === "observe-command" && ++observationsReceived === 3)
          await silent.promise;
        return peer.settle(envelope, ctx, current);
      },
      recordRuntimeEvent(_domain, error) { failures.push(String(error)); },
      durableAdmission: { async admit() { assert.fail("Ordinary forwarding"); } } });
    const server = createTelegramBusLocalServer({ socketPath: owner.busSocketPath!,
      handleEnvelope: createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, protocolIdentity: protocol,
        authSecret: owner.busSecret, async provisionFollowerTarget(candidate) {
          assert.equal(candidate.profileKey, record.profileKey);
          assert.equal(candidate.sessionId, binding.sessionId);
          assert.equal(source.input.resolveBinding(), undefined);
          return { ...oldTarget, slot: binding.slot };
        } }) });
    let request = 0, secret = owner.busSecret;
    const client = createTelegramBusFollowerRegistrationRuntime({
      instanceId, registrationState: registration, protocolIdentity: protocol, followerBusSocketPath: socketPath,
      getSessionId: () => binding.sessionId, getSessionGeneration: () => identity.sessionGeneration,
      getProcessBirthId: () => identity.processBirthId, getProfileKey: () => record.profileKey,
      createRequestId: () => `client-${++request}`,
      setActiveAuthSecret(value) { activeSecret = value; }, startReceiving: () => receiver.start(),
      captureInputPreparation: (endpoint, auth, key) =>
        captureTelegramInputPreparation(leader.getState, endpoint, auth, key, source.input.prepare),
      onRegistered: () => lifecycle.onTransportChanged(f.ctx),
    });
    t.after(async () => { silent.resolve(); client.stop(); await receiver.stop(); await server.stop(); });
    await server.start();
    assert.ok(await client.registerWithLeader({ cwd: identity.cwd }, owner));
    await worker.waitForDrain();
    const prior = registry.get(instanceId)!;
    const generation = registration.getGeneration();
    assert.ok(generation);
    assert.equal(prior.registrationGeneration, generation);
    assert.deepEqual(registration.getTarget(), oldTarget);
    assert.equal(lifecycle.getJournalBindingKey(), recoveryKey);
    const capture = registration.capturePublicationRegistration;
    assert.ok(capture);
    const oldPublication = capture()!;
    assert.ok(oldPublication.isCurrent());
    assert.equal(oldPublication.apiIncarnation, prior.registrationIncarnation);
    const control = createTelegramBusLiveRebindController({ getFollower: registry.get, localProtocolIdentity: protocol,
      getAuthSecret: () => secret, createRequestId: () => String(++request) });
    if (fault.startsWith("coordinator")) {
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      let buttons: string[] = [];
      const api = async <T>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) => {
        options?.assertAuthority?.();
        if (method === "createForumTopic") return { message_thread_id: target.threadId } as T;
        if (method === "forwardMessage") {
          assert.equal(body.message_id, update.message.message_id);
          return { message_id: 7 } as T;
        }
        assert.ok(method === "sendMessage" || method === "editMessageText");
        const markup = body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
        buttons = markup.inline_keyboard.flat().map(button => button.callback_data);
        return { chat: { id: 7, type: "private" }, message_id: 8, message_thread_id: target.threadId, reply_markup: markup } as T;
      };
      const policy = createTelegramWorkerRestorePolicy(true, protocol, registry);
      const production = createTelegramWorkerRestorePolicy(true, getTelegramTransportWorkerProtocol(), registry);
      assert.equal(production.offer(name), undefined);
      assert.equal(policy.offer("help"), undefined);
      assert.equal(policy.offer(name), name);
      const publication = await operations.run({ operationId: "publish", operationKind: "workspace.temporary-thread",
        scopes: [{ kind: "profile" }] }, () => publishTelegramAllInputChooser({
        kind: name, restoreCommand: policy.offer(name), store: workspace, authority: auth, phase: async run => run(auth),
        group: { journalBindingKey: recoveryKey, updateIds: [100] }, records: [record], messageId: update.message.message_id,
        sourceSha256: proof.sourceSha256, callApi: api, record: (_domain, error) => assert.fail(String(error)),
      }));
      assert.ok(publication && publication.copyId === 7);
      const { chooser, choices } = publication;
      const publishedSource = proof;
      const select = source.armChoice(100, chooser, publication.publishedAtMs);
      const root = buttons;
      const navigate = async (restore: boolean) => {
        const menu = choices.parse(root.find(data => data.startsWith(restore ? "rerouterestore:" : "reroutemenu:"))!)?.menu;
        assert.ok(menu && menu.restore === restore);
        const view = choices.prepare(menu, [record], registry, () => undefined);
        await editTelegramAllInputChooser(api, chooser, view, { assertAuthority() { assert.ok(auth.isCurrent()); } });
        const data = buttons.find(value => value.startsWith(restore ? "reroutenew:" : "reroute:"));
        assert.ok(data);
        assert.equal(choices.parse(data)?.incarnation, undefined);
        view.acknowledge();
        assert.equal(choices.parse(data)?.incarnation, prior.registrationIncarnation);
        return data;
      };
      const superseded = await navigate(true);
      const waiting = source.read().entries[0]!;
      const pending = policy.prepare(waiting, 7, publication, superseded, prior);
      assert.ok(pending);
      assert.ok(pending.current());
      const reroute = await navigate(false);
      const forged = reroute.replace("reroute:", "reroutenew:");
      assert.equal(choices.parse(forged)?.incarnation, undefined);
      const pollingCallback = await navigate(true);
      const tap = choices.parse(pollingCallback);
      assert.ok(tap?.choice?.useNewSlot && tap.choice.threadId === oldTarget.threadId && tap.incarnation);
      assert.ok(choices.matchesCommandRestore(pollingCallback, name, tap.choice.threadId, tap.incarnation));
      assert.equal(choices.matchesCommandRestore(pollingCallback, name, tap.choice.threadId, "stale"), false);
      assert.equal(choices.matchesCommandRestore(pollingCallback, name === "stop" ? "abort" : "stop", tap.choice.threadId, tap.incarnation), false);
      assert.throws(() => select(pending.current), /routing input lifetime authority ended/);
      assert.equal(waiting.routingInput?.phase, "waiting");
      assert.deepEqual(waiting.routingInput.chooser, chooser);
      assert.equal(createTelegramUpdateJournalEntryDigest({ ...waiting, routingInput: undefined }).sourceSha256, publishedSource.sourceSha256);
      const invalid = [undefined, superseded, reroute, forged, pollingCallback.replace("reroutenew:", "reroute:")];
      for (const data of invalid) assert.equal(policy.prepare(waiting, 7, publication, data, prior), undefined);
      assert.equal(production.prepare(waiting, 7, publication, pollingCallback, prior), undefined);
      assert.equal(policy.prepare(waiting, 7, { ...publication, copyId: 99 }, pollingCallback, prior), undefined);
      assert.equal(policy.prepare(waiting, 7, publication, pollingCallback, { ...prior, registrationIncarnation: "stale" }), undefined);
      assert.deepEqual(source.read().entries, [waiting]);
      const restorePlan = policy.prepare(waiting, 7, publication, pollingCallback, prior);
      assert.ok(restorePlan?.choice.kind === "follower" && restorePlan.current());
      assert.equal(restorePlan.choice.command.name, name);
      assert.ok(select(restorePlan.current)?.issued);
      before = source.read();
      proof = source.proof(100);
      const entry = before.entries[0]!;
      const held: TelegramPollingRebindChooser = { ...publication, selected: tap.choice.threadId, sources: [publishedSource] };
      const slot = { expiresAtMs: entry.routingInput!.expiresAtMs, view: held };
      const pollingChoosers = new Map([[chooser.messageId, slot]]);
      if (fault === "coordinator-proof-stale") invalidateProof = () => { slot.expiresAtMs = 0; };
      let settlements = 0, available = false, donorCurrent = true, donorEntries = 0;
      const deferredDonor = fault.startsWith("coordinator-donor-");
      const message = bindTelegramPollingRebindPrompt({
        entry, sourceUpdateIds: [entry.updateId], message: entry.update.message as TelegramRoutedMessage, journalBindingKey: recoveryKey,
        execution: { generation: 1, signal: t.signal, updateId: entry.updateId, isCurrent: () => donorCurrent && auth.isCurrent(),
          assertCurrent() { assert.ok(donorCurrent && auth.isCurrent()); } },
        read: () => source.read().entries[0],
        settle(current, authorize) {
          settlements++;
          if (!deferredDonor) return leader.withOwnedTransport(() => authorize() && current()) === true;
          proofBusy = true;
          if (fault === "coordinator-donor-lost") invalidateProof = () => { donorCurrent = false; };
          let confirmed = false;
          const wait = runTelegramRuntimeStatePhase(leaderTransaction, statePath, () => {
            donorEntries++;
            confirmed = authorize() && current();
          }, current);
          assert.ok(wait);
          return wait.then(() => confirmed);
        },
      });
      const calls: string[] = [];
      let late = false;
      const runtime = createTelegramLiveRebindRuntime<undefined, TelegramRoutedMessage>({
        configStore: { getAllowedUserId: () => 7 }, threadStore: writer, getWorkspaceRestoreStore: () => workspace,
        getAdmissionScope: ledger.getProfileKey, getAdmissionJournalBinding: () => recoveryKey,
        getCurrentInstanceId: () => owner.instanceId, getSessionGeneration: () => 1,
        getCurrentLeaderEpoch: leader.getOwnedLeaderEpoch, hasWorkspaceLiveRebindAuthority: auth.isCurrent,
        isContextActive: auth.isCurrent, canUsePreDispatchRebind: policy.canRestore,
        enterState: (commit, current) => runTelegramRuntimeStatePhase(leaderTransaction, statePath, commit, current),
        runWorkspaceOperation: (input, run) => operations.run(input, async () => {
          if (input.operationKind === "workspace.live-rebind-command-ack" &&
              (fault === "coordinator-busy-admission" || fault === "coordinator-late-superseded")) {
            proofBusy = true;
            if (fault === "coordinator-late-superseded") invalidateProof = () => pollingChoosers.clear();
          }
          return run();
        }),
        liveRebindCleanupSchedule: { delaysMs: [1], intervalMs: 1000, windowMs: 5000 },
        async callApi<T>(method: string) { calls.push(method); return true as T; },
        recordRuntimeEvent(_domain, error) { failures.push(String(error)); },
        workspaceRestoreRecipient: {
          getSessionId: () => "host", getCwd: () => owner.cwd, getLeaderIdentity: () => undefined,
          followerRegistry: registry, liveFollower: {
            getJournalBindingKey: () => recoveryKey,
            isSelectedCommandAvailable: (client, command) => available && policy.isSelectedCommandAvailable(client, command),
            async run(action) {
              calls.push("mode" in action ? action.mode : "save");
              if (late) {
                assert.ok("mode" in action && action.mode === "observe-command");
                assert.equal(ledger.read().leases.length, 0);
              }
              if ("mode" in action && action.mode === "observe-held") {
                assert.deepEqual(held.commandReference, { operationId: action.operationId, preparedSource: proof,
                  selectedCommand: { name, target } });
                assert.deepEqual(action.preparedSource, proof);
                assert.deepEqual(action.selectedCommand, held.commandReference.selectedCommand);
              }
              const result = await control(action);
              if (fault === "coordinator-apply-read" && result?.status === "applied") appliedRead = true;
              if (late && fault === "coordinator-late-drift" && result?.status === "command-observed" && result.command === "completed")
                held.commandReference!.preparedSource.updateId++;
              if ("mode" in action && action.mode === "observe-held") {
                if (fault === "coordinator-redraw") await navigate(true);
                if (fault === "coordinator-replaced") pollingChoosers.set(chooser.messageId, { ...slot, view: { ...held } });
                if (fault === "coordinator-expired") slot.expiresAtMs = 0;
                if (fault === "coordinator-drift") held.commandReference!.preparedSource.updateId++;
              }
              if (fault === "coordinator-source" && result?.status === "saved" && result.preparedSource)
                return { ...result, preparedSource: { ...result.preparedSource, sourceSha256: "f".repeat(64) } };
              return result;
            },
          },
        },
      }, { pollingChoosers, restoreSettlementTasks: new Set() });
      const messages = [message];
      const choice = restorePlan.choice;
      assert.deepEqual(choice, runtime.chooseLiveRebind({ messages, dispatchKind: "command" }, record));
      const selection = { record, messages, choice, pollingChooser: held, pollingCallback, isCurrent: auth.isCurrent };
      assert.equal(await runtime.prepareLiveSelection(selection, target, undefined), undefined);
      available = true;
      for (const data of invalid)
        assert.equal(await runtime.prepareLiveSelection({ ...selection, pollingCallback: data }, target, undefined), undefined);
      pollingChoosers.set(chooser.messageId, { ...slot, expiresAtMs: 0 });
      assert.equal(await runtime.prepareLiveSelection(selection, target, undefined), undefined);
      pollingChoosers.set(chooser.messageId, slot);
      const coordinator = await runtime.prepareLiveSelection(selection, target, undefined);
      assert.ok(coordinator);
      assert.equal(held.commandReference, undefined);
      assert.deepEqual([source.read(), calls, f.effects, deliveries], [before, [], [], []]);
      const first = await operations.run({ operationId: "choice", operationKind: "workspace.temporary-thread",
        scopes: [{ kind: "profile" }] }, () => coordinator.advance());
      if (fault === "coordinator-source") {
        assert.equal(await coordinator.observeLateCommand(), false);
        assert.equal(first, "unknown");
        assert.deepEqual(calls, ["save"]);
        assert.deepEqual([workspace.listLiveRebindings(), source.read(), f.effects], [[], before, []]);
        return;
      }
      await worker.waitForDrain();
      const intent = () => workspace.listLiveRebindings().find(value => value.request.operationId === coordinator.operationId);
      if (fault === "coordinator-proof-stale") {
        assert.equal(first, "unknown");
        assert.equal(await coordinator.observeLateCommand(), false);
        assert.deepEqual(calls, ["save", "apply", "editForumTopic", "observe-held"]);
        assert.deepEqual([refusedEntries, intent()?.inputRelease, ordinary, releases, settlements, source.read(), f.effects],
          [1, "issued", 0, 0, 0, before, []]);
        return;
      }
      if (["coordinator-replaced", "coordinator-expired", "coordinator-drift", "coordinator-redraw"].includes(fault)) {
        assert.equal(first, "unknown");
        assert.equal(await coordinator.advance(), "protected");
        assert.deepEqual(calls, ["save", "apply", "editForumTopic", "observe-held"]);
        assert.deepEqual(samples, [oldTarget]);
        assert.deepEqual([intent()?.inputRelease, ordinary, releases, settlements, source.read(), f.effects],
          ["held", 0, 0, 0, before, []]);
        return;
      }
      const donorLost = fault === "coordinator-donor-lost";
      if (deferredDonor) assert.deepEqual([refusedEntries, donorEntries], [1, donorLost ? 0 : 1]);
      if (donorLost) {
        assert.equal(first, "unknown");
        // Make the port available again so a stale guard cannot mask a replay.
        donorCurrent = true;
      } else if (name === "continue") {
        assert.equal(first, "unknown", failures.join("; "));
        assert.equal(intent()?.inputRelease, "issued");
        assert.equal(settlements, 0);
        assert.ok(item && item.queueLane === "control");
      } else if (fault === "coordinator-release-ack") {
        assert.equal(first, "unknown");
        assert.equal(settlements, 0);
        assert.match(failures.join("; "), /Release ACK lost/);
      } else assert.equal(first, "released", failures.join("; "));
      if (!donorLost && first === "unknown") {
        late = true;
        const started = performance.now();
        const observation = coordinator.observeLateCommand();
        assert.equal(await coordinator.observeLateCommand(), false);
        await operations.run({ operationId: "unrelated", operationKind: "workspace.temporary-thread",
          scopes: [{ kind: "profile" }] }, async () => { assert.equal(intent()?.inputRelease, "issued"); });
        if (fault === "coordinator-late-stale") pollingChoosers.clear();
        if (item && fault !== "coordinator-late-timeout" && fault !== "coordinator-late-stale")
          assert.ok(createTelegramQueueAdmissionSettlementRuntime(worker).onPromptHandedOff(item, f.ctx));
        if (fault === "coordinator-busy-observation" || fault === "coordinator-late-withdrawn") {
          proofBusy = true;
          if (fault === "coordinator-late-withdrawn") invalidateProof = () => pollingChoosers.clear();
        }
        if (fault.startsWith("coordinator-late-")) {
          assert.equal(await observation, false);
          const withdrawn = fault === "coordinator-late-withdrawn";
          if (withdrawn || fault === "coordinator-late-superseded") assert.equal(refusedEntries, 1);
          assert.equal(await coordinator.observeLateCommand(), false);
          const observations = calls.filter(call => call === "observe-command").length;
          if (fault === "coordinator-late-timeout") {
            assert.equal(observationsReceived, 3);
            assert.ok(performance.now() - started < 10_000, "Silent observation must not start a fresh eight-second RPC window");
            assert.match(failures.join("; "), /Timed out waiting for Telegram bus response/);
          }
          else assert.equal(observations, withdrawn || fault === "coordinator-late-stale" ? 1 : 2);
          assert.deepEqual([releases, settlements, intent()?.inputRelease, f.effects], [1, 0, "issued", semantics]);
          if (withdrawn || fault === "coordinator-late-drift" || fault === "coordinator-late-superseded") assert.deepEqual(source.read().entries, []);
          else assert.equal(source.read().entries[0]?.state, "queued");
          return;
        }
        assert.ok(await observation, failures.join("; "));
        if (fault === "coordinator-busy-admission" || fault === "coordinator-busy-observation") assert.equal(refusedEntries, 1);
      }
      assert.equal(await coordinator.observeLateCommand(), false);
      assert.equal(await coordinator.advance(), donorLost ? "unknown" : "released", failures.join("; "));
      if (fault === "coordinator-apply-read") assert.equal(verifiedRead, true);
      if (fault === "coordinator-ack-busy" || fault.startsWith("coordinator-proof-")) assert.equal(refusedEntries, 1);
      if (fault === "coordinator-after-ack-busy") assert.deepEqual([ackReads, refusedEntries], [1, 1]);
      assert.equal(intent()?.inputRelease, "accepted");
      assert.deepEqual(coordinator.selectedCommandReference()?.preparedSource, proof);
      assert.deepEqual(calls, ["save", "apply", "editForumTopic", "observe-held", "release", "observe-command",
        ...(name === "continue" ? ["observe-command"] : [])]);
      assert.deepEqual(samples, [oldTarget]);
      assert.deepEqual([ordinary, releases, settlements, removalAttempts, f.effects], [0, 1, 1, [semantics], semantics]);
      assert.deepEqual(source.read().entries, []);
      assert.deepEqual(registry.get(instanceId)?.target, target);
      assert.deepEqual(registration.getTarget(), target);
      return;
    }
    const fields = { operationId, instanceId, sessionId, recipientBindingKey: recoveryKey,
      selectedCommand: { name, target }, isCurrent: auth.isCurrent };
    const saved = await control({ ...fields, updates: [update] });
    assert.ok(saved?.status === "saved", failures.join("; "));
    assert.deepEqual(saved.preparedSource, proof);
    const intent = await workspace.commitLiveRebind({ operationId, owner: record, binding, target,
      source: { journalBindingKey: fault === "wrong-key" ? "other" : recoveryKey, updateIds: [100] } },
      { kind: "follower", instanceId, sessionId, generation }, auth, { holdInput: true });
    assert.ok(intent);
    const carrier = { ...fields, sourceUpdateIds: [100], preparedSource: saved.preparedSource, target, oldTarget, slot: "A" };
    assert.equal((await control({ ...carrier, mode: "apply" }))?.status, "applied", failures.join("; "));
    assert.deepEqual(registration.getTarget(), target);
    assert.equal(oldPublication.isCurrent(), false);
    assert.equal(capture()?.apiIncarnation, undefined);
    const settle = () => control({ ...carrier, mode: "release" });
    assert.equal(await settle(), undefined, "Old registry target cannot release the polling original");
    assert.equal(releases, 0);
    worker.signal(); await worker.waitForDrain();
    assert.deepEqual(source.read(), before);
    assert.deepEqual([f.effects, deliveries], [[], []]);
    const rebound = registry.register({ ...prior, target }, prior.lastHeartbeatMs);
    const released = workspace.advanceLiveRebind(intent, "release", auth);
    assert.ok(released);
    if (fault !== "still-held") assert.ok(workspace.advanceLiveRebind(released, "issue-input", auth));
    if (fault === "wrong-secret") secret = "unrelated";
    if (fault === "stale-registration") registration.setRegistered(true, target, { slot: "A", generation: "new", leaderProtocol: protocol });
    const result = await settle();
    if (["wrong-key", "wrong-target", "wrong-secret", "stale-registration", "still-held"].includes(fault)) {
      assert.equal(result?.status, fault === "wrong-target" ? "protected" : undefined);
      if (fault === "wrong-key") assert.match(failures.join("; "), /source changed/);
      if (fault === "still-held") assert.match(failures.join("; "), /no canonical released/);
      assert.equal(releases, fault === "wrong-secret" || fault === "stale-registration" ? 0 : 1);
      await worker.waitForDrain();
      assert.deepEqual(source.read(), before);
      assert.deepEqual([ordinary, removalAttempts, f.effects, deliveries], [0, [], [], []]);
      return;
    }
    if (fault === "release-ack") {
      assert.equal(result, undefined);
      assert.match(failures.join("; "), /Release ACK lost/);
    } else assert.equal(result?.status, "released", failures.join("; "));
    assert.ok(rebound.registrationIncarnation);
    await worker.waitForDrain();
    if (fault === "execute-busy-replaced" || fault.startsWith("semantic-busy-")) {
      if (fault.endsWith("-replaced")) assert.equal(capture()?.apiIncarnation, undefined);
      assert.equal(refusedEntries, 1);
      const retained = source.read();
      assert.equal(retained.entries[0]?.inputClaim?.phase, "running");
      assert.deepEqual(retained.entries[0]?.update, update);
      worker.signal(); await worker.waitForDrain();
      const prefix = fault === "execute-busy-replaced" ? [] : ["clear-model", "cancel-next", "fold:true"];
      assert.deepEqual([ordinary, releases, removalAttempts, f.effects, deliveries], [0, 1, [], prefix, []]);
      assert.deepEqual(source.read(), retained);
      return;
    }
    assert.equal(capture()?.apiIncarnation, rebound.registrationIncarnation);
    assert.equal((await settle())?.status, "released");
    worker.signal(); await worker.waitForDrain();
    const observe = async () => {
      const observed = await control({ ...carrier, mode: "observe-command" });
      assert.ok(observed?.status === "command-observed", failures.join("; "));
      return observed;
    };
    if (name === "continue") {
      assert.ok(item);
      assert.deepEqual([item.target, item.queueLane, item.replyToMessageId], [target, "control", 0]);
      const receipt = item.admissionReceipts![0]!;
      const queued = source.read(), row = queued.entries[0]!;
      assert.deepEqual([row.state, row.update, row.queueReceiptId, row.queueKind, row.queueOwner],
        ["queued", update, receipt.receiptId, "prompt", lifecycle.getQueueReceiptOwner(receipt)]);
      assert.deepEqual(receipt.sourceUpdateIds, [100]);
      assert.equal(receipt.journalBindingKey, recoveryKey);
      const pending = await observe();
      assert.equal(pending.sourceAck, undefined);
      assert.deepEqual(removalAttempts, []);
      const settlement = createTelegramQueueAdmissionSettlementRuntime(worker);
      assert.ok(settlement.isItemReady(item));
      const confirmed = fault !== "completion-ack" && fault !== "completion-refused";
      assert.equal(settlement.onPromptHandedOff(item, f.ctx), confirmed);
      if (!confirmed) {
        const uncertain = await observe();
        assert.equal(uncertain.sourceAck, undefined);
      }
      if (fault === "completion-refused") {
        assert.equal(settlement.onPromptHandedOff(item, f.ctx), false);
        assert.deepEqual(source.read(), queued);
        assert.deepEqual([ordinary, releases, removalAttempts, f.effects], [0, 1, [semantics], semantics]);
        return;
      }
      const markers = source.read().sourceCompletions!;
      assert.equal(markers.length, 1);
      assert.equal(settlement.isItemReady(item), false, "Lost ACK cannot restore execution readiness");
      assert.equal(markers[0]!.sourceSha256, createTelegramUpdateJournalEntryDigest(row).sourceSha256);
      if (!confirmed) assert.equal(settlement.onPromptHandedOff(item, f.ctx), true);
    }
    if (fault === "bind-busy" || fault === "execute-busy" || fault === "semantic-busy") assert.equal(refusedEntries, 1);
    const observed = await observe();
    assert.equal(observed.command, "completed");
    assert.deepEqual(observed.sourceAck, (name !== "continue" && fault === "completion-ack") || fault === "completion-refused" ? undefined : proof);
    assert.deepEqual([ordinary, releases], [0, 1]);
    assert.deepEqual(removalAttempts, [semantics], "Only completed command semantics may spend the original");
    assert.deepEqual(f.effects, semantics);
    const anchor = update.message.message_id;
    if (fault.startsWith("reply-busy")) {
      assert.deepEqual(source.read().entries, []);
      assert.equal(deliveries.length, 0);
      assert.ok(workspace.advanceLiveRebind(workspace.listLiveRebindings()[0]!, "accept-input", auth));
      replyGate.resolve();
      assert.equal(await replyDone.promise, fault === "reply-busy-lost" ? "unconfirmed" : "settled");
      assert.equal(refusedEntries, 1);
      assert.deepEqual(f.effects, semantics);
      assert.deepEqual(source.read().entries, []);
      assert.equal(f.diagnostics.length, fault === "reply-busy" ? 0 : 1);
      if (fault === "reply-busy-replaced") {
        assert.deepEqual(deliveries, []);
        return;
      }
    }
    assert.deepEqual(deliveries, delivery === "menu" ? [["menu", target, anchor, f.ctx]] : delivery ? [["reply", target, anchor]] : []);
    assert.equal(source.read().acceptedThroughUpdateId, 100);
    if (fault === "completion-refused") {
      const retained = source.read();
      assert.equal(retained.entries[0]?.inputClaim?.phase, "running");
      assert.deepEqual(retained.entries[0]?.update, update);
      await lifecycle.onSessionShutdown();
      await lifecycle.onSessionStart(f.ctx);
      await worker.waitForDrain();
      assert.deepEqual(source.read(), retained);
      assert.deepEqual([ordinary, removalAttempts.length], [0, 1]);
    } else assert.deepEqual(source.read().entries, []);
  });
}

for (const name of ["start", "help", "abort"] as const) for (const fault of ["current", "completion-refused", "effect-lost"] as const) {
  test(`Held command registry preserves native completion ordering and detached effects (${name}, ${fault})`, async () => {
    const f = createFencedCommandTargetFixture(), dir = mkdtempSync(join(tmpdir(), "pi-held-command-registry-"));
    const options = { path: join(dir, "journal.json"), botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }) };
    const journal = createTelegramUpdateJournalStore(options), binding = createTelegramUpdateJournalBindingKey(options), target = { chatId: 7, threadId: 42 };
    let ordinary = 0, recipientCurrent = false;
    const worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({ journal,
      getJournalBindingKey: () => binding, hasAuthority: () => true, isContextCurrent: () => true,
      getQueueOwnerIdentity: () => ({ instanceId: "recipient", processId: process.pid, processBirthId: `${process.pid}:registry`, sessionGeneration: 1 }),
      async defaultHandle() { ordinary++; assert.fail("A held command cannot replay through the ordinary handler"); } });
    worker.start(f.ctx);
    try {
      await worker.waitForDrain();
      const held = worker.prepareLiveInput!(f.ctx, [100])!;
      journal.appendBatch([{ update_id: 100, message: { ...f.message, text: `/${name}`, message_thread_id: 10 } }]);
      worker.signal(); await worker.waitForDrain(); assert.equal(held.confirmSaved(), true);
      const readiness = held.prepareSourceCompletion!()!, bind = readiness.bindCarrier;
      readiness.bindCarrier = value => {
        const completion = bind(value);
        return completion && { ...completion, reportCompleted() {
          f.effects.push("complete");
          return fault === "completion-refused" ? false : completion.reportCompleted();
        } };
      };
      const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient is not released"); };
      f.deps.assertExecutionCurrent = assertTelegramUpdateExecutionCurrent;
      f.deps.showStatus = async () => assert.fail("A supplied menu cannot fall back to ordinary delivery");
      f.deps.sendTextReply = async () => assert.fail("A supplied reply cannot fall back to ordinary delivery");
      const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
      const effects = { async showStatus() { assertRecipientCurrent(); f.effects.push("status"); if (fault === "effect-lost") throw new Error("Effect reply lost"); },
        async sendTextReply() { assertRecipientCurrent(); f.effects.push("reply"); if (fault === "effect-lost") throw new Error("Effect reply lost"); } };
      const plan = commands.prepareHeldCommand(name, readiness, f.ctx, { target, assertSourceCurrent() {}, assertRecipientCurrent }, effects);
      assert.ok(plan); assert.deepEqual(f.effects, []); assert.equal(plan.inspectCompletion(), undefined);
      assert.equal(held.prepareStatusConsumption!({ source: plan.source, assertCurrent: assertRecipientCurrent, bindCarrier: plan.bindCarrier, execute: plan.execute }), true);
      recipientCurrent = true; assert.equal(held.release(() => true), true);
      await worker.waitForDrain(); await new Promise(resolve => setImmediate(resolve)); await worker.waitForDrain();
      const semantics = name === "abort" ? ["clear-model", "fold", "abort", "update"] : [];
      assert.deepEqual(f.effects, [...semantics, "complete", ...(fault === "completion-refused" ? [] : [name === "abort" ? "reply" : "status"])]);
      assert.equal(ordinary, 0);
      assert.deepEqual(plan.inspectCompletion(), fault === "completion-refused" ? undefined : readiness.snapshot.source);
      assert.equal(journal.read().entries.length, fault === "completion-refused" ? 1 : 0);
      assert.equal(await plan.execute(), false); assert.equal(ordinary, 0);
    } finally { await worker.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const mode of ["current", "snapshot-copy", "target-copy", "callback-copy", "before-bind", "source-loss", "recipient-loss", "operator-loss", "changed", "cold", "report-lost", "ack-lost", "other-command", "caption", "album", "control", "bot", "foreign", "group", "no-guard", "report-owner", "inspect-owner", "readiness-owner", "mixed", "bad-target", "native-consumption", "scoped-menu", "scoped-menu-wait", "scoped-menu-replaced", "scoped-menu-unobserved", "scoped-menu-owner", "scoped-menu-missing", "scoped-menu-null"] as const) {
  test(`Held status command captures a pre-binding plan without dispatch/replay (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), dir = mkdtempSync(join(tmpdir(), "pi-held-status-plan-"));
    const options = { path: join(dir, "journal.json"), botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }) }, journal = createTelegramUpdateJournalStore(options);
    const binding = createTelegramUpdateJournalBindingKey(options), target = { chatId: 7, threadId: 42 };
    let carrier: unknown, boundCompletion: TelegramDeferredSourceCompletionPreparation | undefined, defaultCalls = 0, removes = 0, semantic = 0, reports = 0, sourceCurrent = true, recipientCurrent = false, operator = 7;
    const worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({
      journal: { ...journal, removeCompletedExact(...args: Parameters<typeof journal.removeCompletedExact>) { removes++; const result = journal.removeCompletedExact(...args); if (mode === "ack-lost") throw new Error("ACK lost"); return result; } },
      getJournalBindingKey: () => binding, hasAuthority: () => true, isContextCurrent: () => true,
      getQueueOwnerIdentity: () => ({ instanceId: "recipient", processId: process.pid, processBirthId: `${process.pid}:held-status`, sessionGeneration: 1 }),
      async defaultHandle(update) { defaultCalls++; carrier = update.message; reportTelegramUpdateDeferred(carrier); } });
    worker.start(f.ctx); await worker.waitForDrain();
    const held = worker.prepareLiveInput!(f.ctx, mode === "group" ? [100, 101] : [100])!; assert.ok(held);
    const message: Record<string, unknown> = { message_id: 100, chat: { id: 7, type: "private" }, from: { id: mode === "foreign" ? 8 : 7, is_bot: mode === "bot" }, message_thread_id: 10,
      text: mode === "other-command" ? "/model" : mode === "control" ? "/continue" : "/start@fixture retained args" };
    if (mode === "caption") { delete message.text; message.caption = "/start"; }
    if (mode === "album") message.media_group_id = "album";
    const update = { update_id: 100, message, ...(mode === "mixed" ? { callback_query: { id: "mixed" } } : {}) };
    if (mode === "bad-target") target.threadId = 0;
    journal.appendBatch(mode === "group" ? [update, { ...update, update_id: 101 }] : [update]); worker.signal(); await worker.waitForDrain(); assert.equal(defaultCalls, 0);
    assert.equal(held.confirmSaved(), true);
    const readiness = held.prepareSourceCompletion?.();
    if (["report-owner", "inspect-owner"].includes(mode) && readiness) {
      const bind = readiness.bindCarrier;
      readiness.bindCarrier = value => { boundCompletion = bind(value); return boundCompletion; };
    }
    if (mode === "report-lost" && readiness) {
      const bind = readiness.bindCarrier;
      readiness.bindCarrier = value => { const completion = bind(value); return completion && { ...completion, reportCompleted() {
        reports++; completion.reportCompleted(); throw new Error("Report reply lost");
      } }; };
    }
    f.deps.getAllowedUserId = () => operator;
    f.deps.assertExecutionCurrent = value => { assert.equal(value, carrier); if (!sourceCurrent) throw new Error("Original authority lost"); };
    f.deps.showStatus = async (chat, _reply, ctx, thread, options) => { semantic++; assert.deepEqual([chat, ctx, thread], [7, f.ctx, 42]); assert.equal(options?.assertAuthority, assertRecipient); };
    const assertRecipient = () => { if (!recipientCurrent) throw new Error("Recipient is not applied"); };
    const guards = { target, assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source lost"); }, assertRecipientCurrent: assertRecipient };
    if (mode === "no-guard") Reflect.deleteProperty(guards, "assertRecipientCurrent");
    const before = readFileSync(options.path, "utf8");
    const owner = createTelegramCommandHandlerTargetRuntime(f.deps);
    const bounded = ["scoped-menu-wait", "scoped-menu-replaced", "scoped-menu-unobserved"].includes(mode);
    let observations = 0;
    const menu = { showStatus: f.deps.showStatus, ...(bounded && {
      async observeStatusRecipient(current: () => boolean, observe?: () => void) {
        observations++;
        if (!observe) return;
        assert.equal(semantic, 0);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(current());
        if (mode === "scoped-menu-replaced") recipientCurrent = false;
        if (mode !== "scoped-menu-unobserved") observe();
      },
    }) };
    if (mode.startsWith("scoped-menu")) f.deps.showStatus = async () => { assert.fail("Scoped menu must not use ordinary Root dispatch"); };
    const scopedMenu = mode === "scoped-menu-null" ? null as unknown as typeof menu : mode === "scoped-menu-missing" ? {} as typeof menu : mode.startsWith("scoped-menu") ? menu : undefined;
    const plan = readiness && owner.prepareHeldCommand("start", readiness, f.ctx, guards, scopedMenu);
    try {
      assert.equal(defaultCalls, 0); assert.equal(semantic, 0); assert.equal(removes, 0); assert.equal(readFileSync(options.path, "utf8"), before);
      if (mode === "scoped-menu-missing" || mode === "scoped-menu-null") { assert.equal(plan, undefined); return; }
      const refuses = ["other-command", "caption", "album", "control", "bot", "foreign", "group", "no-guard", "mixed", "bad-target"].includes(mode);
      if (refuses) { assert.equal(plan, undefined); return; }
      assert.ok(plan); assert.deepEqual(plan.command, { name: "start", args: "retained args" });
      assert.equal(plan.inspectCompletion(), undefined); assert.equal(plan.bindCarrier({}), false);
      if (mode === "snapshot-copy") { const copy = readiness!.snapshot; (copy.update.message as Record<string, unknown>).text = "/abort"; copy.source.sourceSha256 = "f".repeat(64); }
      if (mode === "target-copy") target.threadId = 99;
      if (mode === "callback-copy") guards.assertRecipientCurrent = () => { throw new Error("Replacement cannot enter plan"); };
      if (mode === "before-bind") { await assert.rejects(plan.execute()); assert.equal(semantic, 0); return; }
      if (mode === "native-consumption") {
        const consume = { source: plan.source, assertCurrent: assertRecipient, bindCarrier(value: unknown) { carrier = value; return plan.bindCarrier(value); }, execute: plan.execute };
        assert.equal(held.prepareStatusConsumption?.(consume), true); assert.equal(defaultCalls, 0); assert.equal(semantic, 0);
        recipientCurrent = true; assert.equal(held.release(() => true), true);
        await worker.waitForDrain(); await new Promise(resolve => setImmediate(resolve)); await worker.waitForDrain();
        assert.equal(defaultCalls, 0); assert.equal(semantic, 1); assert.equal(removes, 1);
        assert.deepEqual(plan.inspectCompletion(), readiness!.snapshot.source); assert.equal(await plan.execute(), false);
        return;
      }
      assert.equal(held.release(() => true), true); await worker.waitForDrain(); assert.equal(defaultCalls, 1);
      if (mode === "cold") { await worker.stop(); worker.start(f.ctx); await worker.waitForDrain(); assert.equal(plan.bindCarrier(carrier), false); return; }
      assert.equal(plan.bindCarrier(carrier), true); assert.equal(plan.bindCarrier(carrier), true); assert.equal(plan.bindCarrier({}), false);
      recipientCurrent = true;
      if (mode === "scoped-menu-owner") menu.showStatus = async () => { assert.fail("Never adopt a new menu owner"); };
      if (mode === "report-owner") boundCompletion!.reportCompleted = () => true;
      if (mode === "inspect-owner") boundCompletion!.inspectCompletion = () => ({ ...readiness!.snapshot.source });
      if (mode === "readiness-owner") readiness!.bindCarrier = () => undefined;
      if (mode === "source-loss") sourceCurrent = false;
      if (mode === "recipient-loss") recipientCurrent = false;
      if (mode === "operator-loss") operator = 8;
      if (mode === "changed") journal.markExecutionFailure({ updateId: 100, expectedAttemptCount: 0, failedAtMs: 1, failureClass: "fixture", summary: "changed", disposition: "retry-wait", nextRetryAtMs: Date.now() + 60000 });
      const rejected = ["source-loss", "recipient-loss", "operator-loss", "changed", "report-lost", "report-owner", "inspect-owner", "readiness-owner", "scoped-menu-owner"].includes(mode);
      if (rejected) await assert.rejects(plan.execute()); else { assert.equal(await plan.execute(), true); reports++; }
      await new Promise(resolve => setImmediate(resolve)); await worker.waitForDrain(); await new Promise(resolve => setImmediate(resolve));
      const blocked = bounded && mode !== "scoped-menu-wait";
      if (bounded) assert.equal(observations, blocked ? 1 : 2);
      assert.equal(semantic, rejected || blocked ? 0 : 1); assert.equal(removes, rejected && mode !== "report-lost" ? 0 : 1);
      assert.deepEqual(plan.inspectCompletion(), rejected && mode !== "report-lost" || mode === "ack-lost" ? undefined : readiness!.snapshot.source);
      if (!rejected || mode === "report-lost") assert.equal(await plan.execute(), false);
      assert.equal(reports, rejected && mode !== "report-lost" ? 0 : 1);
    } finally { await worker.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const scenario of ["current", "render-loss", "response-local", "response-leader", "lost-response", "local-ownership", "publication-loss", "wrong-state", "chunks", "chunk-loss", "edit", "edit-loss", "held-current", "held-render-loss", "held-response-local", "held-chunks", "held-lost-response", "held-edit", "held-edit-loss", "held-busy", "root-current", "root-wire-scope", "root-render-loss", "root-session-loss"] as const) {
  const rootMode = scenario.startsWith("root-"), heldMode = rootMode || scenario.startsWith("held-"), mode = heldMode ? scenario.slice(5) : scenario;
  test(`Selected follower status composes real source disposition/menu/render/IPC owners (${scenario})`, async () => {
    await withWorkspaceRestoreFixture(async workspace => {
      const f = createFencedCommandTargetFixture(); f.message.message_thread_id = 42; f.message.message_id = 100;
      let recipientCurrent = true, leaderCurrent = true, completed = 0, stored = 0;
      const sourceOptions = { path: `${workspace.path}.journal`, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }) };
      const journal = createTelegramUpdateJournalStore(sourceOptions), binding = createTelegramUpdateJournalBindingKey(sourceOptions);
      let original: unknown;
      const worker = createTelegramUpdateAdmissionWorkerRuntime<TelegramJournaledUpdate, typeof f.ctx>({ journal,
        getJournalBindingKey: () => binding, hasAuthority: () => true, isContextCurrent: () => true,
        getQueueOwnerIdentity: () => ({ instanceId: "old", processId: process.pid, processBirthId: `${process.pid}:follower`, sessionGeneration: 1 }),
        async defaultHandle(update) { if (update.update_id === 100) original = update.message; reportTelegramUpdateDeferred(update.message); } });
      worker.start(f.ctx); await worker.waitForDrain();
      const held = heldMode && !rootMode ? worker.prepareLiveInput!(f.ctx, [100]) : undefined;
      journal.appendBatch((rootMode ? [101] : [100, 101]).map(update_id => ({ update_id, message: { message_id: update_id, chat: { id: 7, type: "private" },
        ...(heldMode ? { from: { id: 7, is_bot: false } } : {}), message_thread_id: 10, text: "/start" } })));
      worker.signal(); await worker.waitForDrain();
      if (heldMode && !rootMode) { assert.ok(held); assert.equal(held.confirmSaved(), true); }
      const readiness = held?.prepareSourceCompletion?.();
      let source = rootMode ? undefined : heldMode ? readiness!.snapshot.source : inspectTelegramDeferredSource(original)!;
      if (!rootMode) assert.ok(source);
      const completion = heldMode ? undefined : prepareTelegramDeferredSourceCompletion(original)!;
      if (!heldMode) { assert.ok(completion); assert.equal(completion.inspectCompletion(), undefined); }
      const neighbor = journal.read().entries.find(value => value.update.update_id === 101);
      workspace.request.source = { journalBindingKey: binding, updateIds: [100] };
      const releaseBinding = async () => {
        const operation = (await workspace.store.commitLiveRebind(workspace.request, { kind: "follower", instanceId: "old", sessionId: "session", generation: "registration" }, workspace.auth))!;
        workspace.store.advanceLiveRebind(operation, "release", workspace.auth);
      };
      if (!heldMode) await releaseBinding();
      let initial = readFileSync(workspace.path, "utf8");
      const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture", capabilities: rootMode ? ["live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2", "live-thread-rebind-command-set-v1", TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY, "held-menu-aliases-v1"] : [TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY] });
      const registry = createTelegramBusFollowerRegistry();
      const registration = registry.register({ instanceId: "old", registrationGeneration: "registration", sessionId: "session", sessionGeneration: 1, pid: process.pid, processBirthId: `${process.pid}:follower`,
        profileKey: workspace.request.owner.profileKey, cwd: "/repo", slot: "A", target: workspace.request.target, protocol, connectedAtMs: Date.now() });
      const stateOwner = createTelegramBusFollowerRegistrationState(); stateOwner.setRegistered(true, rootMode ? workspace.request.binding.target : workspace.request.target, { slot: "A", generation: "registration", leaderProtocol: protocol });
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${workspace.path}.menu-admission`, profileKey: "bot:menu", owner: { processId: process.pid, processBirthId: `${process.pid}:menu` }, getProcessLiveness: () => "alive" });
      const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
      const requests: Record<string, unknown>[] = [], remote: number[] = [], local: number[] = [];
      const render = Promise.withResolvers<void>(), http = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
      const pruned = Promise.withResolvers<void>();
      const pruneEvents: { phase?: string; message: string }[] = [];
      let sessionGeneration = 1;
      let assertRecipient = () => { if (!recipientCurrent) throw new Error("Recipient replaced"); };
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body))); assert.ok(ledger.read().leases.some(lease => lease.operationKind === "workspace.selected-menu-delivery"));
        entered.resolve(); await http.promise;
        if (mode === "response-local" || mode === "edit-loss" && requests.at(-1)?.message_id !== undefined) recipientCurrent = false;
        if (mode === "response-leader") leaderCurrent = false;
        if (mode === "lost-response") throw new Error("Supplied issued response lost");
        return new Response(JSON.stringify({ ok: true, result: { message_id: (requests.at(-1)?.message_id as number | undefined) ?? requests.length } }));
      };
      const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const ownership = createTelegramBusMessageOwnershipRuntime({ instanceId: "leader", getProfileKey: () => "fixture", listFollowers: registry.list });
      const authorize = createTelegramFollowerApiCallAuthorizer({ isMessageOwned: ownership.isOwnedByFollower });
      const leader = createTelegramBusSelectedMenuDeliveryHandler({ followerRegistry: registry, protocolIdentity: protocol,
        workspace: { getScopeKey: () => "bot:menu", captureAuthority: () => ({ ...workspace.auth, isCurrent: () => leaderCurrent }), getStore: () => workspace.store,
          threadStore: workspace.threads, getJournalBindingKey: () => binding, run: operations.run },
        api: { runtime: direct, authorize: rootMode ? authorize : () => true, record(value, assertCurrent) {
          assertCurrent(); ownership.recordFollower(value); assertCurrent(); remote.push(value.messageId);
          return rootMode ? ownership.isOwnedByFollower(value) : true;
        } } });
      const handle = createTelegramBusLeaderEnvelopeHandler({ followerRegistry: registry, authSecret: "secret", protocolIdentity: protocol, selectedMenuDelivery: leader,
        callApi() { assert.fail("No ordinary proxy"); } });
      const endpoint = join(dirname(workspace.path), "status.sock");
      const localServer = createTelegramBusLocalServer({ socketPath: endpoint, handleEnvelope: handle });
      const rootServer = rootMode ? createTelegramBusLeaderRuntime({ socketPath: endpoint, followerRegistry: registry, protocolIdentity: protocol,
        authSecret: "secret", selectedMenuDelivery: leader, isFollowerProcessAlive: () => true, startPolling() {}, stopPolling() {},
        afterFollowerPrune: () => pruned.resolve(),
        recordRuntimeEvent(_category, error, details) { pruneEvents.push({ phase: typeof details?.phase === "string" ? details.phase : undefined, message: error instanceof Error ? error.message : String(error) }); },
        callApi() { assert.fail("Root runtime must not borrow ordinary proxy"); } }) : undefined;
      const server = { start: () => rootServer ? rootServer.startPolling(f.ctx) : localServer.start(), stop: () => rootServer ? rootServer.stopPolling() : localServer.stop() };
      const context = createTelegramBusFollowerTargetContextGetter<typeof f.ctx>({ capability: TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
        isContextCurrent: value => recipientCurrent && value === f.ctx, getSessionId: () => "session", getCwd: () => "/repo", getGeneration: () => sessionGeneration,
        getProfileBindingKey: () => mode === "wire-scope" ? ledger.getProfileKey() : workspace.request.owner.profileKey, getOperatorUserId: () => 7, getAuthenticatedSecret: () => "secret", getLeaderProtocol: stateOwner.getLeaderProtocol,
        getLeaderState: () => ({ kind: "active-elsewhere", lock: { pid: 123, instanceId: "leader", leaderEpoch: "epoch", busSecret: "secret" } }) });
      const caller = createTelegramBusFollowerSelectedMenuCaller({ protocolIdentity: protocol,
        client: { instanceId: "old", socketPath: endpoint, getAuthSecret: () => "secret", getRegistrationGeneration: stateOwner.getGeneration, createRequestId: (() => { let id = 0; return () => `menu:${++id}`; })() },
        recipient: { getContextAuthority: context, getJournalBindingKey: () => binding, getProcessIdentity: () => ({ processId: process.pid, processBirthId: `${process.pid}:follower` }), registrationState: stateOwner } });
      const api = createTelegramSelectedMenuTextApi({ operationId: "restore", registrationGeneration: "registration", target: workspace.request.target, assertAuthority: assertRecipient,
        deliver: (effect, assertAuthority) => caller({ ctx: f.ctx, operationId: "restore", registrationGeneration: "registration", effect, assertAuthority }) });
      resetTransportReplyDedup();
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({ sendMessage: api.sendMessage, editMessage: api.editMessageText,
        sendRichMessage: async () => assert.fail("No rich/native fallback"), recordOwnership({ messageId }) {
          if (mode === "local-ownership") recipientCurrent = false; assertRecipient(); local.push(messageId); if (mode === "chunk-loss") recipientCurrent = false;
        } });
      const model = { id: "fixture", provider: "fixture", reasoning: true };
      const state: TelegramModelMenuState<typeof model> = { chatId: 7, threadId: 42, messageId: 0, mode: "model", scope: "all", page: 0, scopedModels: [], allModels: [{ model }] };
      const menuPorts = { getModelMenuState: async () => { await render.promise; if (mode === "wrong-state") state.threadId = 99; return state; },
        storeModelMenuState(value: typeof state) { try { if (mode === "publication-loss") recipientCurrent = false; assertRecipient(); assert.equal(value, state); stored++; } finally { if (heldMode) finished.resolve(); } },
        buildStatusHtml: () => ["chunks", "chunk-loss"].includes(mode) ? "status ".repeat(1000) : "<b>Current session</b>", getActiveModel: () => model,
        getThinkingLevel: () => "medium" as const, isIdle: () => mode !== "busy", canOfferInFlightModelSwitch: () => false };
      const menus = createTelegramMenuActionRuntime({ ...menuPorts, sendInteractiveMessage: rendered.sendInteractiveMessage, editInteractiveMessage: rendered.editInteractiveMessage, sendTextReply: rendered.sendTextReply });
      const scopedMenu = { async showStatus(...args: Parameters<typeof menus.sendStatusMessage>) { assert.equal(this, scopedMenu);
        if (heldMode) assert.deepEqual(args, [7, 100, f.ctx, 42, { assertAuthority: assertRecipient }]);
        try { await menus.sendStatusMessage(...args); } finally { finished.resolve(); } } };
      f.deps.showStatus = heldMode ? async () => { assert.fail("Prepared scoped status cannot use ordinary root menu transport"); } : scopedMenu.showStatus.bind(scopedMenu);
      f.deps.getAllowedUserId = () => 7;
      if (heldMode) { f.deps.assertExecutionCurrent = value => { if (rootMode) original = value; assertTelegramUpdateExecutionCurrent(value); };
        const record = f.deps.recordRuntimeEvent; f.deps.recordRuntimeEvent = (...args) => { record?.(...args); finished.resolve(); }; }
      const admission = { assertSourceCurrent() { assert.deepEqual(inspectTelegramDeferredSource(original), source); assert.ok(ledger.read().leases.some(lease => lease.operationKind === "workspace.fixture-chooser")); },
        assertRecipientCurrent: assertRecipient, reportCompleted() { completed++; const accepted = completion!.reportCompleted(); f.revoke(); return accepted; } };
      await server.start();
      try {
        const commands = createTelegramCommandHandlerTargetRuntime(f.deps);
        const beforePreparation = readFileSync(sourceOptions.path, "utf8");
        let rootPlan: ReturnType<typeof commands.prepareHeldCommand>, rootPreparations = 0, rootGetters = 0;
        const targetOwner = rootMode ? createTelegramBusFollowerLiveRebindTarget({ instanceId: "old",
          getContextAuthority: createTelegramBusFollowerTargetContextGetter<typeof f.ctx>({ capability: "live-thread-rebind-apply-v1",
            isContextCurrent: value => recipientCurrent && value === f.ctx, getSessionId: () => "session", getCwd: () => "/repo", getGeneration: () => sessionGeneration,
            getProfileBindingKey: ledger.getProfileKey, getOperatorUserId: () => 7, getAuthenticatedSecret: () => "secret", getLeaderProtocol: stateOwner.getLeaderProtocol,
            getLeaderState: () => ({ kind: "active-elsewhere", lock: { pid: 123, instanceId: "leader", leaderEpoch: "epoch", busSecret: "secret" } }) }),
          readLiveRebindIntent: () => workspace.store.listLiveRebindings()[0], topicTargetStore: workspace.threads,
          registrationState: stateOwner, getWorkspaceAdmission: () => ledger }) : undefined;
        const rootCommand = { canPrepareHeldCommand: commands.canPrepareHeldCommand, prepareHeldCommand(...args: Parameters<typeof commands.prepareHeldCommand>) {
          rootPreparations++; rootPlan = commands.prepareHeldCommand(...args);
          if (rootPlan) { const execute = rootPlan.execute; rootPlan.execute = async () => { completed++; return execute(); }; }
          return rootPlan;
        } };
        const rootAdmission = { prepareLiveInput: historicalSelection(worker, journal), getJournalBindingKey: () => binding };
        const peer = rootMode ? createTelegramBusFollowerLiveRebindRuntime({ getAdmission: () => rootAdmission, applyTarget: targetOwner!,
          getCommandOwner(input, ctx) {
            rootGetters++;
            const recipient = targetOwner!.prepareLiveCommandRecipient({ operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
              sessionId: input.recipientSessionId, sourceUpdateIds: input.updates.map(value => value.update_id), target: input.selectedCommand!.target }, ctx);
            assert.ok(recipient); assert.equal(recipient.isCurrent(), true); assert.throws(recipient.assertRecipientCurrent, /released intent/);
            assertRecipient = recipient.assertRecipientCurrent;
            return createTelegramFollowerSelectedCommandBinding({ name: "start",  ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration,
              target: input.selectedCommand!.target, recipient, command: rootCommand, menu: menuPorts,
              deliver: (effect, assertAuthority) => caller({ ctx, operationId: input.operationId, registrationGeneration: input.recipientRegistrationGeneration, effect, assertAuthority }),
              recordOwnership({ messageId }) { assertRecipient(); local.push(messageId); } });
          } }) : undefined;
        const rootFields = { requestId: "root-status", recipientInstanceId: "old", recipientRegistrationGeneration: "registration", recipientSessionId: "session",
          recipientBindingKey: binding, operationId: "restore", selectedCommand: { name: "start" as const, target: { ...workspace.request.target } }, sentAtMs: 1000 };
        const saved = await peer?.save({ ...rootFields, kind: "leader.prepareLiveRebind", updates: [{ update_id: 100, message: {
          message_id: 100, message_thread_id: 10, text: "/start", from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }] }, f.ctx, () => true);
        const afterSave = rootMode ? readFileSync(sourceOptions.path, "utf8") : undefined;
        if (rootMode) { assert.ok(rootPlan); source = saved!.preparedSource; assert.deepEqual(source, rootPlan.source); assert.equal(rootPreparations, 1);
          assert.equal(completed, 0); assert.equal(requests.length, 0); assert.deepEqual(workspace.store.listLiveRebindings(), []); }
        const selected = heldMode && !rootMode ? createTelegramFollowerSelectedCommandBinding({ name: "start",  ctx: f.ctx, operationId: "restore", registrationGeneration: "registration", target: workspace.request.target,
          recipient: { isCurrent: () => recipientCurrent, assertRecipientCurrent: assertRecipient }, command: commands, menu: menuPorts,
          deliver: (effect, assertAuthority) => caller({ ctx: f.ctx, operationId: "restore", registrationGeneration: "registration", effect, assertAuthority }),
          recordOwnership({ messageId }) { assertRecipient(); local.push(messageId); } }) : undefined;
        const plan = rootPlan ?? selected?.prepare(readiness!, f.ctx, { target: workspace.request.target,
          assertSourceCurrent() { assert.ok(held!.isOwnerCurrent()); }, assertRecipientCurrent: assertRecipient });
        let issued = false;
        const issue = rootMode ? async () => {
          if (issued) return false; issued = true;
          assert.equal((await peer!.settle({ ...rootFields, kind: "leader.settleLiveRebind", mode: "release", sourceUpdateIds: [100], preparedSource: saved!.preparedSource }, f.ctx, () => true)).status, "released");
          return true;
        } : heldMode ? async () => {
          if (issued) return false;
          issued = true; assert.ok(plan); assert.ok(held!.prepareStatusConsumption!({ source: plan.source, assertCurrent: assertRecipient,
            bindCarrier(value) { original = value; return plan.bindCarrier(value); }, async execute() { completed++; return plan.execute(); } }));
          return held!.release(() => { assertRecipient(); return true; });
        } : commands.prepareSelectedStartCommand({ name: "start", args: "" }, [f.message], f.ctx, admission)!;
        assert.ok(issue);
        if (heldMode) { assert.ok(plan); assert.equal(completed, 0); assert.equal(requests.length, 0);
          if (!rootMode) assert.equal(readFileSync(sourceOptions.path, "utf8"), beforePreparation);
          assert.deepEqual(workspace.store.listLiveRebindings(), []);
          if (rootMode) {
            await workspace.store.commitLiveRebind(workspace.request, { kind: "follower", instanceId: "old", sessionId: "session", generation: "registration" }, workspace.auth);
            assert.equal((await peer!.apply({ ...rootFields, kind: "leader.applyLiveRebind", mode: "apply", sourceUpdateIds: [100], preparedSource: saved!.preparedSource }, f.ctx, () => true)).status, "applied");
            assert.equal(readFileSync(sourceOptions.path, "utf8"), afterSave, "Binding/application preserve exact saved originals");
            const live = workspace.store.listLiveRebindings()[0]!; workspace.store.advanceLiveRebind(live, "release", workspace.auth);
          } else await releaseBinding();
          initial = readFileSync(workspace.path, "utf8"); }
        await operations.run({ operationId: "chooser", operationKind: "workspace.fixture-chooser", scopes: [{ kind: "profile" }] }, async () => { assert.equal(await issue(), true); });
        assert.deepEqual(ledger.read().leases, [], "Real chooser lease ended before menu rendering");
        await worker.waitForDrain(); await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(inspectTelegramDeferredSourceCompletion(original), source); assert.deepEqual(heldMode ? plan!.inspectCompletion() : completion!.inspectCompletion(), source);
        if (!heldMode) assert.equal(completion!.reportCompleted(), false); assert.equal(journal.read().entries.some(value => value.update.update_id === 100), false);
        await worker.stop(); assert.equal(inspectTelegramDeferredSourceCompletion(original), undefined, "Original worker authority is genuinely disposed");
        assert.equal(heldMode ? plan!.inspectCompletion() : completion!.inspectCompletion(), undefined);
        assert.equal(await issue(), false);
        if (rootMode) { assert.equal(rootGetters, 1); assert.equal(rootPreparations, 1); assertRecipient(); }
        if (mode === "render-loss") recipientCurrent = false;
        if (mode === "session-loss") sessionGeneration++;
        if (rootMode) {
          // This runtime prunes on real time; the Workspace fixture's frozen clock cannot date its registration.
          const guard = setTimeout(() => pruned.reject(new Error("Native follower prune did not complete")), 5_000);
          try { await pruned.promise; } finally { clearTimeout(guard); }
          assert.deepEqual(registry.get("old"), registration, "Native pruning must retain the original fresh registration");
          assert.equal(pruneEvents.some(event => event.phase === "follower-pruned"), false);
        }
        render.resolve();
        if (!["render-loss", "session-loss", "wire-scope"].includes(mode)) await Promise.race([entered.promise, finished.promise.then(() => { assert.fail(`No native API attempt: ${JSON.stringify({ diagnostics: f.diagnostics, registered: !!registry.get("old"), pruneEvents })}`); })]);
        http.resolve(); await finished.promise; await new Promise(resolve => setImmediate(resolve));
        const success = ["current", "chunks", "edit", "edit-loss", "busy"].includes(mode);
        assert.equal(stored, success ? 1 : 0); assert.equal(completed, 1);
        assert.equal(requests.length, ["render-loss", "session-loss", "wire-scope"].includes(mode) ? 0 : mode === "chunks" ? 2 : 1);
        for (const body of requests) { assert.equal(body.chat_id, 7); assert.equal(body.message_thread_id, 42); assert.equal(body.parse_mode, "HTML"); assert.equal(body.reply_parameters, undefined); }
        if (success) { assert.equal(state.mode, "status"); assert.equal(state.messageId, requests.length); assert.ok(requests.at(-1)?.reply_markup); }
        if (mode === "chunks") { assert.equal(requests[0]?.reply_markup, undefined); assert.deepEqual(local, [1, 2]); }
        if (mode === "response-local") assert.deepEqual(remote, [1], "Later local-only loss cannot cancel delegated remote ownership");
        if (["edit", "edit-loss"].includes(mode)) {
          const editing = rendered.editInteractiveMessage(7, state.messageId, "<b>Updated</b>", "html", { inline_keyboard: [] }, { target: workspace.request.target, assertAuthority: assertRecipient });
          if (mode === "edit-loss") await assert.rejects(editing); else await editing;
          assert.equal(requests.at(-1)?.message_id, state.messageId); assert.deepEqual(requests.at(-1)?.reply_markup, { inline_keyboard: [] });
          assert.equal(requests.at(-1)?.message_thread_id, undefined, "Edit target is certified by the wire recipient/ownership, not an unsupported Bot API field");
        }
        assert.equal(readFileSync(workspace.path, "utf8"), initial); assert.deepEqual(journal.read().entries.find(value => value.update.update_id === 101), neighbor);
        assert.deepEqual(ledger.read().leases, []); assert.deepEqual(workspace.threads.listPendingCleanups(), []);
      } finally { render.resolve(); http.resolve(); await worker.stop(); await server.stop(); globalThis.fetch = originalFetch; resetTransportReplyDedup(); }
    }, "follower");
  });
}

function createSelectedMenuAdapterFixture(mode: "current" | "state-await" | "response" | "reload" | "state-target" | "store-loss", noModels = false) {
  const f = createFencedCommandTargetFixture();
  resetTransportReplyDedup();
  const originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
  delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
  let recipientCurrent = true, completions = 0, stored = 0, release!: () => void;
  const prepared = new Promise<void>(resolve => { release = resolve; });
  const requests: Record<string, unknown>[] = [], ownership: number[] = [];
  const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Private selected recipient replaced"); };
  globalThis.fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    if (mode === "response") recipientCurrent = false;
    return new Response(JSON.stringify({ ok: true, result: { message_id: requests.length } }));
  };
  const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
  const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
    renderTelegramMessage: () => [{ text: "menu-first" }, { text: "menu-tail" }],
    sendMessage(body, options) { assert.equal(options?.assertAuthority, assertRecipientCurrent); return api.sendMessage(body, options); },
    editMessage: api.editMessageText,
    sendRichMessage: api.sendRichMessage,
    recordOwnership({ messageId }) { ownership.push(messageId); },
  });
  const outbound = createTelegramOutboundTextReplyRuntime({
    execCommand: async () => assert.fail("No configured handler"),
    sendTextReply: rendered.sendTextReply, sendMarkdownReply: rendered.sendMarkdownReply,
  });
  const model = { id: "model", provider: "fixture", reasoning: true };
  const state: TelegramModelMenuState<typeof model> = {
    chatId: 7, threadId: 41, messageId: 0, mode: "model", scope: "all", page: 0,
    scopedModels: [], allModels: noModels ? [] : [{ model }],
  };
  const getModelMenuState = async (chatId: number, ctx: typeof f.ctx, threadId?: number) => {
    assert.deepEqual([chatId, ctx, threadId], [7, f.ctx, 41]);
    if (mode === "state-await") await prepared;
    if (mode === "state-target") state.threadId = 99;
    return state;
  };
  const storeModelMenuState = (value: typeof state) => {
    assert.equal(value, state); stored++;
    assert.deepEqual([value.chatId, value.threadId], [7, 41]);
    assert.equal(Object.values(value).includes(assertRecipientCurrent), false, "Callback state retains no delivery authority");
    if (mode === "store-loss") recipientCurrent = false;
  };
  const common = { getModelMenuState, storeModelMenuState,
    sendInteractiveMessage: rendered.sendInteractiveMessage, editInteractiveMessage: rendered.editInteractiveMessage };
  const menus = createTelegramMenuActionRuntime({ ...common,
    getActiveModel: () => model, getThinkingLevel: () => "medium" as const,
    buildStatusHtml: () => "status", isIdle: () => true, canOfferInFlightModelSwitch: () => false,
    sendTextReply: outbound.sendTextReply,
  });
  const queue = createTelegramQueueMenuRuntime({ ...common,
    telegramQueueStore: { getQueuedItems: () => [], setQueuedItems() { assert.fail("No queue mutation"); }, hasQueuedItems: () => false },
    queueMutationRuntime: { append() { assert.fail("No append"); }, reorder() { assert.fail("No reorder"); },
      clear: () => assert.fail("No clear"), removeByMessageIds: () => assert.fail("No removal"),
      applyReactionByMessageId: () => assert.fail("No reaction mutation") },
    getStoredModelMenuState: () => undefined, answerCallbackQuery: async () => assert.fail("No callback replay"),
    updateStatusMessage: async () => assert.fail("No update"), updateStatus: () => assert.fail("No update"),
  });
  const noMutation = async () => assert.fail("Menu issuance cannot mutate settings");
  const settings = createTelegramSettingsMenuRuntime({ ...common,
    reloadConfig: async () => { if (mode === "reload") await prepared; },
    getStoredModelMenuState: () => undefined, answerCallbackQuery: async () => assert.fail("No callback replay"),
    areDraftPreviewsEnabled: () => false, getAssistantRenderingMode: () => "rich" as const,
    getActivityVerbosity: () => "quiet" as const, getTimeInjectionMode: () => "hidden" as const,
    getVoiceReplyMode: () => "manual" as const, isVoiceReplyModeConfigured: () => false,
    isAutomaticThreadCleanupEnabled: () => false, setDraftPreviewsEnabled: noMutation,
    setAssistantRenderingMode: noMutation, setActivityVerbosity: noMutation, setVoiceReplyMode: noMutation,
    setTimeInjectionMode: noMutation, setAutomaticThreadCleanupEnabled: noMutation,
  });
  f.deps.showStatus = menus.sendStatusMessage;
  f.deps.openModelMenu = menus.openModelMenu;
  f.deps.openThinkingMenu = (message, ctx, options) => menus.openThinkingMenu(message.chat.id, message.message_id, ctx, message.message_thread_id, options);
  f.deps.openQueueMenu = (message, ctx, options) => queue.openQueueMenu(message.chat.id, message.message_id, ctx, message.message_thread_id, options);
  f.deps.openSettingsMenu = settings.openSettingsMenu;
  const admission = { assertSourceCurrent() {}, assertRecipientCurrent,
    reportCompleted() { completions++; f.revoke(); return true; } };
  return { ...f, admission, requests, ownership, state, release,
    revokeRecipient() { recipientCurrent = false; admission.assertRecipientCurrent = () => {}; },
    counts: () => ({ completions, stored }),
    restore() { globalThis.fetch = originalFetch; if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily; },
  };
}

for (const command of ["model", "thinking", "queue", "settings"] as const) {
  for (const mode of ["current", "state-await", "response"] as const) {
    test(`Selected menu adapter ${command} fences ${mode} through menu/rendered/direct owners`, async () => {
      const f = createSelectedMenuAdapterFixture(mode);
      try {
        const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedMenuCommand(
          { name: command, args: "" }, [f.message], f.ctx, f.admission)!;
        assert.equal(await dispatch(), true);
        assert.equal(await dispatch(), false);
        await new Promise<void>(resolve => setImmediate(resolve));
        if (mode === "state-await") {
          assert.deepEqual(f.requests, []);
          f.revokeRecipient();
          f.message.chat.id = 99; f.message.message_thread_id = 99;
          f.release();
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        assert.deepEqual(f.counts(), { completions: 1, stored: mode === "current" ? 1 : 0 });
        assert.equal(f.requests.length, mode === "current" ? 2 : mode === "response" ? 1 : 0);
        assert.equal(f.ownership.length, mode === "current" ? 2 : 0);
        assert.ok(f.requests.every(body => body.chat_id === 7 && body.message_thread_id === 41 && !("assertAuthority" in body)));
        assert.equal(f.diagnostics.length, mode === "current" ? 0 : 1);
        assert.ok(f.diagnostics.every(text => text.includes("Telegram API call authority is unavailable.") && !text.includes("Private")));
        assert.deepEqual(f.effects, [], "Menus create no prompt/control, fold, abort or queue mutation");
      } finally { f.release(); f.restore(); }
    });
  }
}

for (const mode of ["reload", "state-target", "store-loss"] as const) {
  test(`Selected menu adapter protects detached ${mode} boundary`, async () => {
    const f = createSelectedMenuAdapterFixture(mode);
    try {
      const command = mode === "reload" ? "settings" : "model";
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedMenuCommand(
        { name: command, args: "" }, [f.message], f.ctx, f.admission)!;
      assert.equal(await dispatch(), true);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (mode === "reload") { f.revokeRecipient(); f.release(); await new Promise<void>(resolve => setImmediate(resolve)); }
      assert.deepEqual(f.counts(), { completions: 1, stored: mode === "store-loss" ? 1 : 0 });
      assert.equal(f.requests.length, mode === "reload" ? 0 : 2);
      assert.ok(f.requests.every(body => body.chat_id === 7 && body.message_thread_id === 41));
      assert.equal(f.diagnostics.length, 1);
      assert.equal(await dispatch(), false, "Issued/lost rendering never repeats");
    } finally { f.release(); f.restore(); }
  });
}

for (const mode of ["current", "response"] as const) {
  test(`Selected menu adapter carries ${mode} authority through model notice/outbound`, async () => {
    const f = createSelectedMenuAdapterFixture(mode, true);
    try {
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedMenuCommand(
        { name: "model", args: "" }, [f.message], f.ctx, f.admission)!;
      assert.equal(await dispatch(), true);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.counts(), { completions: 1, stored: 0 });
      assert.equal(f.requests.length, mode === "current" ? 2 : 1);
      assert.equal(f.diagnostics.length, mode === "current" ? 0 : 1);
      assert.equal(f.requests[0]?.message_thread_id, 41);
      assert.deepEqual(f.requests[0]?.reply_parameters, { message_id: 11, allow_sending_without_reply: true });
      assert.equal(await dispatch(), false);
    } finally { f.restore(); }
  });
}

for (const command of ["model", "thinking", "queue", "settings"] as const) {
  for (const outcome of ["release", "reject", "recipient-lost"] as const) {
    test(`Selected menu ${command} holds its captured release barrier (${outcome})`, async () => {
      const f = createFencedCommandTargetFixture(), gate = Promise.withResolvers<void>();
      f.deps.openSettingsMenu = async () => { f.effects.push("settings"); };
      let reports = 0, recipientCurrent = true;
      const admission = {
        assertSourceCurrent() { assert.equal(reports, 0); },
        assertRecipientCurrent() { if (!recipientCurrent) throw new Error("Recipient ended"); },
        reportCompleted() { reports++; f.revoke(); return true; },
        beforeEffects: () => gate.promise,
      };
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedMenuCommand(
        { name: command, args: "" }, [f.message], f.ctx, admission)!;
      admission.beforeEffects = async () => assert.fail("A replacement admission port cannot release the prepared command");
      const running = dispatch();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(reports, 1);
      assert.deepEqual(f.effects, [], "Acceptance cannot issue menu effects before release");
      assert.equal(await dispatch(), false, "An accepted but held command is already one-shot");
      if (outcome === "reject") gate.reject(new Error("Release refused"));
      else { recipientCurrent = outcome !== "recipient-lost"; gate.resolve(); }
      if (outcome === "release") assert.equal(await running, true);
      else await assert.rejects(running, /Release refused|Recipient ended/);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.effects, outcome === "release" ? [command] : []);
      assert.equal(reports, 1);
      assert.equal(await dispatch(), false);
    });
  }
}

for (const command of ["model", "thinking", "queue", "settings"] as const) {
  test(`Selected menu command separates completion from detached recipient authority (${command})`, async () => {
    const f = createFencedCommandTargetFixture();
    f.deps.openSettingsMenu = async () => { f.effects.push("settings"); };
    let sourceCurrent = true, completions = 0, finish!: () => void;
    const delivery = new Promise<void>(resolve => { finish = resolve; });
    const originalEffect = command === "model" ? f.deps.openModelMenu : undefined;
    if (command === "model") f.deps.openModelMenu = async (...args) => {
      await originalEffect!(...args);
      await delivery;
      f.effects.push("delivered");
    };
    const bound = bindTelegramUpdateAdmissionSource({ update_id: 1, message: f.message }, outcome => {
      assert.equal(outcome.kind, "complete"); completions++;
    });
    Object.assign(f.message, bound.message);
    if (command === "thinking") f.deps.openThinkingMenu = async message => {
      assert.equal(reportTelegramUpdateCompleted(message), false, "Detached carrier cannot report another source completion");
      assert.equal(Reflect.get(message, "pi_telegram_source_update_id"), undefined);
      f.effects.push("thinking");
    };
    const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
    const dispatch = handle.prepareSelectedMenuCommand({ name: command, args: "" }, [f.message], f.ctx, {
      assertSourceCurrent() { assert.ok(sourceCurrent); },
      assertRecipientCurrent() { assert.ok(true); },
      reportCompleted() {
        const reported = reportTelegramUpdateCompleted(f.message);
        sourceCurrent = false; f.revoke();
        return reported;
      },
    });
    assert.ok(dispatch);
    if (command === "model") {
      f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99;
      f.deps.openModelMenu = async () => assert.fail("Prepared command retains its menu adapter");
    }
    assert.equal(await dispatch(), true, "Semantic completion cannot await delivery or borrow revoked source authority");
    assert.equal(await dispatch(), false, "One warm command cannot repeat completion or menu issuance");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(completions, 1);
    assert.deepEqual(f.effects, [command]);
    finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, command === "model" ? ["model", "delivered"] : [command]);
    assert.deepEqual(f.diagnostics, []);
  });
}

for (const mode of ["source-before", "recipient-before", "report-refused", "report-lost", "recipient-after-report",
  "recipient-before-effect", "recipient-during-effect", "context-replaced", "effect-failed"] as const) {
  test(`Selected menu command fences completion and one-shot effects (${mode})`, async () => {
    const f = createFencedCommandTargetFixture();
    let sourceCurrent = true, recipientCurrent = true, completions = 0;
    let finish!: () => void;
    const delivery = new Promise<void>(resolve => { finish = resolve; });
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Selected recipient revoked"); };
    f.deps.openModelMenu = async () => {
      f.effects.push("model");
      await delivery;
      assertRecipientCurrent();
      if (mode === "effect-failed") throw new Error("Menu response lost");
      f.effects.push("delivered");
    };
    const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
    const dispatch = handle.prepareSelectedMenuCommand({ name: "model", args: "" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!sourceCurrent) throw new Error("Selected source revoked"); }, assertRecipientCurrent,
      reportCompleted() {
        completions++; sourceCurrent = false; f.revoke();
        if (mode === "report-lost") throw new Error("Completion hint lost");
        if (mode === "recipient-after-report") recipientCurrent = false;
        return mode !== "report-refused";
      },
    })!;
    sourceCurrent = mode !== "source-before"; recipientCurrent = mode !== "recipient-before";
    const result = dispatch();
    if (mode === "recipient-before-effect") recipientCurrent = false;
    if (mode === "context-replaced") f.replaceContext();
    if (["source-before", "recipient-before", "recipient-after-report", "report-lost"].includes(mode))
      await assert.rejects(result, /revoked|hint lost/);
    else assert.equal(await result, mode !== "report-refused");
    if (mode !== "source-before" && mode !== "recipient-before") assert.equal(await dispatch(), false);
    await new Promise<void>(resolve => setImmediate(resolve));
    const started = ["recipient-during-effect", "effect-failed"].includes(mode);
    assert.deepEqual(f.effects, started ? ["model"] : []);
    if (mode === "recipient-during-effect") recipientCurrent = false;
    finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, started ? ["model"] : []);
    assert.equal(completions, ["source-before", "recipient-before"].includes(mode) ? 0 : 1);
    assert.deepEqual(f.diagnostics, mode === "recipient-before-effect" || mode === "recipient-during-effect"
      ? ["menu-render:Selected recipient revoked"] : mode === "effect-failed" ? ["menu-render:Menu response lost"] : []);
  });
}

for (const mode of ["ready", "source-unavailable", "recipient-unavailable", "completion-unavailable", "source-stale", "recipient-stale",
  "execution-stale", "captured-source", "captured-report", "captured-execution", "recipient-observation-source-loss"] as const) {
  test(`Selected model preparation establishes and captures owners without execution (${mode})`, async () => {
    const f = createFencedCommandTargetFixture();
    let sourceCurrent = mode !== "source-stale", recipientCurrent = mode !== "recipient-stale", reports = 0, preparing = true;
    const admission = { assertSourceCurrent() { assert.ok(sourceCurrent, "Source unavailable"); },
      assertRecipientCurrent() { assert.ok(recipientCurrent, "Recipient unavailable"); if (!preparing && mode === "recipient-observation-source-loss") sourceCurrent = false; },
      reportCompleted() { reports++; sourceCurrent = false; f.revoke(); return true; } };
    if (mode === "source-unavailable") admission.assertSourceCurrent = undefined!;
    if (mode === "recipient-unavailable") admission.assertRecipientCurrent = undefined!;
    if (mode === "completion-unavailable") admission.reportCompleted = undefined!;
    if (mode === "execution-stale") f.revoke();
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedMenuCommand({ name: "model", args: "" }, [f.message], f.ctx, admission);
    const ready = !["source-unavailable", "recipient-unavailable", "completion-unavailable"].includes(mode);
    assert.equal(!!dispatch, ready);
    assert.deepEqual(f.effects, []); assert.equal(reports, 0, "Preparation cannot execute, complete or send");
    preparing = false;
    if (!dispatch) return;
    if (mode === "captured-source") admission.assertSourceCurrent = () => assert.fail("Captured source owner was replaced");
    if (mode === "captured-report") admission.reportCompleted = () => assert.fail("Captured completion owner was replaced");
    if (mode === "captured-execution") f.deps.assertExecutionCurrent = () => assert.fail("Captured execution owner was replaced");
    if (["source-stale", "recipient-stale", "execution-stale", "recipient-observation-source-loss"].includes(mode)) {
      await assert.rejects(dispatch(), /Source unavailable|Recipient unavailable|Command source authority revoked/); assert.equal(reports, 0);
    }
    else { assert.equal(await dispatch(), true); assert.equal(await dispatch(), false); assert.equal(reports, 1); }
  });
}

test("Selected settings menu keeps the target adapter's unavailable notice without fallback admission", async () => {
  const f = createFencedCommandTargetFixture(), handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  let completions = 0;
  const dispatch = handle.prepareSelectedMenuCommand({ name: "settings", args: "" }, [f.message], f.ctx, {
    assertSourceCurrent() {}, assertRecipientCurrent() {}, reportCompleted() { completions++; return true; },
  })!;
  assert.equal(await dispatch(), true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.effects, ["reply"]);
  assert.equal(completions, 1);
  assert.equal(await dispatch(), false);
});

for (const mode of ["current", "idle", "telegram-active", "source-before", "recipient-before", "clear-loss", "abort-loss", "abort-throw",
  "report-refused", "report-lost", "report-recipient-loss", "delivery-loss", "delivery-failed", "captured"] as const) {
  test(`Selected abort command completes semantic effects before guarded reply (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
    let sourceCurrent = mode !== "source-before", recipientCurrent = mode !== "recipient-before", reports = 0, sends = 0;
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient revoked"); };
    f.deps.hasAbortHandler = () => mode !== "idle";
    f.deps.hasActiveTelegramTurn = () => mode === "telegram-active";
    f.deps.clearPendingModelSwitch = () => { f.effects.push("clear-model"); if (mode === "clear-loss") sourceCurrent = false; };
    f.deps.cancelNextTransitionAnnouncements = () => { f.effects.push("cancel-next"); };
    f.deps.setFoldQueuedPromptsIntoHistory = fold => { f.effects.push(`fold:${fold}`); };
    f.deps.abortCurrentTurn = () => {
      f.effects.push("abort");
      if (mode === "abort-loss") recipientCurrent = false;
      if (mode === "abort-throw") throw new Error("Abort result lost");
    };
    f.deps.sendTextReply = async (chatId, anchor, text, options) => {
      assert.deepEqual([chatId, anchor, options?.target?.threadId], [7, 11, 41]);
      assert.equal(options?.assertAuthority, assertRecipientCurrent);
      assert.equal(text, mode === "idle" ? "<b>💤 No active turn.</b>" : "<b>⏹️ Aborted current turn.</b>");
      assert.equal(reports, 1); sends++;
      await held.promise;
      if (mode === "delivery-failed") throw new Error("Reply result lost");
      options?.assertAuthority?.();
    };
    const admission = {
      assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() {
        reports++; sourceCurrent = false; f.revoke();
        if (mode === "report-lost") throw new Error("Completion result lost");
        if (mode === "report-recipient-loss") recipientCurrent = false;
        return mode !== "report-refused";
      },
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "abort", args: "retained" }, [f.message], f.ctx, admission)!;
    if (mode === "captured") {
      f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99;
      f.deps.abortCurrentTurn = () => assert.fail("Cannot borrow replaced semantic port");
      admission.reportCompleted = () => assert.fail("Cannot borrow replaced completion port");
      f.deps.sendTextReply = async () => assert.fail("Cannot borrow replaced reply port");
    }
    const result = dispatch();
    const rejects = !["current", "idle", "telegram-active", "captured"].includes(mode);
    const observed = rejects ? assert.rejects(result, /revoked|lost|refused/) : result.then(value => assert.equal(value, true));
    if (mode === "delivery-loss") { recipientCurrent = false; admission.assertRecipientCurrent = () => {}; }
    const semanticRan = !["source-before", "recipient-before", "clear-loss"].includes(mode);
    const reported = semanticRan && !["abort-loss", "abort-throw"].includes(mode);
    assert.equal(reports, reported ? 1 : 0);
    assert.equal(sends, ["current", "idle", "telegram-active", "captured", "delivery-loss", "delivery-failed"].includes(mode) ? 1 : 0);
    assert.deepEqual(f.effects, !semanticRan ? ["source-before", "recipient-before"].includes(mode) ? [] : ["clear-model"]
      : mode === "idle" ? ["clear-model", "cancel-next"]
      : ["clear-model", "cancel-next", `fold:${mode === "telegram-active"}`, "abort", ...(["abort-loss", "abort-throw"].includes(mode) ? [] : ["update"])]);
    held.resolve(); await observed;
    if (!["source-before", "recipient-before"].includes(mode)) assert.equal(await dispatch(), false, "Issued abort/completion/reply is never repeated");
    assert.ok(!f.effects.includes("clear-queue"));
  });
}

test("Command reply projection preserves source, anchors and explicit delivery authority", async () => {
  for (const mode of ["source", "current", "replacement", "selected", "foreign-chat", "all", "revoked"] as const) {
    const message = Object.freeze({ chat: Object.freeze({ id: 7 }), message_id: 11, message_thread_id: 41 });
    const calls: unknown[][] = [];
    let resolutions = 0;
    const options = mode === "selected" ? { assertAuthority() {} } : undefined;
    const runtime = createTelegramCommandTargetRuntime<typeof message, string>({
      enqueueControlItem() { assert.fail("Reply projection cannot change command admission"); },
      getReplyTarget() {
        resolutions++;
        if (mode === "revoked") throw new Error("Recipient unavailable");
        if (mode === "source") return undefined;
        return { chatId: mode === "foreign-chat" ? 8 : 7,
          threadId: mode === "all" ? undefined : mode === "current" ? 41 : 44 };
      },
      async showStatus(chat, anchor, _ctx, thread) { calls.push(["status", chat, anchor, thread]); },
      async openModelMenu(chat, anchor, _ctx, thread) { calls.push(["model", chat, anchor, thread]); },
      async openSettingsMenu(chat, anchor, _ctx, thread) { calls.push(["settings", chat, anchor, thread]); },
      async sendTextReply(chat, anchor, _text, captured) { calls.push(["text", chat, anchor, captured?.target?.threadId]); },
    });
    const actions = [
      () => runtime.showStatus(message, "ctx", options),
      () => runtime.openModelMenu(message, "ctx", options),
      () => runtime.openSettingsMenu(message, "ctx", options),
      () => runtime.sendTextReply(message, "notice", options),
    ];
    if (["foreign-chat", "all", "revoked"].includes(mode)) {
      for (const action of actions) await assert.rejects(async () => action(), /recipient chat|Thread reply to All|Recipient unavailable/);
      assert.deepEqual(calls, [], mode);
    } else {
      for (const action of actions) await action();
      const moved = mode === "replacement";
      assert.deepEqual(calls, ["status", "model", "settings", "text"].map(kind => [kind, 7, moved ? undefined : 11, moved ? 44 : 41]), mode);
    }
    assert.equal(resolutions, mode === "selected" ? 0 : 4, mode);
    assert.deepEqual(message, { chat: { id: 7 }, message_id: 11, message_thread_id: 41 }, mode);
  }
});

for (const mode of ["entry-mutation", "await-mutation"] as const) {
  test(`Command text target adapter captures recipient callback/options across ${mode}`, async () => {
    const held = Promise.withResolvers<void>(), message = { chat: { id: 7 }, message_id: 11, message_thread_id: 41 };
    let current = true, checks = 0, sends = 0;
    const options: { parseMode?: "HTML"; assertAuthority?: () => void } = { parseMode: "HTML" };
    const assertAuthority = () => {
      checks++;
      if (!current) throw new Error("Recipient revoked");
      if (mode === "entry-mutation") { options.assertAuthority = () => {}; options.parseMode = undefined; message.message_thread_id = 99; }
    };
    options.assertAuthority = assertAuthority;
    const deps = { enqueueControlItem() { assert.fail("No admission"); }, showStatus: async () => {}, openModelMenu: async () => {},
      async sendTextReply(chatId: number, anchor: number | undefined, _text: string, captured?: Parameters<TelegramCommandHandlerTargetRuntimeDeps<typeof message, string>["sendTextReply"]>[3]) {
        assert.deepEqual([chatId, anchor, captured?.target?.threadId, captured?.parseMode], [7, 11, 41, "HTML"]);
        assert.equal(captured?.assertAuthority, assertAuthority); sends++; await held.promise;
      } };
    const runtime = createTelegramCommandTargetRuntime<typeof message, string>(deps);
    const result = runtime.sendTextReply(message, "notice", options);
    assert.equal(sends, 1);
    deps.sendTextReply = async () => assert.fail("Cannot borrow a replacement adapter");
    options.assertAuthority = () => {}; current = false;
    held.resolve(); await assert.rejects(result, /Recipient revoked/);
    assert.equal(checks, 2);
  });
}

for (const commandName of ["compact", "new"] as const) {
for (const boundary of ["captured", "source-loss", "unknown-publication"] as const) {
test(`Ordinary ${commandName} opens a captured question without replay across ${boundary}`, async t => {
  const f = createFencedCommandTargetFixture();
  t.after(() => f.confirmationRuntime.shutdown());
  let sends = 0;
  const held = Promise.withResolvers<void>();
  const outcomes: string[] = [];
  f.deps.beginCommandEffectWork = () => ({ settle: outcome => { outcomes.push(outcome); } });
  f.deps.sendInteractiveMessage = async (chatId, _text, _mode, _markup, options) => {
    if (boundary === "source-loss") await held.promise;
    assertTelegramApiCallAuthority(options?.assertLocalAuthority, false);
    assert.deepEqual([chatId, options?.target], [7, { chatId: 7, threadId: 41 }]);
    sends++;
    if (boundary === "unknown-publication")
      throw new TelegramApiCommitUnknownError("sendMessage", new TypeError("fixture response lost"));
    return 99;
  };
  const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  assert.equal(await handle(commandName, f.message, f.ctx), true);
  if (boundary === "captured") {
    f.message.chat.id = 99; f.message.message_thread_id = 99;
    f.deps.sendInteractiveMessage = async () => assert.fail("Cannot borrow replacement delivery");
  }
  if (boundary === "source-loss") f.revoke();
  held.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sends, boundary === "source-loss" ? 0 : 1);
  assert.deepEqual(f.effects, [], "Opening a question never acquires business execution");
  assert.deepEqual(outcomes, [boundary === "unknown-publication" ? "unconfirmed" : "settled"]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sends, boundary === "source-loss" ? 0 : 1, "Unknown publication cannot reenter semantic execution");
});
}
}

for (const commandName of ["compact", "new"] as const) {
  const prepare = commandName === "compact" ? "prepareSelectedCompactCommand" : "prepareSelectedNewCommand";
  const confirmationHtml = commandName === "compact" ? "<b>Compact session?</b>" : "<b>Start a new session?</b>";
test(`Selected ${commandName} requires its single confirmation leaf and interactive port before admission`, () => {
  const f = createFencedCommandTargetFixture();
  const admission = { assertSourceCurrent() { assert.fail("No source"); }, assertRecipientCurrent() { assert.fail("No recipient"); }, reportCompleted() { assert.fail("No report"); } };
  const command = { name: commandName, args: "" };
  assert.equal(createTelegramCommandHandlerTargetRuntime(f.deps)[prepare](command, [f.message], f.ctx, admission), undefined);
  f.deps.sendInteractiveMessage = async () => assert.fail("No confirmation");
  const confirmations = f.deps.confirmations;
  f.deps.confirmations = undefined;
  assert.equal(createTelegramCommandHandlerTargetRuntime(f.deps)[prepare](command, [f.message], f.ctx, admission), undefined);
  f.deps.confirmations = confirmations;
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps);
  for (const name of [commandName === "compact" ? "new" : "compact", "name", "status", "extension"]) assert.equal(handler[prepare]({ ...command, name }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]]) assert.equal(handler[prepare](command, messages, f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const mode of ["current", "classic", "busy", "captured", "source-entry", "execution-entry", "recipient-entry", "recipient-source-loss",
  "report-refused", "report-lost", "recipient-after-report", "context-replaced", "recipient-before-effect", "recipient-response", "response-lost", "missing-id"] as const) {
  test(`Selected ${commandName} handles confirmation once without borrowing compaction or delivery (${mode})`, async t => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
    t.after(() => f.confirmationRuntime.shutdown());
    if (mode === "classic") Reflect.deleteProperty(f.message, "message_thread_id");
    let source = mode !== "source-entry", recipient = mode !== "recipient-entry", reports = 0, sends = 0, delivered = 0;
    if (mode === "execution-entry") f.revoke();
    const assertRecipientCurrent = () => {
      if (!recipient) throw new Error("Recipient revoked");
      if (mode === "recipient-source-loss") source = false;
    };
    f.deps.sendInteractiveMessage = async (chatId, text, format, markup, options) => {
      assert.equal(reports, 1, "Handled semantics precedes detached delivery");
      assert.deepEqual([chatId, text, format, options?.target], [7, confirmationHtml, "html",
        mode === "classic" ? { chatId: 7 } : { chatId: 7, threadId: 41 }]);
      assert.deepEqual(markup.inline_keyboard[0]!.map(button => button.text),
        [commandName === "compact" ? "🗜 Yes, compact" : "🆕 Yes, start new", "❌ No"]);
      assert.ok(markup.inline_keyboard[0]!.every(button => /^tgconfirm:[a-f0-9]{32}:(yes|no)$/u.test(button.callback_data!)));
      assert.equal(options?.assertAuthority, undefined);
      assert.equal(typeof options?.assertLocalAuthority, "function"); options?.assertLocalAuthority?.(); sends++;
      await held.promise;
      options?.assertLocalAuthority?.();
      if (mode === "response-lost") throw new Error("Confirmation response lost");
      delivered++;
      return mode === "missing-id" ? undefined : 99;
    };
    if (mode === "busy") {
      f.deps.isIdle = () => assert.fail("Confirmation does not inspect or interrupt current work");
      f.deps.hasPendingMessages = () => assert.fail("Confirmation does not inspect pending Pi work");
      f.deps.hasActiveTelegramTurn = () => assert.fail("Confirmation does not inspect active Telegram work");
      f.deps.hasDispatchPending = () => assert.fail("Confirmation does not inspect pending dispatch");
      f.deps.hasQueuedTelegramItems = () => assert.fail("Confirmation does not inspect or clear the queue");
      f.deps.isCompactionInProgress = () => assert.fail("Confirmation does not run compaction");
    }
    const admission = { assertSourceCurrent() { if (!source) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() { reports++; source = false; f.revoke(); if (mode === "report-lost") throw new Error("Report lost");
        if (mode === "recipient-after-report") recipient = false; return mode !== "report-refused"; } };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps)[prepare]({ name: commandName, args: "ordinary ignored args" }, [f.message], f.ctx, admission)!;
    if (mode === "captured") {
      f.message.chat.id = 99; f.message.message_thread_id = 99;
      f.deps.sendInteractiveMessage = async () => assert.fail("Cannot borrow replacement transport");
      admission.reportCompleted = () => assert.fail("Cannot borrow replacement completion");
      admission.assertRecipientCurrent = () => {};
    }
    const result = dispatch();
    if (mode === "recipient-before-effect") recipient = false;
    if (mode === "context-replaced") f.replaceContext();
    const entryLoss = ["source-entry", "execution-entry", "recipient-entry", "recipient-source-loss"].includes(mode);
    if (entryLoss || mode === "report-lost" || mode === "recipient-after-report") await assert.rejects(result, /revoked|lost/);
    else assert.equal(await result, mode !== "report-refused");
    if (!entryLoss) assert.equal(await dispatch(), false, "Issued/reporting warm attempt never repeats");
    await new Promise<void>(resolve => setImmediate(resolve));
    const sendExpected = ["current", "classic", "busy", "captured", "recipient-response", "response-lost", "missing-id"].includes(mode);
    assert.equal(reports, entryLoss ? 0 : 1); assert.equal(sends, sendExpected ? 1 : 0);
    assert.equal(delivered, 0, "Held confirmation is not handled-semantic completion");
    if (mode === "recipient-response") recipient = false;
    held.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delivered, sendExpected && !["recipient-response", "response-lost"].includes(mode) ? 1 : 0);
    assert.deepEqual(f.effects, [], "No compaction/new session, busy-work mutation, prompt/control admission, fold or menu");
    assert.deepEqual(f.diagnostics, ["recipient-before-effect", "recipient-response"].includes(mode) ? ["confirmation-render:Recipient revoked"]
      : mode === "response-lost" ? ["confirmation-render:Confirmation response lost"]
      : mode === "missing-id" ? ["confirmation-render:Confirmation publication returned no message identity."] : []);
  });
}

for (const direct of [true, false]) for (const boundary of ["current", "render-loss", "response-loss"] as const) {
  test(`Selected ${commandName} carries independent authority into actual rendered/API owners (direct=${direct}, ${boundary})`, async t => {
    const f = createFencedCommandTargetFixture(), originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
    let source = true, recipient = true, reports = 0, requests = 0, owned = 0;
    const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const assertRecipientCurrent = () => { if (!recipient) throw new Error("Recipient revoked"); };
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)); assert.equal(reports, 1);
      assert.deepEqual([body.chat_id, body.message_thread_id, body.text], [7, 41, confirmationHtml]);
      assert.equal(body.reply_to_message_id, undefined); assert.equal(body.reply_parameters, undefined);
      requests++; entered.resolve(); await held.promise;
      if (boundary === "response-loss") recipient = false;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }));
    };
    const native = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
    const proxy = createTelegramBusLeaderApiProxy({ call: native.call, callMultipart: native.callMultipart, downloadFile: native.downloadFile });
    const api = createTelegramBusAwareApiRuntime({ directRuntime: native, ownsDirect: () => direct,
      getDefaultTarget: () => ({ chatId: 7, threadId: 41 }),
      async callFollowerApi(method, args, options) {
        options?.assertAuthority?.(); const result = await proxy(method, structuredClone(args)); options?.assertAuthority?.(); return result;
      } });
    const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
      renderTelegramMessage(text) { if (boundary === "render-loss") recipient = false; return [{ text }]; },
      sendMessage(body, options) { assert.equal(typeof options?.assertLocalAuthority, "function"); options?.assertLocalAuthority?.(); return api.sendMessage(body, options); },
      editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage, recordOwnership() { owned++; },
    });
    f.deps.sendInteractiveMessage = rendered.sendInteractiveMessage;
    t.after(() => f.confirmationRuntime.shutdown());
    try {
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps)[prepare]({ name: commandName, args: "" }, [f.message], f.ctx, {
        assertSourceCurrent() { assert.ok(source); }, assertRecipientCurrent,
        reportCompleted() { reports++; source = false; f.revoke(); return true; },
      })!;
      assert.equal(await dispatch(), true); assert.equal(await dispatch(), false);
      if (boundary !== "render-loss") await entered.promise;
      held.resolve(); await new Promise<void>(resolve => setImmediate(resolve)); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(requests, boundary === "render-loss" ? 0 : 1); assert.equal(owned, boundary === "current" ? 1 : 0);
      assert.equal(reports, 1); assert.deepEqual(f.effects, []);
      assert.equal(f.diagnostics.length, boundary === "current" ? 0 : 1);
      if (boundary !== "current") assert.match(f.diagnostics[0]!, /^confirmation-render:/);
    } finally {
      held.resolve(); globalThis.fetch = originalFetch; resetTransportReplyDedup();
      if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
    }
  });
}

}

test("Selected bare name requires a single dialog leaf and its publication port before admission", () => {
  const f = createFencedCommandTargetFixture();
  const admission = { assertSourceCurrent() { assert.fail("No source"); }, assertRecipientCurrent() { assert.fail("No recipient"); }, reportCompleted() { assert.fail("No report"); } };
  const command = { name: "name", args: "" };
  assert.equal(createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameDialogCommand(command, [f.message], f.ctx, admission), undefined);
  f.deps.openThreadNameDialog = async () => undefined;
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps);
  for (const name of ["help", "status", "extension"]) assert.equal(handler.prepareSelectedNameDialogCommand({ ...command, name }, [f.message], f.ctx, admission), undefined);
  assert.equal(handler.prepareSelectedNameDialogCommand({ ...command, args: "Navigator" }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]]) assert.equal(handler.prepareSelectedNameDialogCommand(command, messages, f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const mode of ["current", "void-result", "owner-throw", "source-entry", "recipient-entry", "source-result", "recipient-result",
  "publication-loss", "publication-source-loss", "publication-final-observation", "report-refused", "report-lost", "captured"] as const) {
  test(`Selected bare name completes only the current exact dialog publication (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), delivery = Promise.withResolvers<void>();
    let source = mode !== "source-entry", recipient = mode !== "recipient-entry", reports = 0, opens = 0, proofs = 0;
    const assertRecipientCurrent = () => {
      if (!recipient) throw new Error("Recipient revoked");
      if (mode === "publication-final-observation" && proofs > 0) publicationCurrent = false;
    };
    let publicationCurrent = true;
    const admission = { assertSourceCurrent() { if (!source) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() { reports++; source = false; f.revoke(); if (mode === "report-lost") throw new Error("Report lost"); return mode !== "report-refused"; } };
    f.deps.openThreadNameDialog = async (message, ctx, options) => {
      assert.deepEqual(message, { chat: { id: 7, type: "private" }, message_id: 11, message_thread_id: 41 });
      assert.equal(ctx, f.ctx); assert.equal(options?.assertRecipientCurrent, assertRecipientCurrent);
      assert.equal(typeof options?.assertSemanticCurrent, "function"); options?.assertSemanticCurrent(); opens++;
      await delivery.promise; options?.assertRecipientCurrent();
      if (mode === "owner-throw") throw new Error("Owner lost");
      if (mode === "void-result") return undefined;
      return { assertPublished() { proofs++; if (mode === "publication-loss" || !publicationCurrent) throw new Error("Publication lost"); if (mode === "publication-source-loss") source = false; } };
    };
    const command = { name: "name", args: "  " };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameDialogCommand(command, [f.message], f.ctx, admission)!;
    if (mode === "captured") {
      command.args = "Changed"; f.message.message_id = 99; f.message.message_thread_id = 99;
      f.deps.openThreadNameDialog = async () => assert.fail("No replaced owner");
      admission.reportCompleted = () => assert.fail("No replaced report");
    }
    const result = dispatch(), success = mode === "current" || mode === "captured";
    const observed = success ? result.then(value => assert.equal(value, true)) : assert.rejects(result, /revoked|lost|refused|publication/i);
    assert.equal(reports, 0, "Held delivery is not publication completion");
    if (mode === "source-result") source = false;
    if (mode === "recipient-result") recipient = false;
    delivery.resolve(); await observed;
    assert.equal(opens, mode.endsWith("entry") ? 0 : 1);
    assert.equal(reports, success || mode.startsWith("report-") ? 1 : 0);
    if (success) assert.ok(proofs > 0);
    if (!mode.endsWith("entry")) assert.equal(await dispatch(), false, "Issued dialog/report cannot repeat");
    assert.deepEqual(f.effects, [], "Dialog completion cannot borrow menu/prompt/queue semantics");
  });
}

test("Selected explicit name refuses dialogs, groups, other leaves and missing mutation ports before admission", () => {
  const f = createFencedCommandTargetFixture();
  const admission = { assertSourceCurrent() { assert.fail("No source"); }, assertRecipientCurrent() { assert.fail("No recipient"); }, reportCompleted() { assert.fail("No report"); } };
  f.deps.renameCurrentThread = async () => ({ ok: true });
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps), command = { name: "name", args: "Navigator" };
  for (const name of ["help", "status", "continue", "extension"]) assert.equal(handler.prepareSelectedNameCommand({ ...command, name }, [f.message], f.ctx, admission), undefined);
  for (const args of ["", "   "]) assert.equal(handler.prepareSelectedNameCommand({ ...command, args }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]]) assert.equal(handler.prepareSelectedNameCommand(command, messages, f.ctx, admission), undefined);
  assert.equal(createTelegramCommandHandlerTargetRuntime({ ...f.deps, renameCurrentThread: undefined }).prepareSelectedNameCommand(command, [f.message], f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const mode of ["current", "failed-result", "source-entry", "recipient-entry", "source-result", "recipient-result", "owner-throw", "report-refused", "report-lost", "report-recipient-loss", "reply-loss", "captured"] as const) {
  test(`Selected explicit name completes the exact owner result before independent reply (rename/${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), owner = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
    let source = mode !== "source-entry", recipient = mode !== "recipient-entry", reports = 0, mutations = 0, sends = 0;
    const assertRecipientCurrent = () => { if (!recipient) throw new Error("Recipient revoked"); };
    const effect = async (target: { chatId: number; threadId?: number }, options?: { assertAuthority?: () => void }) => {
      options?.assertAuthority?.();
      assert.deepEqual(target, { chatId: 7, threadId: 41, replyToMessageId: 11 });
      assert.equal(typeof options?.assertAuthority, "function", "Mutation must receive exact semantic authority");
      mutations++; target.threadId = 99;
      await owner.promise;
      options?.assertAuthority?.();
      if (mode === "owner-throw") throw new Error("Owner result lost");
      return mode === "failed-result" ? { ok: false, message: "Not saved" } : { ok: true, threadName: "Confirmed" };
    };
    f.deps.renameCurrentThread = async (target, name, options) => { assert.equal(name, "T"); return effect(target, options); };
    f.deps.sendTextReply = async (chat, anchor, text, options) => {
      assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 11, 41]);
      assert.equal(options?.assertAuthority, undefined);
      assert.equal(options?.assertLocalAuthority, assertRecipientCurrent);
      assert.equal(options?.parseMode, "HTML");
      assert.equal(text, mode === "failed-result" ? "<b>⚠️ Not saved</b>" : "<b>✅ Thread display name saved as <i>Confirmed</i>.</b>");
      assert.equal(reports, 1); sends++;
      await reply.promise; options.assertLocalAuthority();
    };
    const admission = {
      assertSourceCurrent() { if (!source) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() {
        reports++; source = false; f.revoke();
        if (mode === "report-lost") throw new Error("Report lost");
        if (mode === "report-recipient-loss") recipient = false;
        return mode !== "report-refused";
      },
    };
    const command = { name: "name", args: " T " };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameCommand(command, [f.message], f.ctx, admission)!;
    if (mode === "captured") {
      command.args = "Changed"; f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99;
      f.deps.renameCurrentThread = async () => assert.fail("No replaced rename");
      f.deps.sendTextReply = async () => assert.fail("No replaced reply");
      admission.reportCompleted = () => assert.fail("No replaced report");
    }
    const result = dispatch();
    const success = ["current", "failed-result", "captured"].includes(mode);
    const observed = success ? result.then(value => assert.equal(value, true)) : assert.rejects(result, /revoked|lost|refused/);
    assert.equal(reports, 0, "Held mutation is not semantic completion");
    if (mode === "source-result") source = false;
    if (mode === "recipient-result") recipient = false;
    owner.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
    const completed = !["source-entry", "recipient-entry", "source-result", "recipient-result", "owner-throw"].includes(mode);
    assert.equal(reports, completed ? 1 : 0);
    assert.equal(mutations, ["source-entry", "recipient-entry"].includes(mode) ? 0 : 1);
    assert.equal(sends, success || mode === "reply-loss" ? 1 : 0);
    if (mode === "reply-loss") { recipient = false; admission.assertRecipientCurrent = () => {}; }
    reply.resolve(); await observed;
    if (!["source-entry", "recipient-entry"].includes(mode)) assert.equal(await dispatch(), false, "Issued owner/report/reply cannot repeat");
    assert.deepEqual(f.effects, [], "Naming cannot touch queue/abort/fold/dispatch semantics");
  });
}

for (const mode of ["invalid", "validation-loss", "format-loss"] as const) {
  test(`Selected explicit name fences validation and result formatting (${mode})`, async () => {
    const f = createFencedCommandTargetFixture();
    let source = true, reports = 0, mutations = 0, sends = 0;
    f.deps.validateThreadName = () => { if (mode === "validation-loss") source = false; return mode === "invalid" ? "Invalid Telegram Thread display name: printable ASCII required" : undefined; };
    f.deps.renameCurrentThread = async (_target, _name, options) => {
      options?.assertAuthority?.(); mutations++;
      return { ok: true, get threadName() { if (mode === "format-loss") source = false; return "Confirmed"; } };
    };
    f.deps.sendTextReply = async (_chat, _anchor, text, options) => {
      sends++; assert.match(text, /Printable ASCII/);
      assert.equal(options?.assertAuthority, undefined);
      assert.equal(typeof options?.assertLocalAuthority, "function");
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameCommand({ name: "name", args: "bad" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!source) throw new Error("Source revoked"); }, assertRecipientCurrent() {}, reportCompleted() { reports++; source = false; f.revoke(); return true; },
    })!;
    if (mode === "invalid") assert.equal(await dispatch(), true); else await assert.rejects(dispatch(), /revoked/);
    assert.deepEqual([reports, mutations, sends], mode === "invalid" ? [1, 0, 1] : mode === "validation-loss" ? [0, 0, 0] : [0, 1, 0]);
    assert.equal(await dispatch(), false);
  });
}

for (const boundary of ["mutation", "completion"] as const) {
  test(`Selected explicit name refuses source loss inside recipient observation before ${boundary}`, async () => {
    const f = createFencedCommandTargetFixture();
    let source = true, effectDone = false, issuing = false, resultChecks = 0, mutations = 0, reports = 0;
    f.deps.renameCurrentThread = async (_target, _name, options) => {
      issuing = true; options?.assertAuthority?.(); issuing = false;
      mutations++; effectDone = true; return { ok: true };
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameCommand({ name: "name", args: "Navigator" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!source) throw new Error("Source revoked"); },
      assertRecipientCurrent() { if (boundary === "mutation" && issuing || boundary === "completion" && effectDone && ++resultChecks === 2) source = false; },
      reportCompleted() { reports++; return true; },
    })!;
    await assert.rejects(dispatch(), /revoked/);
    assert.deepEqual([mutations, reports], boundary === "mutation" ? [0, 0] : [1, 0]);
    assert.deepEqual(f.effects, []);
  });
}

for (const mode of ["current", "mutation-response-loss", "reply-response-loss"] as const) {
  test(`Selected explicit name composes captured binding/rendered/direct ports (rename/${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), originalFetch = globalThis.fetch, networkFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY; resetTransportReplyDedup();
    const held = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    let source = true, recipient = true, reports = 0, publications = 0;
    const requests: Record<string, unknown>[] = [], ownership: number[] = [];
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)); requests.push(body);
      if (body.name && mode === "mutation-response-loss" || !body.name && requests.length === 2) {
        entered.resolve(); await held.promise;
      }
      return new Response(JSON.stringify({ ok: true, result: body.name ? true : { message_id: requests.length } }));
    };
    try {
      const api = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
      const mutation = async (target: { chatId: number; threadId?: number }, options?: { assertAuthority?: () => void }) => {
        await api.call("editForumTopic", { chat_id: target.chatId, message_thread_id: target.threadId, name: "Confirmed" }, options);
        options?.assertAuthority?.(); publications++; return { ok: true, threadName: "Confirmed" };
      };
      const rename = createTelegramThreadDisplayNameRenameBinding();
      rename.bind((target, name, options) => { assert.equal(name, "T"); return mutation(target, options); });
      f.deps.renameCurrentThread = rename.rename;
      const rendered = createTelegramRenderedMessageDeliveryRuntime<unknown>({
        renderTelegramMessage: () => [{ text: "name-first" }, { text: "name-tail" }], sendMessage: api.sendMessage,
        editMessage: api.editMessageText, sendRichMessage: api.sendRichMessage, recordOwnership({ messageId }) { ownership.push(messageId); },
      });
      f.deps.sendTextReply = rendered.sendTextReply;
      const admission = {
        assertSourceCurrent() { if (!source) throw new Error("Source revoked"); },
        assertRecipientCurrent() { if (!recipient) throw new Error("Recipient revoked"); },
        reportCompleted() { reports++; source = false; f.revoke(); return true; },
      };
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedNameCommand({ name: "name", args: "T" }, [f.message], f.ctx, admission)!;
      const result = dispatch();
      const observed = mode === "current" ? result.then(value => assert.equal(value, true)) : assert.rejects(result, /authority is unavailable/);
      await entered.promise;
      assert.deepEqual([reports, publications], mode === "mutation-response-loss" ? [0, 0] : [1, 1]);
      if (mode === "mutation-response-loss") source = false;
      if (mode === "reply-response-loss") { recipient = false; admission.assertRecipientCurrent = () => {}; }
      held.resolve(); await observed;
      assert.equal(await dispatch(), false);
      assert.equal(requests.length, mode === "current" ? 3 : mode === "mutation-response-loss" ? 1 : 2);
      assert.equal(ownership.length, mode === "current" ? 2 : 0);
      assert.ok(requests.every(body => body.chat_id === 7 && body.message_thread_id === 41 && !("assertAuthority" in body)));
      if (mode !== "mutation-response-loss") assert.deepEqual(requests[1]?.reply_parameters, { message_id: 11, allow_sending_without_reply: true });
      assert.deepEqual(f.effects, []);
    } finally {
      held.resolve(); globalThis.fetch = originalFetch;
      if (networkFamily === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = networkFamily;
    }
  });
}

test("Selected start refuses non-owner first contact, groups and other commands without source admission", () => {
  const f = createFencedCommandTargetFixture();
  const admission = { assertSourceCurrent() { assert.fail("No source"); }, assertRecipientCurrent() { assert.fail("No recipient"); }, reportCompleted() { assert.fail("No completion"); } };
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps), start = { name: "start", args: "" };
  for (const name of ["status", "help", "stop", "continue", "new", "extension", "template"])
    assert.equal(handler.prepareSelectedStartCommand({ name, args: "" }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]]) assert.equal(handler.prepareSelectedStartCommand(start, messages, f.ctx, admission), undefined);
  for (const message of [{ ...f.message, from: undefined }, { ...f.message, from: { id: 8, is_bot: false } },
    { ...f.message, from: { id: 7, is_bot: true } }, { ...f.message, chat: { id: 7, type: "group" } }])
    assert.equal(handler.prepareSelectedStartCommand(start, [message as typeof f.message], f.ctx, admission), undefined);
  assert.equal(createTelegramCommandHandlerTargetRuntime({ ...f.deps, getAllowedUserId: () => undefined }).prepareSelectedStartCommand(start, [f.message], f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const mode of ["plain", "bootstrap-notice", "bootstrap-empty", "captured"] as const) {
  test(`Selected start completes authenticated semantics before detached bootstrap/menu/sync (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<string | undefined>();
    let sourceCurrent = true, reports = 0, checks = 0;
    const assertRecipientCurrent = () => { checks++; };
    if (mode !== "plain") f.deps.handleForumBootstrap = async (message, ctx, options) => {
      assert.deepEqual([message.chat.id, message.message_id, message.message_thread_id, ctx], [7, 11, 41, f.ctx]);
      assert.equal(options?.assertAuthority, assertRecipientCurrent);
      assert.equal(Reflect.get(message, "pi_telegram_source_update_id"), undefined);
      assert.equal(reportTelegramUpdateCompleted(message), false, "Detached bootstrap cannot consume the source");
      f.effects.push("bootstrap"); await held.promise; options?.assertAuthority?.(); return held.promise;
    };
    f.deps.showStatus = async (chat, anchor, ctx, thread, options) => {
      assert.deepEqual([chat, anchor, ctx, thread], [7, 11, f.ctx, 41]);
      assert.equal(options?.assertAuthority, assertRecipientCurrent); f.effects.push("status");
    };
    f.deps.setMyCommands = async (_commands, options) => {
      assert.equal(options?.assertAuthority, assertRecipientCurrent); f.effects.push("bot-sync");
    };
    const bound = bindTelegramUpdateAdmissionSource({ update_id: 1, message: f.message }, outcome => { assert.equal(outcome.kind, "complete"); });
    Object.assign(f.message, bound.message);
    const admission = { assertSourceCurrent() { assert.ok(sourceCurrent); }, assertRecipientCurrent,
      reportCompleted() { reports++; sourceCurrent = false; f.revoke(); return reportTelegramUpdateCompleted(f.message); } };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedStartCommand({ name: "start", args: "deep-link" }, [f.message], f.ctx, admission)!;
    if (mode === "captured") {
      f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99; f.message.from.id = 99;
      f.deps.showStatus = async () => assert.fail("No replaced menu");
      f.deps.handleForumBootstrap = async () => assert.fail("No replaced bootstrap");
      f.deps.setMyCommands = async () => assert.fail("No replaced sync");
      admission.reportCompleted = () => assert.fail("No replaced report");
    }
    assert.equal(await dispatch(), true); assert.equal(reports, 1);
    assert.equal(await dispatch(), false);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, mode === "plain" ? ["status", "bot-sync"] : ["bootstrap", "bot-sync"]);
    held.resolve(mode === "bootstrap-empty" ? undefined : "Forum ready");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, mode === "plain" ? ["status", "bot-sync"] : ["bootstrap", "bot-sync", ...(mode === "bootstrap-empty" ? [] : ["reply"]), "status"]);
    assert.equal(reports, 1); assert.ok(checks > 1); assert.deepEqual(f.diagnostics, []);
  });
}

for (const mode of ["source-before", "recipient-before", "owner-changed", "report-refused", "report-lost",
  "report-recipient-loss", "context-replaced", "bootstrap-loss", "bootstrap-failed", "reply-loss", "sync-loss"] as const) {
  test(`Selected start fences semantic and detached uncertainty without warm replay (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<string | undefined>();
    let sourceCurrent = mode !== "source-before", recipientCurrent = mode !== "recipient-before", reports = 0;
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient revoked"); };
    if (["bootstrap-loss", "bootstrap-failed", "reply-loss"].includes(mode)) f.deps.handleForumBootstrap = async (_message, _ctx, options) => {
      f.effects.push("bootstrap"); await held.promise;
      options?.assertAuthority?.();
      if (mode === "bootstrap-failed") throw new Error("Bootstrap result lost");
      return "Forum ready";
    };
    if (mode === "reply-loss") f.deps.sendTextReply = async (_chat, _anchor, _text, options) => {
      f.effects.push("reply"); recipientCurrent = false; options?.assertAuthority?.();
    };
    if (mode === "sync-loss") f.deps.setMyCommands = async (_commands, options) => {
      f.effects.push("bot-sync"); await held.promise; options?.assertAuthority?.();
    };
    const admission = { assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() {
        reports++; sourceCurrent = false; f.revoke();
        if (mode === "report-lost") throw new Error("Completion result lost");
        if (mode === "report-recipient-loss") recipientCurrent = false;
        return mode !== "report-refused";
      } };
    let owner = 7;
    f.deps.getAllowedUserId = () => owner;
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedStartCommand({ name: "start", args: "" }, [f.message], f.ctx, admission)!;
    if (mode === "owner-changed") owner = 8;
    const result = dispatch();
    if (mode === "context-replaced") f.replaceContext();
    if (["source-before", "recipient-before", "owner-changed", "report-lost", "report-recipient-loss"].includes(mode))
      await assert.rejects(result, /revoked|unavailable|lost/);
    else assert.equal(await result, mode !== "report-refused");
    await new Promise<void>(resolve => setImmediate(resolve));
    if (mode === "bootstrap-loss" || mode === "sync-loss") recipientCurrent = false;
    admission.assertRecipientCurrent = () => {};
    held.resolve("Forum ready"); await new Promise<void>(resolve => setImmediate(resolve));
    const effects = mode.startsWith("bootstrap") ? ["bootstrap", "bot-sync"] : mode === "reply-loss" ? ["bootstrap", "bot-sync", "reply"]
      : mode === "sync-loss" ? ["status", "bot-sync"] : [];
    assert.deepEqual(f.effects, effects);
    assert.equal(reports, ["source-before", "recipient-before", "owner-changed"].includes(mode) ? 0 : 1);
    if (!["source-before", "recipient-before", "owner-changed"].includes(mode)) assert.equal(await dispatch(), false);
    assert.equal(f.diagnostics.length, ["bootstrap-loss", "bootstrap-failed", "reply-loss", "sync-loss"].includes(mode) ? 1 : 0);
  });
}

test("Selected help refuses other command leaves, groups and unauthenticated private sources", () => {
  const f = createFencedCommandTargetFixture();
  const admission = { assertSourceCurrent() { assert.fail("No source admission"); }, assertRecipientCurrent() { assert.fail("No recipient"); }, reportCompleted() { assert.fail("No completion"); } };
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps), help = { name: "help", args: "" };
  for (const name of ["start", "status", "stop", "continue", "compact", "new", "name", "extension", "template"])
    assert.equal(handler.prepareSelectedHelpCommand({ name, args: "" }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]]) assert.equal(handler.prepareSelectedHelpCommand(help, messages, f.ctx, admission), undefined);
  for (const message of [{ ...f.message, from: undefined }, { ...f.message, from: { id: 8, is_bot: false } },
    { ...f.message, from: { id: 7, is_bot: true } }, { ...f.message, chat: { id: 7, type: "group" } }])
    assert.equal(handler.prepareSelectedHelpCommand(help, [message as typeof f.message], f.ctx, admission), undefined);
  assert.equal(createTelegramCommandHandlerTargetRuntime({ ...f.deps, getAllowedUserId: () => undefined }).prepareSelectedHelpCommand(help, [f.message], f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const mode of ["current", "captured", "source-before", "recipient-before", "owner-before",
  "report-refused", "report-lost", "report-recipient-loss", "context-replaced"] as const) {
  test(`Selected help completes only authenticated semantics and never runs start bootstrap (${mode})`, async () => {
    const f = createFencedCommandTargetFixture();
    let sourceCurrent = mode !== "source-before", recipientCurrent = mode !== "recipient-before", owner: number | undefined = 7, reports = 0;
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient revoked"); };
    f.deps.getAllowedUserId = () => owner;
    f.deps.handleForumBootstrap = async () => assert.fail("Help must not issue start-only bootstrap");
    f.deps.showStatus = async (chat, anchor, ctx, thread, options) => {
      assert.deepEqual([chat, anchor, ctx, thread], [7, 11, f.ctx, 41]);
      assert.equal(options?.assertAuthority, assertRecipientCurrent); f.effects.push("status");
    };
    f.deps.setMyCommands = async (_commands, options) => {
      assert.equal(options?.assertAuthority, assertRecipientCurrent); f.effects.push("bot-sync");
    };
    const admission = { assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() {
        reports++; sourceCurrent = false; f.revoke();
        if (mode === "report-lost") throw new Error("Completion result lost");
        if (mode === "report-recipient-loss") recipientCurrent = false;
        return mode !== "report-refused";
      } };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedHelpCommand({ name: "help", args: "ignored" }, [f.message], f.ctx, admission)!;
    if (mode === "owner-before") owner = undefined;
    if (mode === "captured") {
      f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99; f.message.from.id = 99;
      f.deps.showStatus = async () => assert.fail("No replaced menu adapter");
      f.deps.setMyCommands = async () => assert.fail("No replaced sync adapter");
      admission.reportCompleted = () => assert.fail("No replaced completion");
    }
    const result = dispatch();
    if (mode === "context-replaced") f.replaceContext();
    if (["source-before", "recipient-before", "owner-before", "report-lost", "report-recipient-loss"].includes(mode))
      await assert.rejects(result, /revoked|unavailable|lost/);
    else assert.equal(await result, mode !== "report-refused");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reports, ["source-before", "recipient-before", "owner-before"].includes(mode) ? 0 : 1);
    assert.deepEqual(f.effects, mode === "current" || mode === "captured" ? ["status", "bot-sync"] : []);
    if (!["source-before", "recipient-before", "owner-before"].includes(mode)) assert.equal(await dispatch(), false);
    assert.deepEqual(f.diagnostics, []);
  });
}

for (const command of ["start", "help"] as const) {
for (const mode of ["current", "response-loss", "held-loss"] as const) {
  test(`Selected ${command} detaches actual BotFather registrar/bus/direct/client sync (${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
    const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    let current = true, reports = 0;
    const requests: unknown[] = [], assertRecipientCurrent = () => { if (!current) throw new Error("Recipient revoked"); };
    globalThis.fetch = async (input, init) => {
      assert.ok(String(input).endsWith("/setMyCommands")); requests.push(JSON.parse(String(init?.body)));
      assert.equal(reports, 1, "HTTP cannot delay selected command completion");
      await held.promise;
      if (mode === "response-loss") current = false;
      return new Response(JSON.stringify({ ok: true, result: true }));
    };
    const direct = createDefaultTelegramBridgeApiRuntime({ getBotToken: () => "123:fixture", recordRuntimeEvent() {} });
    const bus = createTelegramBusAwareApiRuntime({ directRuntime: direct, ownsDirect: () => true,
      callFollowerApi: async () => assert.fail("No guarded follower IPC") });
    f.deps.setMyCommands = bus.setMyCommands;
    try {
      const handler = createTelegramCommandHandlerTargetRuntime(f.deps);
      const dispatch = handler[command === "start" ? "prepareSelectedStartCommand" : "prepareSelectedHelpCommand"]({ name: command, args: "" }, [f.message], f.ctx, {
        assertSourceCurrent() {}, assertRecipientCurrent, reportCompleted() { reports++; f.revoke(); return true; },
      })!;
      assert.equal(await dispatch(), true); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(reports, 1); assert.deepEqual(f.effects, ["status"]);
      assert.deepEqual(requests, [{ commands: TELEGRAM_BOT_COMMANDS }]);
      if (mode === "held-loss") current = false;
      held.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(await dispatch(), false); assert.equal(requests.length, 1);
      assert.equal(f.diagnostics.length, mode === "current" ? 0 : 1);
      if (mode !== "current") assert.ok(f.diagnostics[0]?.startsWith("bot-command-sync:"));
    } finally {
      held.resolve(); globalThis.fetch = originalFetch;
      if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    }
  });
}

for (const mode of ["current", "state-await", "response"] as const) {
  test(`Selected ${command} composes actual main menu/rendered/direct recipient boundaries (${mode})`, async () => {
    const f = createSelectedMenuAdapterFixture(mode);
    try {
      const handler = createTelegramCommandHandlerTargetRuntime(f.deps);
      const dispatch = handler[command === "start" ? "prepareSelectedStartCommand" : "prepareSelectedHelpCommand"]({ name: command, args: "" }, [f.message], f.ctx, f.admission)!;
      assert.equal(await dispatch(), true); assert.equal(await dispatch(), false);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (mode === "state-await") { f.revokeRecipient(); f.release(); await new Promise<void>(resolve => setImmediate(resolve)); }
      assert.deepEqual(f.counts(), { completions: 1, stored: mode === "current" ? 1 : 0 });
      assert.equal(f.requests.length, mode === "current" ? 2 : mode === "response" ? 1 : 0);
      assert.equal(f.ownership.length, mode === "current" ? 2 : 0);
      assert.ok(f.requests.every(body => body.chat_id === 7 && body.message_thread_id === 41 && !("assertAuthority" in body)));
      assert.deepEqual(f.effects, ["bot-sync"]);
      assert.equal(f.diagnostics.length, mode === "current" ? 0 : mode === "response" ? 2 : 1);
      if (mode === "response") assert.ok(f.diagnostics.some(value => value.startsWith("bot-command-sync:")));
    } finally { f.release(); f.restore(); }
  });
}

}

for (const branch of ["idle-empty", "idle-cleared", "busy-empty", "busy-cleared"] as const) {
  for (const mode of ["current", "captured", "report-refused", "report-lost"] as const) {
    test(`Selected stop completes queue/abort semantics before guarded reply (${branch}, ${mode})`, async () => {
      const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
      let sourceCurrent = true, reports = 0, sends = 0;
      const busy = branch.startsWith("busy"), cleared = branch.endsWith("cleared") ? 2 : 0;
      const assertRecipientCurrent = () => {};
      f.deps.hasAbortHandler = () => busy;
      f.deps.cancelNextTransitionAnnouncements = () => { f.effects.push("cancel-next"); };
      f.deps.clearQueuedTelegramItems = ctx => { assert.equal(ctx, f.ctx); f.effects.push("clear-queue"); return cleared; };
      f.deps.setFoldQueuedPromptsIntoHistory = fold => { assert.equal(fold, false); f.effects.push("fold:false"); };
      f.deps.sendTextReply = async (chat, anchor, text, options) => {
        assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 11, 41]);
        assert.equal(options?.assertAuthority, assertRecipientCurrent);
        assert.equal(text, `<b>${busy ? "⏹️ Aborted current turn." : "💤 No active turn."}${cleared ? " Cleared 2 queued turns." : ""}</b>`);
        assert.equal(reports, 1); sends++; await held.promise;
      };
      const admission = {
        assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
        reportCompleted() {
          reports++; f.effects.push("complete"); sourceCurrent = false; f.revoke();
          if (mode === "report-lost") throw new Error("Completion lost");
          return mode !== "report-refused";
        },
      };
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "stop", args: "retained" }, [f.message], f.ctx, admission)!;
      if (mode === "captured") {
        f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99;
        f.deps.clearQueuedTelegramItems = () => assert.fail("Cannot borrow replaced discard port");
        f.deps.cancelNextTransitionAnnouncements = () => assert.fail("Cannot borrow replaced notice port");
        f.deps.abortCurrentTurn = () => assert.fail("Cannot borrow replaced abort port");
        f.deps.sendTextReply = async () => assert.fail("Cannot borrow replaced reply port");
        admission.reportCompleted = () => assert.fail("Cannot borrow replaced completion");
      }
      const result = dispatch(), rejected = mode === "report-refused" || mode === "report-lost";
      const observed = rejected ? assert.rejects(result, /refused|lost/) : result.then(value => assert.equal(value, true));
      assert.equal(reports, 1, "Completion does not wait for reply delivery");
      assert.equal(sends, rejected ? 0 : 1);
      assert.deepEqual(f.effects, ["clear-model", "cancel-next", "clear-queue", "fold:false",
        ...(busy ? ["abort", "update"] : cleared ? ["update"] : []), "complete"]);
      assert.equal(await dispatch(), false, "Issued discard, abort, completion and reply never repeat");
      held.resolve(); await observed;
    });
  }
}

for (const loss of ["source-before", "recipient-before", "clear-model", "cancel-next", "clear-queue", "discard-throw", "fold:false",
  "abort", "abort-throw", "update", "report-recipient", "reply", "reply-failed"] as const) {
  test(`Selected stop fences later semantics and cannot replay uncertain disposal (${loss})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
    let sourceCurrent = loss !== "source-before", recipientCurrent = loss !== "recipient-before", reports = 0, sends = 0;
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient revoked"); };
    const effect = (name: string) => {
      f.effects.push(name);
      if (loss === name) { if (name === "clear-queue") sourceCurrent = false; else recipientCurrent = false; }
      if (loss === "discard-throw" && name === "clear-queue" || loss === "abort-throw" && name === "abort") throw new Error("Effect lost");
    };
    f.deps.clearPendingModelSwitch = () => effect("clear-model");
    f.deps.cancelNextTransitionAnnouncements = () => effect("cancel-next");
    f.deps.clearQueuedTelegramItems = () => { effect("clear-queue"); return 2; };
    f.deps.setFoldQueuedPromptsIntoHistory = fold => effect(`fold:${fold}`);
    f.deps.abortCurrentTurn = () => effect("abort");
    f.deps.updateStatus = () => effect("update");
    f.deps.sendTextReply = async (_chat, _anchor, _text, options) => {
      sends++; await held.promise;
      if (loss === "reply-failed") throw new Error("Reply lost");
      options?.assertAuthority?.();
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "stop", args: "" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() { reports++; sourceCurrent = false; f.revoke(); if (loss === "report-recipient") recipientCurrent = false; return true; },
    })!;
    const result = dispatch(), observed = assert.rejects(result, /revoked|lost/);
    if (loss === "reply") recipientCurrent = false;
    const expected = ["clear-model", "cancel-next", "clear-queue", "fold:false", "abort", "update"];
    assert.deepEqual(f.effects, loss.endsWith("before") ? [] : ["report-recipient", "reply", "reply-failed"].includes(loss) ? expected
      : expected.slice(0, expected.indexOf(loss === "discard-throw" ? "clear-queue" : loss === "abort-throw" ? "abort" : loss) + 1));
    assert.equal(reports, ["report-recipient", "reply", "reply-failed"].includes(loss) ? 1 : 0);
    assert.equal(sends, ["reply", "reply-failed"].includes(loss) ? 1 : 0);
    held.resolve(); await observed;
    if (!loss.endsWith("before")) assert.equal(await dispatch(), false);
  });
}

for (const surface of ["selected", "held"] as const) for (const mode of ["current", "missing", "refused", "lost", "partial", "authority-after-discard"] as const) {
  test(`Selected stop uses actual queue binding discard acknowledgement before completion (${surface}, ${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), store = Queue.createTelegramQueueStore<typeof f.ctx>();
    const active = Queue.createTelegramActiveTurnStore(), held = Promise.withResolvers<void>(), events: string[] = [];
    const turn = (id: number): Queue.PendingTelegramTurn => ({ kind: "prompt", chatId: 7, target: { chatId: 7, threadId: id },
      replyToMessageId: id, queueOrder: id, queueLane: "default", laneOrder: id, statusSummary: "waiting",
      admissionReceipts: [{ queueKind: "prompt", receiptId: `receipt-${id}`, sourceUpdateIds: [id, id + 1] }],
      sourceMessageIds: [id, id + 1], queuedAttachments: [], content: [{ type: "text", text: "waiting" }], historyText: "waiting" });
    const waiting = turn(60), control: Queue.PendingTelegramControlItem<typeof f.ctx> = { kind: "control", controlType: "status", chatId: 7,
      target: { chatId: 7, threadId: 61 }, replyToMessageId: 61, queueOrder: 61, queueLane: "control", laneOrder: 61, statusSummary: "control",
      admissionReceipts: [{ queueKind: "control", receiptId: "receipt-62", sourceUpdateIds: [62] }], execute: async () => assert.fail("No control execution") };
    active.set(turn(50)); active.markNextAbortAnnouncement();
    store.setQueuedItems([waiting, control]);
    const deferred = Queue.createTelegramDeferredQueueDispatchRuntime<typeof f.ctx>(); deferred.bind(f.ctx);
    let current = true, reports = 0, discards = 0, blocked = true, modelSends = 0;
    const runtime = createTelegramQueueBindingRuntime({
      store, queue: { allocateItemOrder: () => 1 }, lifecycle: { isCompactionInProgress: () => blocked, hasDispatchPending: () => blocked },
      activeTurn: active, deferredDispatch: deferred, transportStamp: { isActive: () => true },
      admission: { hasPendingQueueMutationForItem: () => false, getSettlement: () => mode === "missing" ? undefined : {
        isItemReady: item => (item.admissionReceipts?.length ?? 0) === 0, onControlSettled() {}, onItemsDiscarded(items, ctx) {
          assert.equal(ctx, f.ctx); assert.deepEqual(items, [waiting, control]);
          assert.deepEqual(items.flatMap(item => item.admissionReceipts!.flatMap(receipt => receipt.sourceUpdateIds)), [60, 61, 62]);
          discards++; events.push("discard");
          if (mode === "lost") throw new Error("Discard ACK lost");
          if (mode === "partial") events.push("prefix-only");
          if (mode === "authority-after-discard") current = false;
          return mode === "current" || mode === "authority-after-discard";
        },
      } },
      promptDispatch: { startTypingLoop() {}, onPromptDispatchStart() {}, onPromptDispatchFailure: () => assert.fail("No dispatch failure") },
      isIdle: () => !blocked, hasPendingMessages: () => blocked, updateStatus: () => events.push("queue-status"),
      sendTextReply: async () => assert.fail("Superseded queue notice cannot return"), sendUserMessage: () => { modelSends++; },
    });
    runtime.requestNextDispatchAnnouncement();
    f.deps.cancelNextTransitionAnnouncements = () => { active.clearNextAbortAnnouncement(); runtime.cancelNextDispatchAnnouncement(); events.push("cancel-next"); };
    f.deps.clearQueuedTelegramItems = runtime.mutation.clear;
    f.deps.abortCurrentTurn = () => events.push("abort");
    f.deps.sendTextReply = async () => { events.push("reply"); await held.promise; };
    const admission = {
      assertSourceCurrent() {}, assertRecipientCurrent() { if (!current) throw new Error("Recipient revoked"); },
      reportCompleted() { reports++; events.push("complete"); f.revoke(); return true; },
    };
    await withControlCommandSurface(surface, f, "stop", admission, async (dispatch, waitForExecution) => {
      const result = dispatch(), observed = mode === "current" ? result.then(value => assert.equal(value, true)) : assert.rejects(result, /durably|lost|revoked/);
      await waitForExecution();
      assert.equal(reports, mode === "current" ? 1 : 0);
      assert.equal(discards, mode === "missing" ? 0 : 1);
      assert.deepEqual(store.getQueuedItems(), ["current", "authority-after-discard"].includes(mode) ? [] : [waiting, control]);
      assert.deepEqual(waiting.target, { chatId: 7, threadId: 60 });
      assert.deepEqual(active.get()?.target, { chatId: 7, threadId: 50 }, "Stop does not redirect or erase active work");
      assert.equal(active.get()?.announceNextAbortOnEnd, undefined);
      assert.ok(!events.includes("abort") || mode === "current", "Unconfirmed queued disposal cannot borrow abort/completion proof");
      assert.equal(await dispatch(), false);
      held.resolve(); await observed;
      assert.deepEqual(events, ["cancel-next", ...(mode === "missing" ? [] : ["discard"]), ...(mode === "partial" ? ["prefix-only"] : []),
        ...(["current", "authority-after-discard"].includes(mode) ? ["queue-status"] : []), ...(mode === "current" ? ["abort", "complete", "reply"] : [])]);
      assert.equal(modelSends, 0);
      if (mode === "current") {
        const fresh = { ...turn(70), admissionReceipts: [] };
        store.setQueuedItems([fresh]); blocked = false;
        await Queue.handleTelegramAgentEndRuntime({
          turn: active.get(), assistant: { stopReason: "aborted" }, foldQueuedPromptsIntoHistory: false,
          resetRuntimeState: active.clear, updateStatus() {}, dispatchNextQueuedTelegramTurn: () => runtime.dispatchNext(f.ctx),
          clearPreview: async () => {}, setPreviewPendingText() {}, finalizeMarkdownPreview: async () => false,
          sendMarkdownReply: async () => {}, sendQueuedAttachments: async () => {},
          sendTextReply: async () => assert.fail("Superseded active abort notice cannot return"),
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(modelSends, 1, "Subsequent work dispatches without either superseded transition notice");
        assert.deepEqual(fresh.target, { chatId: 7, threadId: 70 });
        assert.equal(discards, 1); assert.equal(reports, 1);
      }
    });
  });
}

test("Selected registry refuses unsupported sources/effects and exposes no per-command aliases", () => {
  const f = createFencedCommandTargetFixture();
  f.deps.cancelNextTransitionAnnouncements = () => assert.fail("No cancellation");
  f.deps.requestNextDispatchAnnouncement = () => assert.fail("No notices");
  f.deps.markActiveTurnNextAbortAnnouncement = () => assert.fail("No marker");
  const admission = { assertSourceCurrent() { assert.fail("No source grant"); }, assertRecipientCurrent() { assert.fail("No recipient grant"); },
    reportCompleted() { assert.fail("No completion"); } };
  const handler = createTelegramCommandHandlerTargetRuntime(f.deps);
  for (const name of ["abort", "stop", "next"]) {
    assert.equal(typeof handler.prepareSelectedCommand({ name, args: "" }, [f.message], f.ctx, admission), "function");
    for (const messages of [[], [f.message, f.message]])
      assert.equal(handler.prepareSelectedCommand({ name, args: "" }, messages, f.ctx, admission), undefined);
  }
  for (const name of ["continue", "new", "compact", "name", "help", "start", "model", "thinking", "queue", "settings", "extension", "template", "unknown"])
    assert.equal(handler.prepareSelectedCommand({ name, args: "" }, [f.message], f.ctx, admission), undefined);
  for (const [name, missing] of [["stop", "cancelNextTransitionAnnouncements"], ["stop", "clearQueuedTelegramItems"],
    ["next", "requestNextDispatchAnnouncement"], ["next", "markActiveTurnNextAbortAnnouncement"]] as const) {
    const deps = { ...f.deps, [missing]: undefined } as unknown as typeof f.deps;
    assert.equal(createTelegramCommandHandlerTargetRuntime(deps).prepareSelectedCommand({ name, args: "" }, [f.message], f.ctx, admission), undefined);
  }
  for (const retired of ["prepareSelectedAbortCommand", "prepareSelectedStopCommand", "prepareSelectedNextCommand"])
    assert.equal(Object.hasOwn(handler, retired), false);
  assert.deepEqual(f.effects, []);
});

for (const branch of ["empty", "busy-no-abort", "busy-abort", "idle"] as const) {
  for (const mode of ["current", "captured", "report-refused", "report-lost"] as const) {
    test(`Selected next command completes once at its own semantic boundary (${branch}, ${mode})`, async () => {
      const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
      let sourceCurrent = true, reports = 0, sends = 0;
      const assertRecipientCurrent = () => {};
      f.deps.hasQueuedTelegramItems = () => branch !== "empty";
      f.deps.isIdle = () => branch === "idle";
      f.deps.hasAbortHandler = () => branch === "busy-abort";
      f.deps.requestNextDispatchAnnouncement = () => { f.effects.push("request-next"); };
      f.deps.markActiveTurnNextAbortAnnouncement = () => { f.effects.push("mark-active"); return true; };
      f.deps.sendTextReply = async (chat, anchor, text, options) => {
        assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 11, 41]);
        assert.equal(options?.assertAuthority, assertRecipientCurrent);
        assert.equal(text, branch === "empty" ? "<b>⌛ Queue is empty</b>" : "<b>⏳ Pi is busy. Send /abort or /stop first.</b>");
        assert.equal(reports, 1); sends++; await held.promise;
      };
      const admission = {
        assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
        reportCompleted() {
          reports++; f.effects.push("complete"); sourceCurrent = false; f.revoke();
          if (mode === "report-lost") throw new Error("Completion lost");
          return mode !== "report-refused";
        },
      };
      const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "next", args: "retained" }, [f.message], f.ctx, admission)!;
      if (mode === "captured") {
        f.message.chat.id = 99; f.message.message_id = 99; f.message.message_thread_id = 99;
        f.deps.dispatchNextQueuedTelegramTurn = () => assert.fail("Cannot borrow replaced dispatch");
        f.deps.requestNextDispatchAnnouncement = () => assert.fail("Cannot borrow replaced notice port");
        admission.reportCompleted = () => assert.fail("Cannot borrow replaced completion");
      }
      const result = dispatch(), rejected = mode === "report-refused" || mode === "report-lost";
      const observed = rejected ? assert.rejects(result, /refused|lost/) : result.then(value => assert.equal(value, true));
      assert.equal(reports, 1, "No await between last synchronous semantic effect and completion");
      assert.equal(sends, !rejected && (branch === "empty" || branch === "busy-no-abort") ? 1 : 0);
      assert.deepEqual(f.effects, ["clear-model", ...(branch === "idle" ? ["request-next", "dispatch", "update"]
        : branch === "busy-abort" ? ["fold", "request-next", "mark-active", "abort", "update"] : []), "complete"]);
      assert.equal(await dispatch(), false, "No replay even when completion is refused or lost");
      held.resolve(); await observed;
    });
  }
}

for (const loss of ["source-before", "recipient-before", "clear-model", "request-next", "mark-active", "abort", "update", "report-recipient", "reply", "effect-throw"] as const) {
  test(`Selected next command refuses later effects after authority/result loss (${loss})`, async () => {
    const f = createFencedCommandTargetFixture(), held = Promise.withResolvers<void>();
    let sourceCurrent = loss !== "source-before", recipientCurrent = loss !== "recipient-before", reports = 0, sends = 0;
    const assertRecipientCurrent = () => { if (!recipientCurrent) throw new Error("Recipient revoked"); };
    const effect = (name: string) => {
      f.effects.push(name);
      if (loss === name) recipientCurrent = false;
      if (loss === "effect-throw" && name === "abort") throw new Error("Abort lost");
    };
    f.deps.hasQueuedTelegramItems = () => loss !== "reply";
    f.deps.isIdle = () => false;
    f.deps.clearPendingModelSwitch = () => effect("clear-model");
    f.deps.requestNextDispatchAnnouncement = () => effect("request-next");
    f.deps.markActiveTurnNextAbortAnnouncement = () => { effect("mark-active"); return true; };
    f.deps.abortCurrentTurn = () => effect("abort");
    f.deps.updateStatus = () => effect("update");
    f.deps.sendTextReply = async (_chat, _anchor, _text, options) => {
      sends++; await held.promise; options?.assertAuthority?.();
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "next", args: "" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!sourceCurrent) throw new Error("Source revoked"); }, assertRecipientCurrent,
      reportCompleted() { reports++; sourceCurrent = false; f.revoke(); if (loss === "report-recipient") recipientCurrent = false; return true; },
    })!;
    const result = dispatch(), observed = assert.rejects(result, /revoked|lost/);
    if (loss === "reply") recipientCurrent = false;
    const expected = ["clear-model", "fold", "request-next", "mark-active", "abort", "update"];
    assert.deepEqual(f.effects, loss.endsWith("before") ? [] : loss === "reply" ? ["clear-model"]
      : loss === "report-recipient" ? expected : expected.slice(0, expected.indexOf(loss === "effect-throw" ? "abort" : loss) + 1));
    assert.equal(reports, ["report-recipient", "reply"].includes(loss) ? 1 : 0);
    assert.equal(sends, loss === "reply" ? 1 : 0);
    held.resolve(); await observed;
    if (!loss.endsWith("before")) assert.equal(await dispatch(), false);
  });
}

for (const surface of ["selected", "held"] as const) for (const mode of ["idle", "telegram-busy", "local-busy", "notice-failed", "superseded"] as const) {
  test(`Selected next leaf keeps prompt-owned transitions through real queue owners (${surface}, ${mode})`, async () => {
    const f = createFencedCommandTargetFixture(), events: string[] = [], held = Promise.withResolvers<void>();
    const active = Queue.createTelegramActiveTurnStore();
    const turn = (id: number, threadId: number): Queue.PendingTelegramTurn => ({ kind: "prompt", chatId: 7,
      target: { chatId: 7, threadId }, replyToMessageId: id, queueOrder: id, queueLane: "default", laneOrder: id,
      statusSummary: `turn ${id}`, sourceMessageIds: [id], queuedAttachments: [], content: [{ type: "text", text: `turn ${id}` }], historyText: `turn ${id}` });
    const next = turn(21, 61), tail = turn(22, 62), interrupted = turn(20, 60);
    let queued: Queue.TelegramQueueItem<typeof f.ctx>[] = [next, tail], idle = mode === "idle", reports = 0;
    if (mode !== "idle" && mode !== "local-busy") active.set(interrupted);
    const dispatcher = Queue.createTelegramQueueDispatchController<typeof f.ctx>({
      getQueuedItems: () => queued, setQueuedItems: items => { queued = items; }, canDispatch: () => idle && !active.has(),
      updateStatus() {}, sendTextReply: async (chat, anchor, _text, options) => {
        assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 21, 61]);
        events.push("queued-notice"); await held.promise; return 100;
      }, onPromptDispatchStart: () => events.push("dispatch-start"), sendUserMessage: () => events.push("model-send"),
      onPromptDispatchFailure: () => assert.fail("No dispatch failure"),
    });
    f.deps.hasQueuedTelegramItems = () => queued.length > 0;
    f.deps.isIdle = () => idle;
    f.deps.requestNextDispatchAnnouncement = dispatcher.requestNextDispatchAnnouncement;
    f.deps.markActiveTurnNextAbortAnnouncement = active.markNextAbortAnnouncement;
    f.deps.dispatchNextQueuedTelegramTurn = dispatcher.dispatchNext;
    f.deps.abortCurrentTurn = () => events.push("abort");
    f.deps.sendTextReply = async () => assert.fail("Command must not own lifecycle notices");
    const admission = { assertSourceCurrent() {}, assertRecipientCurrent() {}, reportCompleted() { reports++; f.revoke(); events.push("complete"); return true; } };
    await withControlCommandSurface(surface, f, "next", admission, async (dispatch) => {
      assert.equal(await dispatch(), true);
      assert.equal(reports, 1); assert.equal(await dispatch(), false);
      assert.deepEqual(next.target, { chatId: 7, threadId: 61 });
      assert.deepEqual(tail.target, { chatId: 7, threadId: 62 });
      if (mode !== "idle") {
        assert.deepEqual(events, ["abort", "complete"]);
        assert.deepEqual(queued, [next, tail], "Aborting does not clear or rebind waiting work");
        if (mode === "superseded") { active.clearNextAbortAnnouncement(); dispatcher.cancelNextDispatchAnnouncement(); }
        idle = true;
        if (mode === "local-busy") dispatcher.dispatchNext(f.ctx);
        else await Queue.handleTelegramAgentEndRuntime({
          turn: active.get(), assistant: { stopReason: "aborted" }, foldQueuedPromptsIntoHistory: false,
          resetRuntimeState: active.clear, updateStatus() {}, dispatchNextQueuedTelegramTurn: () => dispatcher.dispatchNext(f.ctx),
          clearPreview: async () => {}, setPreviewPendingText() {}, finalizeMarkdownPreview: async () => false,
          sendMarkdownReply: async () => {}, sendQueuedAttachments: async () => {},
          sendTextReply: async (chat, anchor, _text, options) => {
            assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 20, 60]);
            events.push("abort-notice"); if (mode === "notice-failed") throw new Error("Notice lost");
          }, recordRuntimeEvent: (_category, _error, detail) => events.push(`diagnostic:${detail?.phase}`),
        });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      if (mode === "superseded") assert.deepEqual(events, ["abort", "complete", "dispatch-start", "model-send"]);
      else {
        assert.ok(events.includes("queued-notice")); assert.ok(!events.includes("model-send"), "Held notice does not hold semantic completion but precedes model send");
        if (mode === "telegram-busy" || mode === "notice-failed") assert.ok(events.indexOf("abort-notice") < events.indexOf("queued-notice"));
        if (mode === "notice-failed") assert.ok(events.includes("diagnostic:next-abort-announcement"));
      }
      held.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(events.filter(value => value === "model-send").length, 1);
      assert.equal(reports, 1); assert.deepEqual(queued, [next, tail]);
    });
  });
}

for (const guard of ["compaction", "pending-dispatch", "pending-messages", "tools-busy"] as const) {
  test(`Held next uses ordinary queue readiness and preserves waiting receipts (${guard})`, async () => {
    const f = createFencedCommandTargetFixture(), store = Queue.createTelegramQueueStore<typeof f.ctx>(), active = Queue.createTelegramActiveTurnStore();
    const turn: Queue.PendingTelegramTurn = { kind: "prompt", chatId: 7, target: { chatId: 7, threadId: 61 }, replyToMessageId: 61,
      queueOrder: 1, queueLane: "default", laneOrder: 1, statusSummary: "waiting", sourceMessageIds: [61], queuedAttachments: [],
      admissionReceipts: [{ queueKind: "prompt", receiptId: "waiting", sourceUpdateIds: [201] }], content: [{ type: "text", text: "waiting" }], historyText: "waiting" };
    store.setQueuedItems([turn]);
    const before = JSON.stringify(turn), deferred = Queue.createTelegramDeferredQueueDispatchRuntime<typeof f.ctx>(); deferred.bind(f.ctx);
    let blocked = true, dispatched = false, commits = 0, reports = 0, sends = 0, notices = 0, aborts = 0;
    const idle = () => guard !== "tools-busy" || !blocked;
    const queue = createTelegramQueueBindingRuntime({ store, queue: { allocateItemOrder: () => 2 }, activeTurn: active, deferredDispatch: deferred,
      lifecycle: { isCompactionInProgress: () => guard === "compaction" && blocked,
        hasDispatchPending: () => dispatched || guard === "pending-dispatch" && blocked },
      isIdle: idle, hasPendingMessages: () => guard === "pending-messages" && blocked, transportStamp: { isActive: () => true },
      admission: { hasPendingQueueMutationForItem: () => false, getSettlement: () => ({ isItemReady: () => true,
        onItemsDiscarded() { assert.fail("Next must not discard waiting work"); }, onControlSettled() { assert.fail("No queue control execution"); },
        onPromptHandedOff(item, ctx) { assert.equal(item, turn); assert.equal(ctx, f.ctx); assert.equal(blocked, false); commits++; return true; } }) },
      promptDispatch: { startTypingLoop() {}, onPromptDispatchStart() { dispatched = true; }, onPromptDispatchFailure() { assert.fail("No dispatch failure"); } },
      updateStatus() {}, async sendTextReply(chat, anchor, _text, options) {
        assert.deepEqual([chat, anchor, options?.target?.threadId], [7, 61, 61]); notices++; return 1;
      }, sendUserMessage() { sends++; },
    });
    f.deps.hasQueuedTelegramItems = store.hasQueuedItems; f.deps.isIdle = idle;
    f.deps.requestNextDispatchAnnouncement = queue.requestNextDispatchAnnouncement;
    f.deps.markActiveTurnNextAbortAnnouncement = active.markNextAbortAnnouncement;
    f.deps.dispatchNextQueuedTelegramTurn = queue.dispatchNext; f.deps.abortCurrentTurn = () => { aborts++; };
    f.deps.sendTextReply = async () => assert.fail("Next must not capture queue-owned notices as a command reply");
    await withControlCommandSurface("held", f, "next", { assertSourceCurrent() {}, assertRecipientCurrent() {},
      reportCompleted() { reports++; return true; } }, async dispatch => {
      assert.equal(await dispatch(), true); assert.equal(reports, 1); assert.equal(aborts, guard === "tools-busy" ? 1 : 0);
      assert.equal(commits, 0); assert.equal(sends, 0); assert.equal(notices, 0);
      assert.deepEqual(store.getQueuedItems(), [turn]); assert.equal(JSON.stringify(turn), before);
      assert.equal(await dispatch(), false);
      blocked = false; queue.dispatchNext(f.ctx); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(commits, 1); assert.equal(sends, 1); assert.equal(notices, 1);
      queue.dispatchNext(f.ctx); assert.equal(commits, 1); assert.equal(sends, 1); assert.equal(reports, 1);
      assert.deepEqual(turn.target, { chatId: 7, threadId: 61 });
    });
  });
}

for (const mode of ["dispatch-throw", "dispatch-loss"] as const) {
  test(`Selected next idle dispatch uncertainty cannot complete or repeat (${mode})`, async () => {
    const f = createFencedCommandTargetFixture();
    let current = true, reports = 0, dispatches = 0;
    f.deps.hasQueuedTelegramItems = () => true;
    f.deps.requestNextDispatchAnnouncement = () => { f.effects.push("request-next"); };
    f.deps.markActiveTurnNextAbortAnnouncement = () => assert.fail("Idle command cannot mark active work");
    f.deps.dispatchNextQueuedTelegramTurn = () => {
      dispatches++; if (mode === "dispatch-throw") throw new Error("Dispatch lost"); current = false;
    };
    const dispatch = createTelegramCommandHandlerTargetRuntime(f.deps).prepareSelectedCommand({ name: "next", args: "" }, [f.message], f.ctx, {
      assertSourceCurrent() { if (!current) throw new Error("Source revoked"); }, assertRecipientCurrent() {},
      reportCompleted() { reports++; return true; },
    })!;
    await assert.rejects(dispatch(), /lost|revoked/);
    assert.equal(await dispatch(), false); assert.equal(dispatches, 1); assert.equal(reports, 0);
    assert.deepEqual(f.effects, ["clear-model", "request-next"]);
  });
}





test("Selected menu preparation refuses other command semantics and groups without effects", () => {
  const f = createFencedCommandTargetFixture(), handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  const admission = { assertSourceCurrent() { assert.fail("Unsupported command cannot acquire source authority"); },
    assertRecipientCurrent() { assert.fail("Unsupported command cannot acquire recipient authority"); },
    reportCompleted() { assert.fail("Unsupported command cannot complete"); } };
  for (const name of ["start", "help", "name", "new", "compact", "stop", "abort", "next", "continue", "extension", "template", "unknown"])
    assert.equal(handle.prepareSelectedMenuCommand({ name, args: "retained" }, [f.message], f.ctx, admission), undefined);
  for (const messages of [[], [f.message, f.message]])
    assert.equal(handle.prepareSelectedMenuCommand({ name: "status", args: "" }, messages, f.ctx, admission), undefined);
  assert.deepEqual(f.effects, []);
});

for (const command of ["help", "start"] as const) {
  for (const mode of ["current", "source-revoked", "context-replaced"] as const) {
    test(`Command target adapter preserves detached source and context authority (${command}, ${mode})`, async () => {
      const f = createFencedCommandTargetFixture(), handle = createTelegramCommandHandlerTargetRuntime(f.deps);
      const handled = handle(command, f.message, f.ctx);
      if (mode === "source-revoked") f.revoke();
      if (mode === "context-replaced") f.replaceContext();
      assert.equal(await handled, true);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.effects, mode === "current" ? ["status", "bot-sync"] : []);
      assert.equal(f.diagnostics.length, mode === "source-revoked" ? 2 : 0);
    });
  }
}

for (const boundary of ["bootstrap-with-reply", "bootstrap-without-reply", "reply"] as const) {
  test(`Command target adapter rechecks source authority inside detached start effects (${boundary})`, async () => {
    const f = createFencedCommandTargetFixture();
    let finish!: (value: string | undefined) => void, finishReply!: () => void;
    const bootstrap = new Promise<string | undefined>(resolve => { finish = resolve; });
    const reply = new Promise<void>(resolve => { finishReply = resolve; });
    f.deps.handleForumBootstrap = async () => { f.effects.push("bootstrap"); return bootstrap; };
    f.deps.sendTextReply = async () => { f.effects.push("reply"); await reply; };
    const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
    assert.equal(await handle("start", f.message, f.ctx), true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, ["bootstrap", "bot-sync"], "Semantic command completion must not wait for menu delivery");
    if (boundary === "reply") {
      finish("Forum ready");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.effects, ["bootstrap", "bot-sync", "reply"]);
    }
    f.revoke();
    finish(boundary === "bootstrap-without-reply" ? undefined : "Forum ready");
    finishReply();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.effects, boundary === "reply" ? ["bootstrap", "bot-sync", "reply"] : ["bootstrap", "bot-sync"]);
    assert.deepEqual(f.diagnostics, ["menu-render:Command source authority revoked"]);
  });
}

test("Command target adapter refuses revoked authority before direct control effects", async () => {
  const f = createFencedCommandTargetFixture(), handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  f.revoke();
  await assert.rejects(handle("stop", f.message, f.ctx), /Command source authority revoked/);
  assert.deepEqual(f.effects, []);
});

test("Command target adapter refuses a rename result after source authority changes", async () => {
  const f = createFencedCommandTargetFixture();
  f.deps.renameCurrentThread = async () => { f.effects.push("rename"); f.revoke(); return { ok: true }; };
  const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  await assert.rejects(handle("name", f.message, f.ctx, "Navigator"), /Command source authority revoked/);
  assert.deepEqual(f.effects, ["rename"]);
});

test("Command target adapter records lost authority after an issued detached effect without replay", async () => {
  const f = createFencedCommandTargetFixture();
  f.deps.openModelMenu = async () => { f.effects.push("model"); f.revoke(); };
  const handle = createTelegramCommandHandlerTargetRuntime(f.deps);
  assert.equal(await handle("model", f.message, f.ctx), true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.effects, ["model"]);
  assert.deepEqual(f.diagnostics, ["menu-render:Command source authority revoked"]);
});

test("Command runtime routes commands through runtime ports", async () => {
  const events: string[] = [];
  const message = {
    chat: { id: 42 },
    message_id: 99,
    message_thread_id: 123,
    from: { id: 7 },
  };
  let contextActive = true;
  const deps = {
    hasAbortHandler: () => true,
    clearPendingModelSwitch: () => {
      events.push("clear-switch");
    },
    hasQueuedTelegramItems: () => false,
    clearQueuedTelegramItems: () => {
      events.push("clear-queue");
      return 0;
    },
    setFoldQueuedPromptsIntoHistory: (fold: boolean) => {
      events.push(`fold:${fold}`);
    },
    abortCurrentTurn: () => {
      events.push("abort");
    },
    isIdle: (ctx: { idle: boolean }) => ctx.idle,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: (inProgress: boolean) => {
      events.push(`compact:${inProgress}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    isContextActive: () => contextActive,
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    compact: () => assert.fail("Missing confirmation cannot start compaction"),
    startTypingLoop: (
      _ctx: { idle: boolean },
      chatId?: number,
      options?: { target?: { chatId: number; threadId?: number } },
    ) => {
      events.push(
        `typing:start:${chatId ?? "default"}:${options?.target?.chatId ?? "none"}:${options?.target?.threadId ?? "all"}`,
      );
    },
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    enqueueControlItem: async (
      nextMessage: typeof message,
      _ctx: { idle: boolean },
      controlType: "status" | "model",
      statusSummary: string,
      execute: (ctx: { idle: boolean }) => Promise<void>,
    ) => {
      events.push(
        `enqueue:${nextMessage.message_id}:${controlType}:${statusSummary}`,
      );
      await execute({ idle: true });
    },
    enqueueContinueTurn: async (nextMessage: typeof message) => {
      events.push(`continue:${nextMessage.message_id}`);
    },
    showStatus: async (nextMessage: typeof message) => {
      events.push(`show:${nextMessage.chat.id}`);
    },
    openModelMenu: async (nextMessage: typeof message) => {
      events.push(`model:${nextMessage.chat.id}`);
    },
    openThinkingMenu: async (nextMessage: typeof message) => {
      events.push(`thinking:${nextMessage.chat.id}`);
    },
    openQueueMenu: async (nextMessage: typeof message) => {
      events.push(`queue:${nextMessage.chat.id}`);
    },
    getAllowedUserId: () => 7,
    registerBotCommands: async () => {
      events.push("register");
    },
    sendTextReply: async (nextMessage: typeof message, text: string) => {
      events.push(`reply:${nextMessage.message_id}:${text}`);
    },
  };
  for (const owner of [undefined, 8]) {
    const blocked = createTelegramCommandHandler({ ...deps, getAllowedUserId: () => owner });
    for (const name of ["start", "help"]) await blocked(name, message, { idle: true });
    assert.deepEqual(events, [], "Private menus require the currently authorized sender");
  }
  const handleCommand = createTelegramCommandHandler(deps);
  assert.equal(await handleCommand("model", message, { idle: true }), true);
  assert.equal(await handleCommand("thinking", message, { idle: true }), true);
  assert.equal(await handleCommand("debug", message, { idle: true }), false);
  assert.equal(await handleCommand("start", message, { idle: true }), true);
  assert.equal(await handleCommand("help", message, { idle: true }), true);
  assert.equal(await handleCommand("continue", message, { idle: true }), true);
  assert.equal(await handleCommand("continue", message, { idle: false }), true);
  assert.equal(await handleCommand("compact", message, { idle: true }), true);
  assert.equal(await handleCommand("stop", message, { idle: true }), true);
  assert.equal(await handleCommand("unknown", message, { idle: true }), false);
  const eventCountBeforeStaleCommand = events.length;
  contextActive = false;
  assert.equal(await handleCommand("model", message, { idle: true }), true);
  await Promise.resolve();
  assert.equal(events.length, eventCountBeforeStaleCommand);
  assert.deepEqual(events, [
    "model:42",
    "thinking:42",
    "show:42",
    "register",
    "show:42",
    "register",
    "continue:99",
    "continue:99",
    "reply:99:<b>🚫 Confirmation delivery is unavailable.</b>",
    "clear-switch",
    "clear-queue",
    "fold:false",
    "abort",
    "status",
    "reply:99:<b>⏹️ Aborted current turn.</b>",
  ]);
});

test("Command admission advances polling while start-menu effects remain unsettled", async () => {
  const events: string[] = [];
  const persistedOffsets: number[] = [];
  let finishMenu: (() => void) | undefined;
  let failRegistration: ((error: Error) => void) | undefined;
  const message = {
    chat: { id: -1001, type: "supergroup" },
    message_id: 55,
    from: { id: 77 },
  };
  const handleCommand = createTelegramCommandHandler({
    hasAbortHandler: () => false,
    clearPendingModelSwitch: () => {},
    hasQueuedTelegramItems: () => false,
    clearQueuedTelegramItems: () => 0,
    setFoldQueuedPromptsIntoHistory: () => {},
    abortCurrentTurn: () => {},
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    isCompactionInProgress: () => false,
    setCompactionInProgress: () => {},
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {},
    enqueueContinueTurn: async () => {},
    compact: () => {},
    enqueueControlItem: () => {},
    showStatus: async () => {
      events.push("show");
      await new Promise<void>((resolve) => {
        finishMenu = resolve;
      });
      events.push("show:done");
    },
    openModelMenu: async () => {},
    openThinkingMenu: async () => {},
    openQueueMenu: async () => {},
    getAllowedUserId: () => undefined,
    registerBotCommands: async () => {
      events.push("register");
      await new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      });
    },
    sendTextReply: async (_message: typeof message, text: string) => {
      events.push(`reply:${text}`);
    },
    recordRuntimeEvent: (category, error, details) => {
      events.push(
        `runtime:${category}:${error instanceof Error ? error.message : String(error)}:${details?.phase}`,
      );
    },
  });
  const controller = new AbortController();
  const config = { botToken: "123:abc", lastUpdateId: 999 };
  let acceptedThroughUpdateId = 0;
  let getUpdatesCalls = 0;

  await runTelegramPollLoop({
    ctx: {},
    signal: controller.signal,
    config,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      getUpdatesCalls += 1;
      if (getUpdatesCalls === 1) return [{ update_id: 1, message }];
      controller.abort();
      throw new DOMException("stop", "AbortError");
    },
    appendUpdateBatch: (_updates, cursor) => {
      acceptedThroughUpdateId = cursor!;
      persistedOffsets.push(cursor!);
    },
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    getJournalEntryCount: () => 0,
    signalUpdateWorker() {
      void handleCommand("start", message, {}).then((handled) => {
        assert.equal(handled, true);
      });
    },
    onErrorStatus: () => {},
    onStatusReset: () => {},
    sleep: async () => {},
  });

  assert.equal(getUpdatesCalls, 2);
  assert.equal(config.lastUpdateId, 999);
  assert.equal(acceptedThroughUpdateId, 1);
  assert.deepEqual(persistedOffsets, [1]);
  assert.deepEqual(events.slice(0, 2), ["show", "register"]);
  assert.equal(events.includes("show:done"), false);

  finishMenu?.();
  failRegistration?.(new Error("sync failed"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(events.includes("show:done"), true);
  assert.equal(
    events.includes(
      "runtime:telegram-command:sync failed:bot-command-sync",
    ),
    true,
  );
});

test("Command or prompt dispatcher routes commands before enqueue fallback", async () => {
  const events: string[] = [], tail = { text: "neighbor" };
  const dispatchMessages = createTelegramCommandOrPromptDispatcher<
    { text: string },
    { id: string }
  >({
    extractRawText: (messages) =>
      messages.map((message) => message.text).join(" "),
    handleCommand: async (commandName, message, ctx, args) => {
      events.push(`command:${commandName ?? "none"}:${args ?? "none"}:${message.text}:${ctx.id}`);
      return commandName === "start";
    },
    executeExtensionCommand: async (command, message, ctx) => {
      events.push(
        `extension:${command.name}:${command.args}:${message.text}:${ctx.id}`,
      );
      return command.name === "review";
    },
    expandPromptTemplateCommand: (commandName, args) =>
      ["review", "triage"].includes(commandName) ? `expanded:${args}` : undefined,
    replaceMessageText: (message, text) => ({ ...message, text }),
    enqueueTurn: async (messages, ctx) => {
      if (messages.length === 2) assert.equal(messages[1], tail, "Template expansion preserves the original group tail");
      events.push(`enqueue:${messages.length}:${messages[0]?.text}:${ctx.id}`);
    },
  });
  await dispatchMessages([{ text: "/start" }], { id: "ctx" });
  await dispatchMessages([{ text: "/review staged" }], { id: "ctx" });
  await dispatchMessages([{ text: "/fix_tests now" }], { id: "ctx" });
  await dispatchMessages([{ text: "hello" }], { id: "ctx" });
  await dispatchMessages([{ text: "/triage captured" }, tail], { id: "ctx" });
  await dispatchMessages([], { id: "ctx" });
  assert.deepEqual(events, [
    "command:start::/start:ctx",
    "command:review:staged:/review staged:ctx",
    "extension:review:staged:/review staged:ctx",
    "command:fix_tests:now:/fix_tests now:ctx",
    "extension:fix_tests:now:/fix_tests now:ctx",
    "enqueue:1:/fix_tests now:ctx",
    "command:none:none:hello:ctx",
    "enqueue:1:hello:ctx",
    "command:triage:captured neighbor:/triage captured:ctx",
    "extension:triage:captured neighbor:/triage captured:ctx",
    "enqueue:2:expanded:captured neighbor:ctx",
  ]);
});

test("Command or prompt dispatcher rejects stale delegated command effects", async () => {
  let current = true;
  let enqueues = 0;
  const dispatchMessages = createTelegramCommandOrPromptDispatcher<
    { text: string },
    { id: string }
  >({
    extractRawText: (messages) => messages[0]?.text ?? "",
    handleCommand: async () => {
      current = false;
      return false;
    },
    replaceMessageText: (message, text) => ({ ...message, text }),
    enqueueTurn: async () => {
      enqueues += 1;
    },
    assertExecutionCurrent() {
      if (!current) throw new DOMException("Aborted", "AbortError");
    },
  });

  await assert.rejects(
    dispatchMessages([{ text: "stale" }], { id: "ctx" }),
    /Abort/u,
  );
  assert.equal(enqueues, 0);
});

test("Command or prompt dispatcher rejects stale extension command completion", async () => {
  let current = true;
  let enqueues = 0;
  const dispatchMessages = createTelegramCommandOrPromptDispatcher<
    { text: string },
    { id: string }
  >({
    extractRawText: (messages) => messages[0]?.text ?? "",
    handleCommand: async () => false,
    executeExtensionCommand: async () => {
      current = false;
      return false;
    },
    replaceMessageText: (message, text) => ({ ...message, text }),
    enqueueTurn: async () => {
      enqueues += 1;
    },
    assertExecutionCurrent() {
      if (!current) throw new DOMException("Aborted", "AbortError");
    },
  });

  await assert.rejects(
    dispatchMessages([{ text: "/extension" }], { id: "ctx" }),
    /Abort/u,
  );
  assert.equal(enqueues, 0);
});

test("Command or prompt dispatcher can ignore non-prompt message batches", async () => {
  const events: string[] = [];
  const dispatchMessages = createTelegramCommandOrPromptDispatcher<
    { text?: string; service?: boolean },
    { id: string }
  >({
    extractRawText: (messages) =>
      messages.map((message) => message.text ?? "").join(" "),
    shouldIgnoreMessages: (messages) =>
      messages.every((message) => message.service && !message.text),
    handleCommand: async () => {
      events.push("command");
      return false;
    },
    replaceMessageText: (message, text) => ({ ...message, text }),
    enqueueTurn: async (messages) => {
      events.push(`enqueue:${messages.length}`);
    },
  });
  await dispatchMessages([{ service: true }], { id: "ctx" });
  await dispatchMessages([{ service: true, text: "hello" }], {
    id: "ctx",
  });
  assert.deepEqual(events, ["command", "enqueue:1"]);
});

test("Command helpers execute command actions through provided handlers", async () => {
  const events: string[] = [];
  const deps = {
    handleStop: async () => {
      events.push("stop");
    },
    handleName: async (_message: unknown, _ctx: unknown, name: string) => {
      events.push(`name:${name}`);
    },
    handleCompact: async () => {
      events.push("compact");
    },
    handleStatus: async () => {
      events.push("status");
    },
    handleModel: async () => {
      events.push("model");
    },
    handleThinking: async () => {
      events.push("thinking");
    },
    handleHelp: async (_message: unknown, commandName: "help" | "start") => {
      events.push(`help:${commandName}`);
    },
    handleAbort: async () => {
      events.push("abort");
    },
    handleNext: async () => {
      events.push("next");
    },
    handleContinue: async () => {
      events.push("continue");
    },
    handleQueue: async () => {
      events.push("queue");
    },
    handleNew: async () => {
      events.push("new");
    },
  };
  assert.equal(
    await executeTelegramCommandAction(
      { kind: "ignore", executionMode: "ignored" },
      {},
      {},
      deps,
    ),
    false,
  );
  assert.equal(
    await executeTelegramCommandAction(
      { kind: "stop", executionMode: "immediate" },
      {},
      {},
      deps,
    ),
    true,
  );
  assert.equal(
    await executeTelegramCommandAction(
      { kind: "name", executionMode: "immediate" },
      {},
      {},
      deps,
      "Navigator",
    ),
    true,
  );
  assert.equal(
    await executeTelegramCommandAction(
      { kind: "new", executionMode: "immediate" },
      {},
      {},
      deps,
    ),
    true,
  );
  assert.equal(
    await executeTelegramCommandAction(
      { kind: "help", commandName: "start", executionMode: "immediate" },
      {},
      {},
      deps,
    ),
    true,
  );
  assert.deepEqual(events, ["stop", "name:Navigator", "new", "help:start"]);
});

function createNewSessionCommandDeps(
  overrides: Partial<Parameters<typeof handleTelegramNewCommand>[0]> = {},
) {
  const replies: string[] = [];
  const runtimeEvents: unknown[] = [];
  let requests = 0;
  const deps = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    hasActiveTelegramTurn: () => false,
    hasDispatchPending: () => false,
    hasQueuedTelegramItems: () => false,
    isCompactionInProgress: () => false,
    requestNewSession: () => {
      requests += 1;
    },
    sendTextReply: async (text: string) => {
      replies.push(text);
    },
    recordRuntimeEvent: (_category: string, error: unknown) => {
      runtimeEvents.push(error);
    },
    ...overrides,
  };
  return { deps, replies, runtimeEvents, get requests() { return requests; } };
}

test("New session command gates on busy state and schedules without a false result notice", async () => {
  const busy = createNewSessionCommandDeps({ isIdle: () => false });
  await handleTelegramNewCommand(busy.deps);
  assert.equal(busy.replies.length, 1);
  assert.match(busy.replies[0]!, /⏳/);
  assert.match(busy.replies[0]!, /Cannot start a new session while Pi or the Telegram queue is busy\./);

  const unavailable = createNewSessionCommandDeps({
    requestNewSession: undefined,
  });
  await handleTelegramNewCommand(unavailable.deps);
  assert.equal(unavailable.replies.length, 1);
  assert.match(unavailable.replies[0]!, /🚫/);

  const started = createNewSessionCommandDeps();
  await handleTelegramNewCommand(started.deps);
  assert.deepEqual(started.replies, []);
  assert.equal(started.requests, 1);
  assert.deepEqual(started.runtimeEvents, []);
});
function createRuntimeHarness() {
  const bridge = createCommandRegistrationApiHarness();
  const dispatched: string[] = [];
  const failures: unknown[] = [];
  const results: string[] = [];
  const prepared: number[] = [];
  const api = {
    sendUserMessage: async (content: string, options: Parameters<TelegramSessionActionRuntimeDeps["sendUserMessage"]>[1]) => {
      assert.deepEqual(options, { expandPromptTemplates: true });
      dispatched.push(content);
    },
    notifyResult: async (_target: unknown, result: string) => {
      results.push(result);
    },
    prepareReplacement: async (_ctx: unknown, updateId: number) => {
      prepared.push(updateId);
    },
    recordRuntimeEvent: (_category: string, error: unknown) => {
      failures.push(error);
    },
  } as unknown as TelegramSessionActionRuntimeDeps;
  const runtime = createTelegramSessionActionRuntime(api);
  const unexpected = () => assert.fail("Internal dispatch cannot enter ordinary Connect");
  registerTelegramBridgeCommands(bridge.api, {
    handleInternalAction: runtime.handleInternalAction,
    promptForConfig: async () => unexpected(), getStatusLines: unexpected,
    reloadConfig: async () => unexpected(), hasBotToken: unexpected,
    startPolling: unexpected, stopPolling: async () => unexpected(), updateStatus: unexpected,
    getSessionGeneration: unexpected, isContextCurrent: unexpected,
  });
  assert.equal(bridge.commands.has("telegram-internal"), false);
  return { commands: bridge.commands, dispatched, failures, prepared, results, runtime };
}

function createCommandContext(
  newSession: (options?: { withSession?: () => Promise<void> }) => Promise<{ cancelled: boolean }>,
  notices: string[] = [],
): ExtensionCommandContext {
  return {
    newSession,
    ui: { notify: (message: string) => { notices.push(message); } },
  } as unknown as ExtensionCommandContext;
}

const target = { chatId: 7, threadId: 8, messageId: 9 };

function getInternalCommandToken(content: string): string {
  const prefix = `/${TELEGRAM_CONNECT_COMMAND_NAME} ${TELEGRAM_INTERNAL_COMMAND_FLAG} new `;
  assert.ok(content.startsWith(prefix));
  const token = content.slice(prefix.length);
  assert.match(token, /^[0-9a-f-]{36}$/);
  return token;
}

test("Successor settlement claims once before retrying terminal delivery", async () => {
  const intent = { continuity: "workspace-thread" as const,
    cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default", sourceSessionId: "old",
    sourceUpdateId: 1, target: { chatId: 7, threadId: 8 }, messageId: 9,
    createdAtMs: 1000, expiresAtMs: 2000 };
  let reads = 0;
  let edits = 0;
  let clears = 0;
  const result = await settleTelegramSessionReplacement({
    getIntent: async () => { reads += 1; return intent; },
    hasSuccessorContinuity: () => reads > 1,
    editSuccess: async () => { edits += 1; return edits === 1
      ? { ok: false, retryable: true } : { ok: true }; },
    clearIntent: async () => { clears += 1; return true; },
    profileName: "default", cwd: "/repo", sessionId: "new", now: () => 1000,
    sleep: async () => {},
  });
  assert.equal(result, "settled");
  assert.equal(edits, 2);
  assert.equal(clears, 1);
  assert.equal(await settleTelegramSessionReplacement({
    getIntent: async () => undefined, hasSuccessorContinuity: () => false,
    editSuccess: async () => ({ ok: true }), clearIntent: async () => true,
    profileName: "default", cwd: "/repo", sessionId: "new",
  }), "none");
});

test("Successor settlement rejects mismatches, expiry, and lost cleanup acknowledgement", async () => {
  const intent = { continuity: "workspace-thread" as const,
    cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default", sourceSessionId: "old",
    sourceUpdateId: 1, target: { chatId: 7, threadId: 8 }, messageId: 9,
    createdAtMs: 1000, expiresAtMs: 2000 };
  const base = { getIntent: async () => intent, hasSuccessorContinuity: () => true,
    editSuccess: async () => ({ ok: true }), clearIntent: async () => true,
    profileName: "default", cwd: "/repo", sessionId: "new", now: () => 1000 };
  assert.equal(await settleTelegramSessionReplacement({ ...base, cwd: "/other" }), "stale");
  assert.equal(await settleTelegramSessionReplacement({ ...base, now: () => 2000 }), "expired");
  let deliveredWithoutClaim = false;
  assert.equal(await settleTelegramSessionReplacement({ ...base,
    editSuccess: async () => { deliveredWithoutClaim = true; return { ok: true }; },
    clearIntent: async () => false }), "failed");
  assert.equal(deliveredWithoutClaim, false);
  for (const cut of ["read", "claim"]) {
    let current = true, claims = 0;
    assert.equal(await settleTelegramSessionReplacement({
      ...base, isCurrent: () => current,
      getIntent: async () => { current = cut !== "read"; return intent; },
      clearIntent: async () => { claims++; current = false; return true; },
      editSuccess: async () => assert.fail("stale successor cannot announce success"),
    }), "stale");
    assert.equal(claims, cut === "read" ? 0 : 1);
  }
});

test("Classic session action publishes chat continuity without a Workspace binding", async () => {
  const dispatched: string[] = [];
  const intents: unknown[] = [];
  let workspaceLookups = 0;
  const assembly = createTelegramSessionActionAssembly({
    sendUserMessage: async (content) => {
      assert.equal(typeof content, "string");
      dispatched.push(content as string);
    },
    store: {
      load: async () => {}, refresh: async () => {},
      getWorkspaceBindingByTarget: () => { workspaceLookups += 1; return undefined; },
      getSessionReplacementIntent: () => undefined,
      commitSessionReplacementIntent: async (intent) => { intents.push(intent); return true; },
      removeSessionReplacementIntent: async () => true,
    },
    getProfileName: () => undefined,
    ownsPersistence: () => true,
    sendResult: async () => ({ ok: true }),
    handoffTtlMs: 30_000,
    now: () => 1000,
  });
  assert.equal(assembly.action.scheduleAfterUpdate(41, { chatId: 7, messageId: 9 }), true);
  assembly.action.onUpdateCompleted(41);
  await Promise.resolve();
  await assembly.action.handleInternalAction(
    `new ${getInternalCommandToken(dispatched[0]!)}`, {
    cwd: "/repo/./",
    sessionManager: { getSessionId: () => "session-old" },
    newSession: async () => ({ cancelled: false }),
  } as unknown as ExtensionCommandContext);
  assert.equal(workspaceLookups, 0);
  assert.deepEqual(intents, [{
    continuity: "classic-chat", cwd: "/repo", profileName: "default",
    sourceSessionId: "session-old", sourceUpdateId: 41,
    target: { chatId: 7 }, messageId: 9, createdAtMs: 1000, expiresAtMs: 31_000,
  }]);
});

test("Follower Thread session action publishes and settles through leader-mediated authority", async () => {
  const threadTarget = { chatId: 7, threadId: 8 };
  const raw = process.platform === "win32" ? "C:\\Users\\Project" : "/repo/./";
  const canonical = process.platform === "win32" ? "c:/Users/Project" : "/repo";
  const createHarness = (options: {
    registered?: boolean;
    notification?: "replaced" | "throw";
    publish?: (intent: TelegramSessionReplacementIntent) => Promise<boolean>;
  } = {}) => {
    const dispatched: string[] = [];
    const requests: Array<{ operation: string; intent: TelegramSessionReplacementIntent }> = [];
    const localCommits: TelegramSessionReplacementIntent[] = [];
    const localRemovals: TelegramSessionReplacementIntent[] = [];
    const results: string[] = [];
    const state = { generation: 1, registered: options.registered ?? true, refreshes: 0, rekeyed: false,
      intent: undefined as TelegramSessionReplacementIntent | undefined };
    const assembly = createTelegramSessionActionAssembly({
      sendUserMessage: async (content) => { dispatched.push(content as string); },
      store: {
        load: async () => {},
        refresh: async () => { state.refreshes += 1; },
        getWorkspaceBindingByTarget: (_target, sessionId) =>
          sessionId === undefined || sessionId === (state.rekeyed ? "session-new" : "session-old")
            ? { cwd: normalizeTelegramWorkspacePath(canonical)!, sessionId: state.rekeyed ? "session-new" : "session-old",
                slot: "B", threadName: "Beacon", target: threadTarget }
            : undefined,
        getSessionReplacementIntent: () => state.intent,
        commitSessionReplacementIntent: async (intent, isCurrent) => {
          localCommits.push(intent);
          return isCurrent();
        },
        removeSessionReplacementIntent: async (intent) => { localRemovals.push(intent); return true; },
      },
      getProfileName: () => undefined,
      ownsPersistence: () => false,
      follower: {
        instanceId: "follower-a",
        isRegisteredFor: (target) => state.registered &&
          target.chatId === threadTarget.chatId && target.threadId === threadTarget.threadId,
        async requestSessionReplacement(operation, intent) {
          requests.push({ operation, intent });
          if (operation === "publish") {
            return options.publish ? options.publish(intent) : true;
          }
          return true;
        },
      },
      getSessionGeneration: () => state.generation,
      sendResult: async (_target, html) => {
        results.push(html);
        if (results.length === 1 && options.notification) {
          if (options.notification === "throw") throw new Error("unconfirmed send");
          state.generation++;
          return { ok: false, retryable: true };
        }
        return { ok: true };
      },
      handoffTtlMs: 30_000,
      now: () => 1000,
    });
    const run = async (cancelled = false, cwd = raw) => {
      assert.equal(assembly.action.scheduleAfterUpdate(41, { ...threadTarget, messageId: 9 }), true);
      assembly.action.onUpdateCompleted(41);
      await new Promise<void>((resolve) => setImmediate(resolve));
      let newSessions = 0;
      await assembly.action.handleInternalAction(
        `new ${getInternalCommandToken(dispatched.at(-1)!)}`, {
        cwd,
        sessionManager: { getSessionId: () => "session-old" },
        newSession: async (options?: { setup?: (manager: { getSessionId(): string }) => Promise<void> }) => {
          newSessions++;
          if (cancelled) return { cancelled: true };
          await options?.setup?.({ getSessionId: () => "session-new" });
          return { cancelled: false };
        },
      } as unknown as ExtensionCommandContext);
      return newSessions;
    };
    return { assembly, requests, localCommits, localRemovals, results, state, run };
  };

  for (const notification of ["replaced", "throw"] as const) {
    const cancelled = createHarness({ notification });
    assert.equal(await cancelled.run(true), 1);
    assert.deepEqual(cancelled.requests.map(r => r.operation), ["publish", "cancel"]);
    assert.equal(cancelled.results.length, 1);
    assert.match(cancelled.results[0]!, /cancelled/);
  }
  const success = createHarness();
  assert.equal(await success.run(), 1);
  assert.equal(success.state.refreshes, 1);
  assert.deepEqual(success.localCommits, []);
  assert.deepEqual(success.requests, [{ operation: "publish", intent: {
    continuity: "workspace-thread", cwd: canonical, profileName: "default",
    sourceSessionId: "session-old", sourceUpdateId: 41, target: threadTarget,
    messageId: 9, slot: "B", threadName: "Beacon", createdAtMs: 1000,
    expiresAtMs: 31_000, sourceInstanceId: "follower-a",
  } }]);
  assert.deepEqual(success.results, []);

  // The successor claims only after the leader re-keyed its binding and its
  // own follower registration is live again.
  const intent = success.requests[0]!.intent;
  success.state.intent = { ...intent };
  success.state.registered = false;
  success.state.rekeyed = true;
  let delivered!: () => void;
  const delivery = new Promise<void>((resolve) => { delivered = resolve; });
  const sendResultCount = () => success.results.length;
  const successor = (cwd: string) => ({ cwd, sessionManager: { getSessionId: () => "session-new" } } as unknown as ExtensionContext);
  assert.equal(success.assembly.getReplacement(successor(raw + "/other")), undefined);
  assert.deepEqual(success.assembly.getReplacement(successor(raw)), intent);
  success.assembly.settlement.onSessionStart(successor(raw));
  await new Promise<void>((resolve) => setTimeout(resolve, 150));
  assert.equal(success.requests.length, 1);
  success.state.registered = true;
  const poll = setInterval(() => { if (sendResultCount() > 0) delivered(); }, 10);
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([delivery, new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error("Successor settlement did not deliver.")), 2_000);
    })]);
  } finally { clearInterval(poll); if (guard) clearTimeout(guard); }
  assert.deepEqual(success.requests.slice(1), [{ operation: "settle", intent }]);
  // Neither another startup nor a different publication can reuse the setup witness.
  const startup = (fixture: typeof success) => fixture.assembly.settlement.onSessionStart(successor(raw));
  startup(success);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(success.requests.length, 2);
  const changed = createHarness();
  assert.equal(await changed.run(), 1);
  changed.state.intent = { ...intent, sourceUpdateId: 42 };
  changed.state.rekeyed = true;
  startup(changed);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(changed.requests.length, 1);
  assert.deepEqual(changed.results, []);
  assert.deepEqual(success.localRemovals, []);
  assert.deepEqual(success.results, ["<b>🆕 New session started.</b>"]);

  for (const publish of [
    async () => false,
    async () => { throw new Error("Stale Telegram bus follower registration generation."); },
  ]) {
    const rejected = createHarness({ publish });
    assert.equal(await rejected.run(), 0);
    assert.deepEqual(rejected.localCommits, []);
    assert.deepEqual(rejected.results, ["<b>⚠️ New session failed.</b>"]);
  }

  for (const cwd of [" ", raw + "/other", canonical.toUpperCase()]) {
    const mismatch = createHarness();
    assert.equal(await mismatch.run(false, cwd), 0);
    assert.deepEqual(mismatch.requests, []);
  }
  const unregistered = createHarness({ registered: false });
  assert.equal(await unregistered.run(), 0);
  assert.deepEqual(unregistered.requests, []);
  assert.deepEqual(unregistered.localCommits, []);
  assert.deepEqual(unregistered.results, ["<b>⚠️ New session failed.</b>"]);
});

test("Classic successor settles once across same-process and process-replacement startup", async () => {
  for (const replaceProcess of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "pi-telegram-classic-new-"));
    const path = join(dir, "targets.json");
    try {
      const sourceStore = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
      const dispatched: string[] = [];
      const source = createTelegramSessionActionAssembly({
        sendUserMessage: async (content) => {
          assert.equal(typeof content, "string");
          dispatched.push(content as string);
        }, store: sourceStore,
        getProfileName: () => undefined, ownsPersistence: () => true,
        sendResult: async () => { throw new Error("source must not publish success"); },
        handoffTtlMs: 30_000, now: () => 1000,
      });
      source.action.scheduleAfterUpdate(41, { chatId: 7, messageId: 9 });
      source.action.onUpdateCompleted(41);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await source.action.handleInternalAction(
        `new ${getInternalCommandToken(dispatched[0]!)}`, {
        cwd: "/repo", sessionManager: { getSessionId: () => "session-old" },
        newSession: async () => ({ cancelled: false }),
      } as unknown as ExtensionCommandContext);
      assert.equal(sourceStore.getSessionReplacementIntent()?.continuity, "classic-chat");

      const successorStore = replaceProcess
        ? createTelegramTopicTargetStore({ path, getNowMs: () => 2000 })
        : sourceStore;
      const deliveries: Array<{ target: unknown; html: string }> = [];
      let delivered!: () => void;
      const delivery = new Promise<void>((resolve) => { delivered = resolve; });
      const settle = () => settleTelegramSessionReplacement({
        async getIntent() {
          await successorStore.refresh?.();
          return successorStore.getSessionReplacementIntent();
        },
        hasSuccessorContinuity: (intent) => intent.continuity === "classic-chat",
        editSuccess: async (intent) => {
          deliveries.push({ target: intent.target,
            html: "<b>🆕 New session started.</b>" });
          delivered();
          return { ok: true };
        },
        clearIntent: (intent) => successorStore.removeSessionReplacementIntent(
          intent, () => true,
        ),
        profileName: "default", cwd: "/repo", sessionId: "session-new",
        now: () => 2000, sleep: async () => {},
      });
      assert.equal(await settle(), "settled");
      await delivery;
      assert.deepEqual(deliveries, [{
        target: { chatId: 7 }, html: "<b>🆕 New session started.</b>",
      }]);
      await successorStore.refresh?.();
      assert.equal(successorStore.getSessionReplacementIntent(), undefined);
      assert.equal(await settle(), "none");
      assert.equal(deliveries.length, 1);
      assert.deepEqual(successorStore.listWorkspaceBindings(), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

for (const boundary of ["before-removal", "before-dispatch", "before-command", "after-intent"] as const) {
test(`A confirmed new-session intent cannot outlive its semantic owner at ${boundary}`, async () => {
  let current = true, replacements = 0, preparations = 0;
  const dispatched: string[] = [];
  const action = createTelegramSessionActionRuntime({
    sendUserMessage: text => { dispatched.push(String(text)); },
    notifyResult: async () => assert.fail("Expired authority cannot publish into the successor session"),
    prepareReplacement: async () => { preparations++; if (boundary === "after-intent") current = false; },
  });
  assert.equal(action.scheduleAfterUpdate(41, { chatId: 7, messageId: 9 }, { isCurrent: () => current }), true);
  if (boundary === "before-removal") current = false;
  action.onUpdateCompleted(41);
  if (boundary === "before-dispatch") current = false;
  await new Promise<void>(resolve => setImmediate(resolve));
  if (boundary === "before-removal" || boundary === "before-dispatch") {
    assert.deepEqual(dispatched, []);
  } else {
    assert.equal(dispatched.length, 1);
    if (boundary === "before-command") current = false;
    await action.handleInternalAction(`new ${getInternalCommandToken(dispatched[0]!)}`, {
      newSession: async () => { replacements++; return { cancelled: false }; },
      ui: { notify() { assert.fail("A stale armed action is not a manual command"); } },
    } as unknown as ExtensionCommandContext);
  }
  assert.equal(replacements, 0);
  assert.equal(preparations, boundary === "after-intent" ? 1 : 0);
  assert.equal(action.hasPending(), false);
});
}

test("Fresh new-session authority cannot be released by a stale journal's equal update ID", async () => {
  let oldCurrent = true;
  const dispatched: string[] = [];
  const action = createTelegramSessionActionRuntime({ sendUserMessage: text => { dispatched.push(String(text)); }, notifyResult: async () => {} });
  assert.equal(action.scheduleAfterUpdate(41, target, { journalBindingKey: "profile-a", isCurrent: () => oldCurrent }), true);
  oldCurrent = false;
  assert.equal(action.hasPending(), false);
  const authority = { journalBindingKey: "profile-b", isCurrent: () => true };
  assert.equal(action.scheduleAfterUpdate(41, target, authority), true);
  authority.journalBindingKey = "profile-a"; authority.isCurrent = () => false;
  action.onUpdateCompleted(41, "profile-a");
  action.onUpdateCompleted(41);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(dispatched, []);
  assert.equal(action.hasPending(), true);
  action.onUpdateCompleted(41, "profile-b");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(dispatched.length, 1);
});

test("Reload rechecks work and registration at issuance; only a successful SDK return releases a current successor notice", async () => {
  for (const cut of ["idle", "pending", "queue", "active", "dispatch", "compaction", "tools", "owner", "session",
    "registration", "throw", "no-hook", "same-instance", "wrong-session", "wrong-profile", "replaced", "success"]) {
    const notices: string[] = [], errors: string[] = [];
    let command = "", calls = 0, generation = 1;
    const target = { chatId: 7, threadId: 8, messageId: 9 };
    const make = (instanceId: string) => createTelegramSessionActionAssembly({
      sendUserMessage: text => { command = String(text); },
      sendResult: async () => { notices.push(instanceId); return { ok: true }; },
      recordRuntimeEvent: category => { errors.push(category); },
      getProfileName: () => instanceId === "next" && cut === "wrong-profile" ? "other" : "work",
      getSessionGeneration: () => generation,
      handoffTtlMs: 30_000, ownsPersistence: () => false,
      store: {
        load: async () => assert.fail(), getWorkspaceBindingByTarget: () => assert.fail(),
        getSessionReplacementIntent: () => assert.fail(), commitSessionReplacementIntent: async () => assert.fail(),
        removeSessionReplacementIntent: async () => assert.fail(),
      },
      follower: {
        instanceId, isRegisteredFor: t => cut !== "registration" && t.chatId === 7 && t.threadId === 8,
        requestSessionReplacement: async () => assert.fail(),
      },
      reloadGuard: {
        getOperatorId: () => cut === "owner" ? 9 : 7, getSessionId: () => cut === "session" ? "different" : "current",
        hasActiveTelegramTurn: () => cut === "active", hasDispatchPending: () => cut === "dispatch",
        hasQueuedTelegramItems: () => cut === "queue", isCompactionInProgress: () => cut === "compaction",
        getActiveToolExecutions: () => Number(cut === "tools"),
      },
    });
    const { action } = make("old");
    assert.ok(action.scheduleAfterUpdate(41, target, undefined, "reload"));
    action.onUpdateCompleted(41);
    await Promise.resolve();
    const ctx = {
      cwd: "/repo", sessionManager: { getSessionId: () => "current" }, ui: { notify() {} },
      isIdle: () => cut !== "idle", hasPendingMessages: () => cut === "pending",
      async reload() {
        calls++;
        if (cut !== "no-hook") make(cut === "same-instance" ? "old" : "next").onReload({
          ...ctx, sessionManager: { getSessionId: () => cut === "wrong-session" ? "other" : "current" },
        } as unknown as ExtensionCommandContext);
        assert.deepEqual(notices, []);
        if (cut === "replaced") generation++;
        if (cut === "throw") throw new Error("SDK failed after startup");
      },
    } as unknown as ExtensionCommandContext;
    const args = command.split("--internal ")[1]!;
    await action.handleInternalAction(args, ctx);
    await action.handleInternalAction(args, ctx);
    const busy = ["idle", "pending", "queue", "active", "dispatch", "compaction", "tools"].includes(cut);
    assert.equal(calls, busy || ["owner", "session", "registration"].includes(cut) ? 0 : 1, cut);
    assert.deepEqual(notices, busy ? ["old"] : cut === "success" ? ["next"] : [], cut);
    assert.deepEqual(errors, cut === "throw" ? ["reload"] : [], cut);
  }
});

test("Leadership runs once after exact source completion and rejects superseded requests without model input", async () => {
  const calls: number[] = [];
  const action = createTelegramSessionActionRuntime({
    sendUserMessage() { assert.fail("No Pi prompt"); },
    notifyResult: async () => assert.fail("Not a new session"),
    leader: async target => { calls.push(target.messageId); },
  });
  for (const id of [1, 2]) {
    let live = true;
    assert.ok(action.scheduleAfterUpdate(id, { chatId: 7, threadId: 41, messageId: id },
      { isCurrent: () => live, journalBindingKey: "original" }, "leader"));
    action.onUpdateCompleted(id, "other");
    action.onUpdateCompleted(id + 1, "original");
    await Promise.resolve();
    assert.ok(action.hasPending());
    action.onUpdateCompleted(id, "original");
    action.onUpdateCompleted(id, "original");
    if (id === 2) live = false;
    await Promise.resolve();
    assert.deepEqual(calls, [1]);
    assert.equal(action.hasPending(), false);
  }
});

test("Reload requires the exact completed source, typed gateway and a live single-use action", async () => {
  const commands: string[] = [], calls: number[] = [];
  let live = true;
  const action = createTelegramSessionActionRuntime({
    sendUserMessage: text => { commands.push(String(text)); },
    notifyResult: async () => assert.fail("not a new session"),
    reload: async (_, target) => { calls.push(target.messageId); },
  });
  const ctx = { ui: { notify() {} } } as unknown as Parameters<typeof action.handleInternalAction>[1];
  for (const id of [1, 2]) {
    assert.ok(action.scheduleAfterUpdate(id, { chatId: 7, messageId: id }, { isCurrent: () => live, journalBindingKey: "a" }, "reload"));
    action.onUpdateCompleted(id, "b");
    await Promise.resolve();
    assert.equal(commands.length, id - 1);
    action.onUpdateCompleted(id, "a");
    await Promise.resolve();
    const args = commands.at(-1)!.split("--internal ")[1]!;
    assert.match(args, /^reload /);
    await action.handleInternalAction(args.replace("reload", "new"), ctx);
    assert.ok(action.hasPending());
    if (id === 2) live = false;
    await action.handleInternalAction(args, ctx);
    await action.handleInternalAction(args, ctx);
    assert.deepEqual(calls, [1]);
  }
});

test("Quit is reserved and immediate but absent from the bot menu and help", () => {
  assert.equal(isTelegramReservedCommandName("quit"), true);
  assert.deepEqual(buildTelegramCommandAction("quit"), { kind: "quit", executionMode: "immediate" });
  assert.equal(TELEGRAM_BOT_COMMANDS.some(command => command.command === "quit"), false);
  assert.equal(TELEGRAM_APP_MENU_INTRO_HTML.includes("/quit"), false);
});

for (const boundary of ["live", "before-removal", "before-dispatch", "after-abort", "abort-error", "shutdown-error", "unavailable"] as const) {
test(`Quit uses a fresh SDK context and cannot outlive its semantic owner (${boundary})`, async () => {
  let current = true, oldCalls = 0;
  const events: string[] = [], errors: string[] = [];
  let context: { abort(): void; shutdown(): void } | undefined = { abort() { oldCalls++; }, shutdown() { oldCalls++; } };
  const action = createTelegramSessionActionRuntime({
    getQuitContext: () => context, sendUserMessage: () => assert.fail("No host command or model prompt for quit"),
    notifyResult: async () => assert.fail("No replacement notices"),
    recordRuntimeEvent: category => { errors.push(category); },
  });
  assert.equal(action.scheduleAfterUpdate(41, target, { journalBindingKey: "original", isCurrent: () => current }, "quit"), true);
  assert.equal(action.isQuitting(), true, "Fence covers completion-triggered dispatch before the quit microtask");
  context = boundary === "unavailable" ? undefined : {
    abort() { assert.equal(action.isQuitting(), true); events.push("abort"); if (boundary === "after-abort") current = false; if (boundary === "abort-error") throw new Error("injected abort failure"); },
    shutdown() { events.push("shutdown"); if (boundary === "shutdown-error") throw new Error("injected shutdown failure"); },
  };
  action.onUpdateCompleted(41, "foreign");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  if (boundary === "before-removal") current = false;
  action.onUpdateCompleted(41, "original");
  if (boundary === "before-dispatch") current = false;
  await new Promise<void>(resolve => setImmediate(resolve));
  const expected = boundary === "before-removal" || boundary === "before-dispatch" || boundary === "unavailable" ? [] :
    boundary === "after-abort" ? ["abort"] : ["abort", "shutdown"];
  assert.deepEqual(events, expected);
  assert.equal(oldCalls, 0);
  assert.deepEqual(errors, ["abort-error", "shutdown-error", "unavailable"].includes(boundary) ? ["quit"] : []);
  assert.equal(action.isQuitting(), boundary === "live" || boundary === "abort-error");
  action.onUpdateCompleted(41, "original");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, expected, "Unknown/failed shutdown is never automatically replayed");
});
}

test("Session action dispatch waits for the exact durable update completion", async () => {
  const harness = createRuntimeHarness();
  assert.equal(harness.runtime.scheduleAfterUpdate(41, target), true);
  harness.runtime.onUpdateCompleted(40);
  await Promise.resolve();
  assert.deepEqual(harness.dispatched, []);
  harness.runtime.onUpdateCompleted(41);
  await Promise.resolve();
  assert.equal(harness.dispatched.length, 1);
  getInternalCommandToken(harness.dispatched[0]!);
});

test("Session action requires its one-use dispatch token and leaves success to successor settlement", async () => {
  const harness = createRuntimeHarness();
  assert.equal(harness.runtime.scheduleAfterUpdate(7, target), true);
  assert.equal(harness.runtime.scheduleAfterUpdate(8, target), false);
  harness.runtime.onUpdateCompleted(7);
  await Promise.resolve();
  assert.equal(harness.runtime.hasPending(), true);
  let calls = 0;
  const command = getRequiredCommand(harness.commands, TELEGRAM_CONNECT_COMMAND_NAME);
  const notices: string[] = [];
  const token = getInternalCommandToken(harness.dispatched[0]!);
  const invalid = ["--internal", "--internal new", "--internal new manual",
    `--internal future ${token}`, `--internal new ${token} extra`,
    `work --internal new ${token}`, `--internal=new ${token}`,
    `--INTERNAL new ${token}`, `--internalize new ${token}`];
  for (const args of invalid) {
    await command.handler(args, createCommandContext(async () => {
      calls += 1;
      return { cancelled: false };
    }, notices));
    assert.equal(harness.runtime.hasPending(), true, args);
    assert.equal(calls, 0, args);
  }
  await command.handler(
    `${TELEGRAM_INTERNAL_COMMAND_FLAG} new ${getInternalCommandToken(harness.dispatched[0]!)}`,
    createCommandContext(async (options) => {
      calls += 1;
      assert.equal(options, undefined);
      return { cancelled: false };
    }),
  );
  await command.handler(
    `${TELEGRAM_INTERNAL_COMMAND_FLAG} new ${getInternalCommandToken(harness.dispatched[0]!)}`,
    createCommandContext(async () => {
      calls += 1;
      return { cancelled: false };
    }, notices),
  );
  assert.equal(calls, 1);
  assert.deepEqual(notices, Array(invalid.length + 1).fill(TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE));
  assert.deepEqual(harness.prepared, [7]);
  assert.deepEqual(harness.results, []);
  assert.equal(harness.runtime.hasPending(), false);
});

test("Session action does not replace before durable preparation succeeds", async () => {
  let replacements = 0;
  const failingDispatch: string[] = [], results: string[] = [];
  const failures: unknown[] = [];
  const failing = createTelegramSessionActionRuntime({
    sendUserMessage: async (content) => {
      assert.equal(typeof content, "string");
      failingDispatch.push(content as string);
    },
    prepareReplacement: async () => { throw new Error("persist failed"); },
    notifyResult: async (_target, result) => { results.push(result); },
    recordRuntimeEvent: (_category, error) => { failures.push(error); },
  } as TelegramSessionActionRuntimeDeps);
  failing.scheduleAfterUpdate(18, target);
  failing.onUpdateCompleted(18);
  await Promise.resolve();
  await failing.handleInternalAction(
    `new ${getInternalCommandToken(failingDispatch[0]!)}`,
    createCommandContext(async () => {
      replacements += 1;
      return { cancelled: false };
    }),
  );
  assert.equal(replacements, 0);
  assert.deepEqual(results, ["failure"]);
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]), /persist failed/);
});

test("Session action contains failures and emits a terminal failure result", async () => {
  const harness = createRuntimeHarness();
  harness.runtime.scheduleAfterUpdate(9, target);
  harness.runtime.onUpdateCompleted(9);
  await Promise.resolve();
  const command = getRequiredCommand(harness.commands, TELEGRAM_CONNECT_COMMAND_NAME);
  await command.handler(
    `${TELEGRAM_INTERNAL_COMMAND_FLAG} new ${getInternalCommandToken(harness.dispatched[0]!)}`,
    createCommandContext(async () => {
      throw new Error("replacement failed");
    }),
  );
  assert.deepEqual(harness.results, ["failure"]);
  assert.equal(harness.failures.length, 1);
  assert.match(String(harness.failures[0]), /replacement failed/);
  assert.equal(harness.runtime.hasPending(), false);
});

test("Profile completions list every name and mark only the active profile", () => {
  const deps = {
    getProfileNames: () => ["work", "personal", "Build"],
    getActiveProfileName: () => "work",
  };
  assert.deepEqual(getTelegramProfileCompletions(deps, ""), [
    { value: "work", label: "work", description: "active profile" },
    { value: "personal", label: "personal" },
    { value: "Build", label: "Build" },
  ]);
  assert.deepEqual(getTelegramProfileCompletions(deps, "p"), [
    { value: "personal", label: "personal" },
  ]);
  assert.deepEqual(getTelegramProfileCompletions(deps, "W"), [
    { value: "work", label: "work", description: "active profile" },
  ]);
  assert.deepEqual(getTelegramProfileCompletions(deps, "b"), [
    { value: "Build", label: "Build" },
  ]);
  // startsWith only: a substring elsewhere in the name is not a match.
  assert.equal(getTelegramProfileCompletions(deps, "ork"), null);
  const items = getTelegramProfileCompletions(deps, "")!;
  assert.equal(
    items.filter((item) => item.description !== undefined).length,
    1,
  );
  assert.deepEqual(
    getTelegramProfileCompletions(
      { getProfileNames: () => ["a", "b"] },
      "",
    ),
    [
      { value: "a", label: "a" },
      { value: "b", label: "b" },
    ],
  );
});

test("Profile completions refuse missing matches, missing profiles and finished words", () => {
  const deps = {
    getProfileNames: () => ["alpha", "beta"],
    getActiveProfileName: () => "alpha",
  };
  assert.equal(getTelegramProfileCompletions(deps, "zzz"), null);
  assert.equal(
    getTelegramProfileCompletions({ getProfileNames: () => [] }, ""),
    null,
  );
  assert.equal(getTelegramProfileCompletions({}, ""), null);
  assert.equal(getTelegramProfileCompletions(deps, "alpha beta"), null);
  assert.equal(getTelegramProfileCompletions(deps, "alpha "), null);
});

test("Setup and connect commands both complete the profile argument", async () => {
  const harness = createCommandRegistrationApiHarness();
  const deps = {
    promptForConfig: async () => {},
    getStatusLines: () => [],
    reloadConfig: async () => {},
    hasBotToken: () => true,
    startPolling: async () => {},
    stopPolling: async () => {},
    updateStatus: () => {},
    getProfileNames: () => ["work", "personal"],
    getActiveProfileName: () => "work",
  };
  registerTelegramBridgeCommands(harness.api, deps);
  for (const name of ["telegram-setup", "telegram-connect"]) {
    const command = getRequiredCommand(harness.commands, name);
    assert.equal(typeof command.getArgumentCompletions, "function");
    assert.deepEqual(command.getArgumentCompletions!(""), getTelegramProfileCompletions(deps, ""));
    assert.deepEqual(command.getArgumentCompletions!("w"), getTelegramProfileCompletions(deps, "w"));
    assert.equal(command.getArgumentCompletions!("zzz"), null);
  }
});

function createNoDefaultProfileConnectHarness(options: {
  profileNames: string[];
  activeProfileName?: string;
  selectedLabel?: string;
  select?: () => Promise<string | undefined>;
  diagnostic?: string;
  getSessionGeneration?: () => number;
  hasUI?: boolean;
}) {
  const harness = createCommandRegistrationApiHarness();
  const events: string[] = [];
  const notifications: string[] = [];
  const activated: string[] = [];
  const selectCalls: Array<{ title: string; items: string[] }> = [];
  let tokenReady = false;
  registerTelegramBridgeCommands(harness.api, {
    promptForConfig: async () => {
      events.push("setup");
    },
    getStatusLines: () => [],
    reloadConfig: async () => assert.fail("Selection uses default-profile discovery"),
    activateDefaultProfileConfig: async () => {
      events.push("inspect");
      return { profileNames: options.profileNames, diagnostic: options.diagnostic };
    },
    getSessionGeneration: options.getSessionGeneration,
    hasBotToken: () => tokenReady,
    startPolling: async () => {
      events.push("start");
    },
    stopPolling: async () => {},
    updateStatus: () => {
      events.push("status");
    },
    getProfileNames: () => options.profileNames,
    ...("activeProfileName" in options
      ? { getActiveProfileName: () => options.activeProfileName }
      : {}),
    activateProfileConfig: async (_ctx, profileName) => {
      activated.push(profileName);
      tokenReady = true;
      return true;
    },
  });
  const ctx = createBridgeCommandContext(
    (message) => {
      notifications.push(message);
    },
    () => false,
    async (title, items) => {
      selectCalls.push({ title, items });
      return options.select ? options.select() : options.selectedLabel;
    },
  );
  (ctx as unknown as { hasUI: boolean }).hasUI = options.hasUI ?? true;
  return { harness, events, notifications, activated, selectCalls, ctx };
}

test("Connect without a default profile offers a menu and connects the chosen profile", async () => {
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["alpha", "beta"],
    activeProfileName: "beta",
    selectedLabel: "beta (active)",
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.selectCalls, [
    { title: "Select Telegram profile", items: ["alpha", "beta (active)"] },
  ]);
  assert.deepEqual(f.activated, ["beta"]);
  assert.deepEqual(f.events, ["inspect", "start", "status"]);
  assert.deepEqual(f.notifications, ['Activated profile "beta".']);
});

test("Connect profile menu cancellation ends without connecting", async () => {
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["alpha", "beta"],
    activeProfileName: "beta",
    selectedLabel: undefined,
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.equal(f.selectCalls.length, 1);
  assert.deepEqual(f.activated, []);
  assert.deepEqual(f.events, ["inspect", "status"]);
  assert.deepEqual(f.notifications, []);
});

test("Connect ignores a profile choice returned after session replacement", async () => {
  let generation = 1;
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["alpha", "beta"],
    getSessionGeneration: () => generation,
    select: async () => { generation++; return "beta"; },
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.activated, []);
  assert.deepEqual(f.events, ["inspect"]);
  assert.deepEqual(f.notifications, []);
});

test("Connect without a default profile connects the only profile without a menu when interactive", async () => {
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["solo"],
    hasUI: true,
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.selectCalls, []);
  assert.deepEqual(f.activated, ["solo"]);
  assert.deepEqual(f.events, ["inspect", "start", "status"]);
  assert.deepEqual(f.notifications, ['Activated profile "solo".']);
});

test("Connect without a default profile notifies without connecting when headless", async () => {
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["solo"],
    hasUI: false,
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.selectCalls, []);
  assert.deepEqual(f.activated, []);
  assert.deepEqual(f.events, ["inspect", "status"]);
  assert.match(f.notifications[0], /No usable default Telegram profile\. Configured profiles: solo\./);
  assert.ok(
    !f.notifications.some((message) => message.includes('Activated profile "solo".')),
  );
});

test("Profile completions mark the default profile active when the active dep returns undefined", () => {
  const deps = {
    getProfileNames: () => [TELEGRAM_DEFAULT_PROFILE_NAME, "work"],
    getActiveProfileName: (): string | undefined => undefined,
  };
  assert.deepEqual(getTelegramProfileCompletions(deps, ""), [
    {
      value: TELEGRAM_DEFAULT_PROFILE_NAME,
      label: TELEGRAM_DEFAULT_PROFILE_NAME,
      description: "active profile",
    },
    { value: "work", label: "work" },
  ]);
  assert.deepEqual(getTelegramProfileCompletions(deps, "d"), [
    {
      value: TELEGRAM_DEFAULT_PROFILE_NAME,
      label: TELEGRAM_DEFAULT_PROFILE_NAME,
      description: "active profile",
    },
  ]);
});

test("An unavailable configured default never automatically selects an alternate bot", async () => {
  const diagnostic = "Telegram bot token environment variable DEFAULT_TOKEN is not set.";
  const f = createNoDefaultProfileConnectHarness({
    profileNames: [TELEGRAM_DEFAULT_PROFILE_NAME, "work"],
    diagnostic,
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.selectCalls, [{ title: "Select Telegram profile", items: ["work"] }]);
  assert.deepEqual(f.activated, []);
  assert.deepEqual(f.events, ["inspect", "status"]);
  assert.deepEqual(f.notifications, [diagnostic]);
});

test("Connect profile menu shows no active mark without the active-profile dep", async () => {
  const f = createNoDefaultProfileConnectHarness({
    profileNames: ["alpha", "beta"],
    selectedLabel: "alpha",
  });
  await getRequiredCommand(f.harness.commands, "telegram-connect").handler("", f.ctx);
  assert.deepEqual(f.selectCalls, [
    { title: "Select Telegram profile", items: ["alpha", "beta"] },
  ]);
  assert.deepEqual(f.activated, ["alpha"]);
  assert.deepEqual(f.events, ["inspect", "start", "status"]);
});

test("Slash discovery classifies only bare slash and unrecognized bot-command tokens", () => {
  const known = new Set(["status", "review"]);
  const classify = (text: string) => classifyTelegramSlashDiscovery(text, (name) => known.has(name));
  assert.deepEqual(classify("/"), { kind: "bare" });
  assert.deepEqual(classify("  /  \n"), { kind: "bare" });
  assert.deepEqual(classify("/Nope"), { kind: "unknown", name: "nope" });
  assert.deepEqual(classify("/nope@some_bot with args"), { kind: "unknown", name: "nope" });
  assert.equal(classify("/status"), undefined, "Recognized names keep their path");
  assert.equal(classify("/REVIEW now"), undefined, "Recognition is case-insensitive like command parsing");
  for (const ordinary of ["hello /nope", "/ nope", "/etc/passwd is here", "/skill:review", "/my-cmd", "//", "/" + "a".repeat(65), ""])
    assert.equal(classify(ordinary), undefined, `Ordinary text stays on the prompt path: ${ordinary}`);
});

test("Slash catalogue separates menu entries, shortcuts, other commands, paired access controls and templates", async () => {
  clearTelegramExtensionCommands();
  const catalogue = buildTelegramSlashCatalogueHtml({});
  const icons = catalogue.split("\n").filter(line => line.includes(" /")).map(line => line.split(" ")[0]);
  assert.equal(new Set(icons).size, icons.length, "Each public built-in has a distinct command icon");
  assert.equal(catalogue, [
    "<b>📚 Commands:</b>", "", "🟢 /start — Open menu / Pair bridge", "🗜 /compact — Compact current session",
    "🆕 /new — Start a new session", "▶️ /continue — Queue continue prompt", "⏩ /next — Force next turn",
    "⏹️ /abort — Abort Pi", "🟥 /stop — Abort Pi &amp; Clear queue", "",
    "🤖 /model — Choose model", "🧠 /thinking — Set thinking level", "🔢 /queue — Show queue", "⚙️ /settings — Open settings", "",
    "👑 /leader — Make this Pi the Telegram leader", "🏷️ /name — Name this Thread",
    "🔃 /reload — Reload Pi extensions and resources", "🚪 /quit — Quit this Pi instance", "",
    "👥 /group — Manage group access", "🔐 /access — Manage user access",
  ].join("\n"));
  const disposers = [
    registerTelegramCommand({ name: "fresh", description: "Start <fresh>" + "a".repeat(85) + "🔍end", handler: async () => {} }),
    registerTelegramCommand({ name: "listed", description: "Menu one", showInMenu: true, emoji: "🆕", handler: async () => {} }),
    registerTelegramCommand({ name: "menu_ignored", showInMenu: true, emoji: "🧩", handler: async () => {} }),
  ];
  try {
    const html = buildTelegramSlashCatalogueHtml({ promptTemplates: [{ command: "triage" }, { command: "fix_tests" }] });
    assert.match(html, /^<b>📚 Commands:<\/b>/u);
    for (const name of TELEGRAM_RESERVED_COMMAND_NAMES.filter(name => !["help", "status", "allow", "revoke", "block", "unblock"].includes(name)))
      assert.match(html, new RegExp(`/${name} — `, "u"), `Public built-in ${name} is listed beyond the curated bot menu`);
    assert.match(html, /\/fresh — Start &lt;fresh&gt;/u, "Menu-hidden companion commands are still public and escaped");
    assert.ok(html.isWellFormed());
    assert.match(html, /🔍…/u);
    assert.match(html, /🆕 \/listed — Menu one/u);
    const blocks = html.split("\n\n");
    assert.equal(blocks.length, 6, "Heading plus menu, shortcuts, other commands, access and templates");
    const names = (block: string) => block.split("\n").map(line => line.match(/\/([a-z0-9_]+)(?: —|$)/u)?.[1]);
    let menuNames: string[] = [];
    await registerTelegramBotCommands({ setMyCommands: async commands => { menuNames = commands.map(command => command.command); } });
    assert.deepEqual(names(blocks[1]!), menuNames, "The first block exactly follows native menu membership and ordering");
    assert.deepEqual(names(blocks[2]!), ["model", "thinking", "queue", "settings"]);
    assert.deepEqual(names(blocks[3]!), ["fresh", "leader", "menu_ignored", "name", "reload", "quit"],
      "Quit closes the command block, including after unlisted companion commands");
    assert.deepEqual(names(blocks[4]!), ["group", "access"]);
    assert.deepEqual(names(blocks[5]!), ["fix_tests", "triage"]);
    const unknown = buildTelegramSlashCatalogueHtml({ unknownName: "nope" });
    assert.match(unknown, /^<b>❓ Unknown command \/nope\.<\/b>\n\n/u);
    const crowded = buildTelegramSlashCatalogueHtml({
      promptTemplates: Array.from({ length: 600 }, (_, index) => ({ command: `template_${index}` })),
    });
    assert.ok(crowded.length <= 4096, "The catalogue always fits one Telegram message");
    assert.match(crowded, /<i>…and \d+ more\.<\/i>$/u);
    for (let i = 0; i < 80; i++) disposers.push(registerTelegramCommand({
      name: `zz_${i}`, description: "x".repeat(90), handler: async () => {},
    }));
    const overflow = buildTelegramSlashCatalogueHtml({ promptTemplates: [{ command: "triage" }] });
    assert.ok(overflow.length <= 4096);
    const overflowBlocks = overflow.split("\n\n");
    assert.equal(overflowBlocks[2], blocks[2]);
    assert.equal(names(overflowBlocks[3]!).at(-1), "quit");
    assert.equal(overflowBlocks[4], blocks[4]);
    assert.deepEqual(names(overflowBlocks[5]!), ["triage"]);
    assert.match(overflowBlocks[6]!, /^<i>…and \d+ more\.<\/i>$/u);
  } finally {
    for (const dispose of disposers) dispose();
    clearTelegramExtensionCommands();
  }
});

test("Command or prompt dispatcher answers slash discovery instead of enqueueing", async () => {
  const events: string[] = [], known = new Set(["status", "hostcmd"]);
  const build = (overrides: Partial<Parameters<typeof createTelegramCommandOrPromptDispatcher<{ text: string }, { id: string }>>[0]> = {}) =>
    createTelegramCommandOrPromptDispatcher<{ text: string }, { id: string }>({
      extractRawText: (messages) => messages.map((message) => message.text).join(" "),
      handleCommand: async (commandName) => commandName === "status",
      isKnownCommandName: (name) => known.has(name),
      discoverSlash: async (discovery, message) => {
        events.push(`discover:${discovery.kind}:${discovery.kind === "unknown" ? discovery.name : ""}:${message.text}`);
        return true;
      },
      replaceMessageText: (message, text) => ({ ...message, text }),
      enqueueTurn: async (messages) => { events.push(`enqueue:${messages.length}:${messages[0]?.text}`); },
      ...overrides,
    });
  const dispatch = build();
  await dispatch([{ text: "/" }], { id: "ctx" });
  await dispatch([{ text: "/nope args" }], { id: "ctx" });
  for (const text of ["/status", "/STATUS@fixture retained args"]) {
    await build({
      handleCommand: async () => assert.fail("Retired input cannot execute"),
      executeExtensionCommand: async () => assert.fail("Retired input cannot reach companions"),
      expandPromptTemplateCommand: () => assert.fail("Retired input cannot expand templates"),
      enqueueTurn: async () => assert.fail("Retired input cannot enter the model queue"),
    })([{ text }], { id: "ctx" });
  }
  await dispatch([{ text: "/hostcmd run" }], { id: "ctx" });
  await dispatch([{ text: "/etc/hosts please" }], { id: "ctx" });
  await dispatch([{ text: "/nope" }, { text: "album tail" }], { id: "ctx" });
  assert.deepEqual(events, [
    "discover:bare::/",
    "discover:unknown:nope:/nope args",
    "discover:unknown:status:/status",
    "discover:unknown:status:/STATUS@fixture retained args",
    "enqueue:1:/hostcmd run",
    "enqueue:1:/etc/hosts please",
    "enqueue:2:/nope",
  ]);
  events.length = 0;
  await build({ discoverSlash: async () => false })([{ text: "/nope" }], { id: "ctx" });
  await build({ discoverSlash: undefined })([{ text: "/" }], { id: "ctx" });
  await build({ isKnownCommandName: undefined })([{ text: "/nope" }], { id: "ctx" });
  assert.deepEqual(events, ["enqueue:1:/nope", "enqueue:1:/", "enqueue:1:/nope"], "Declined or unwired discovery keeps the ordinary prompt path");
});

test("Access command parser supports direct, @bot-addressed, and Guest Mode mention forms", () => {
  assert.deepEqual(Commands.parseTelegramAccessCommand("/allow", "my_bot"), { name: "allow", args: "" });
  assert.deepEqual(Commands.parseTelegramAccessCommand("/allow@my_bot guest", "my_bot"), { name: "allow", args: "guest" });
  assert.equal(Commands.parseTelegramAccessCommand("/allow@other_bot", "my_bot"), undefined);
  assert.equal(Commands.parseTelegramAccessCommand("@my_bot /allow", "my_bot"), undefined, "Leading mention requires Guest Mode flag");
  assert.deepEqual(
    Commands.parseTelegramAccessCommand("@my_bot /block", "my_bot", { allowLeadingMention: true }),
    { name: "block", args: "" },
  );
  assert.equal(
    Commands.parseTelegramAccessCommand("@other_bot /block", "my_bot", { allowLeadingMention: true }),
    undefined,
  );
  assert.deepEqual(
    Commands.parseTelegramAccessCommand("/group@my_bot on all", "my_bot"),
    { name: "group", args: "on all" },
  );
  assert.equal(Commands.parseTelegramAccessCommand("/status", "my_bot"), undefined);
});

test("executeTelegramAccessCommand validates replies, bots, scopes, and group toggles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-access-cmd-"));
  try {
    const configPath = join(dir, "telegram.json");
    const { createTelegramConfigControls, createTelegramConfigStore } = await import("../lib/config.ts");
    const store = createTelegramConfigStore({
      agentDir: dir,
      configPath,
      initialConfig: { profiles: { default: { botToken: "123:cmd", allowedUserId: 7 } } },
    });
    await store.persist();
    const accessControls = createTelegramConfigControls(store);

    const botReply = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "",
      message: { chat: { id: -1001, type: "supergroup" }, reply_to_message: { from: { id: 88, is_bot: true } } },
      accessControls,
    });
    assert.match(botReply, /Bots cannot be added/u);

    const noTarget = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "",
      message: { chat: { id: 7, type: "private" } },
      accessControls,
    });
    assert.match(noTarget, /Reply to a user's message/u);

    const badScope = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "42 admin",
      message: { chat: { id: 7, type: "private" } },
      accessControls,
    });
    assert.match(badScope, /Scope must be all, guest, or groups/u);

    const allowedGuestOnly = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "guest",
      message: {
        chat: { id: -1001, type: "supergroup", title: "Room" },
        reply_to_message: { from: { id: 42, is_bot: false, first_name: "Alice" } },
      },
      accessControls,
    });
    assert.match(allowedGuestOnly, /Allowed Alice \(42\) \(guest\)/u);
    assert.equal(accessControls.getProfileAccess().groups, undefined, "Guest-only scope does not auto-enable the group");

    const repeat = await Commands.executeTelegramAccessCommand({
      command: "allow", args: "42", message: { chat: { id: -1001, type: "supergroup" } }, accessControls,
    });
    assert.match(repeat, /guest/u);
    assert.equal(accessControls.getProfileAccess().groups, undefined);
    const allowedInGroup = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "all",
      message: {
        chat: { id: -1001, type: "supergroup", title: "Room" },
        reply_to_message: { from: { id: 42, is_bot: false, first_name: "Alice" } },
      },
      accessControls,
    });
    assert.match(allowedInGroup, /Allowed Alice \(42\) \(all\) and enabled this group \(allowlist\)\./u);
    assert.equal(accessControls.getProfileAccess().groups?.[0]?.enabled, true);

    const revoked = await Commands.executeTelegramAccessCommand({
      command: "revoke",
      args: "42",
      message: { chat: { id: 7, type: "private" } },
      accessControls,
    });
    assert.match(revoked, /Revoked access for Alice \(42\)/u);
    assert.match(revoked, /Group disabled \(no allowed users left\)\./u);
    assert.equal(accessControls.getProfileAccess().groups?.[0]?.enabled, false);

    // Private 1-on-1 Guest Mode chat resolves the remote peer even without reply_to_message
    const privateGuestAllow = await Commands.executeTelegramAccessCommand({
      command: "allow",
      args: "",
      isGuestMessage: true,
      ownerUserId: 7,
      message: {
        chat: { id: 77, type: "private", username: "friend" },
      },
      accessControls,
    });
    assert.match(privateGuestAllow, /Allowed @friend \(77\) \(all\)\./u);
    assert.equal(accessControls.getProfileAccess().allowUsers?.some((u) => u.userId === 77), true);
    assert.equal(accessControls.getProfileAccess().groups?.some((g) => g.chatId === 77), false);

    const privateGuestRevoke = await Commands.executeTelegramAccessCommand({
      command: "revoke",
      args: "",
      isGuestMessage: true,
      ownerUserId: 7,
      message: {
        chat: { id: 77, type: "private", username: "friend" },
      },
      accessControls,
    });
    assert.match(privateGuestRevoke, /Revoked access for @friend \(77\)\./u);

    const groupStatus = await Commands.executeTelegramAccessCommand({
      command: "group",
      args: "-1001",
      message: { chat: { id: 7, type: "private" } },
      accessControls,
    });
    assert.match(groupStatus, /Group -1001 is disabled/u);

    const groupEnabled = await Commands.executeTelegramAccessCommand({
      command: "group",
      args: "on",
      message: { chat: { id: -1001, type: "supergroup", title: "Room" } },
      accessControls,
    });
    assert.match(groupEnabled, /Group Room \(-1001\) enabled \(allowlist\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
