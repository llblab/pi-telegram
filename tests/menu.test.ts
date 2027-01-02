/**
 * Regression tests for Telegram menu helpers
 * Covers inline model/status/thinking menu state, callbacks, and transport payloads
 * Zones: telegram ui, pi agent
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TelegramInlineKeyboardMarkup } from "../lib/keyboard.ts";

import { createTelegramActivityVerbosityRuntime } from "../lib/activity-verbosity.ts";
import {
  createTelegramConfigControls,
  createTelegramConfigStore,
} from "../lib/config.ts";
import { createTelegramQueueMenuRuntime } from "../lib/menu-queue.ts";
import * as Queue from "../lib/queue.ts";
import { createTelegramMenuDelivery } from "../lib/menu-model.ts";
import { createTelegramButtonActionStore } from "../lib/outbound-buttons.ts";
import {
  buildTelegramSettingsMenuReplyMarkup,
  buildTimeInjectionModeSettingsReplyMarkup,
  buildTimeInjectionModeSettingsText,
  buildVoiceReplyModeSettingsReplyMarkup,
  buildVoiceReplyModeSettingsText,
  createTelegramSettingsMenuRuntime,
} from "../lib/menu-settings.ts";
import {
  applyTelegramModelPageSelection,
  applyTelegramModelScopeSelection,
  buildModelMenuReplyMarkup,
  buildModelPageMenuReplyMarkup,
  buildStatusReplyMarkup,
  buildTelegramModelCallbackPlan,
  buildTelegramModelMenuRenderPayload,
  buildTelegramModelMenuState,
  buildTelegramModelMenuStateRuntime,
  buildTelegramModelPageMenuRenderPayload,
  buildTelegramStatusMenuRenderPayload,
  buildTelegramThinkingMenuRenderPayload,
  buildThinkingMenuReplyMarkup,
  buildThinkingMenuText,
  createTelegramMenuActionRuntime,
  createTelegramMenuCallbackHandler,
  createTelegramMenuCallbackHandlerForContext,
  createTelegramModelMenuRuntime,
  createTelegramModelMenuStateBuilder,
  formatScopedModelButtonText,
  getModelMenuItems,
  getStoredTelegramModelMenuState,
  getTelegramModelMenuPage,
  getTelegramModelSelection,
  handleStoredTelegramMenuCallback,
  handleTelegramMenuCallbackEntry,
  handleTelegramMenuCallbackRuntime,
  handleTelegramModelMenuCallbackAction,
  handleTelegramStatusMenuCallbackAction,
  handleTelegramThinkingMenuCallbackAction,
  MODEL_MENU_TITLE,
  MODEL_PAGE_MENU_TITLE,
  openTelegramModelMenu,
  openTelegramStatusMenu,
  resolveCachedTelegramModelMenuInputs,
  sendTelegramModelMenuMessage,
  sendTelegramStatusMessage,
  storeTelegramModelMenuState,
  TELEGRAM_MODEL_PAGE_SIZE,
  type TelegramModelMenuState,
  updateTelegramModelMenuMessage,
  updateTelegramStatusMessage,
  updateTelegramThinkingMenuMessage,
} from "../lib/menu.ts";
import type { MenuModel, ThinkingLevel } from "../lib/model.ts";

for (const revoke of [false, true]) {
  test(`Menu delivery fence retains captured adapters and ${revoke ? "refuses" : "accepts"} replaced options`, async () => {
    let current = true, sends = 0, stored = 0;
    const assertAuthority = () => { if (!current) throw new Error("Private recipient"); };
    const options = { assertAuthority }, target = { chatId: 7, threadId: 41 };
    const deps = {
      async sendInteractiveMessage(chatId: number, _text: string, _mode: string, _markup: unknown, supplied?: {
        target?: { chatId: number; threadId?: number }; assertAuthority?: () => void;
      }) {
        sends++;
        assert.equal(chatId, 7);
        assert.deepEqual(supplied?.target, { chatId: 7, threadId: 41 });
        assert.equal(supplied?.assertAuthority, assertAuthority);
        return 99;
      },
      storeModelMenuState(state: TelegramModelMenuState) { stored++; assert.equal(state.threadId, 41); },
    };
    const delivery = createTelegramMenuDelivery(target, options, deps);
    target.chatId = 99; target.threadId = 99; options.assertAuthority = () => {};
    deps.sendInteractiveMessage = async () => assert.fail("Captured adapter cannot be replaced");
    deps.storeModelMenuState = () => assert.fail("Captured state publisher cannot be replaced");
    current = !revoke;
    const send = delivery.sendInteractiveMessage(99, "menu", "html", { inline_keyboard: [] });
    if (revoke) await assert.rejects(send, { name: "TelegramApiAuthorityError", requestIssued: false });
    else {
      assert.equal(await send, 99);
      delivery.storeModelMenuState({ chatId: 7, threadId: 41, messageId: 99, mode: "status", page: 0,
        scope: "all", scopedModels: [], allModels: [] });
    }
    assert.deepEqual([sends, stored], revoke ? [0, 0] : [1, 1]);
  });
}
test("Selected status checks the original recipient inside bounded entry after rendering, before sending", async () => {
  for (const mode of ["current", "replaced", "missing"] as const) {
    const ready = Promise.withResolvers<void>();
    let rendered = false, inFrame = false, current = true, sends = 0;
    const assertAuthority = () => { if (rendered) assert.ok(inFrame); };
    const delivery = createTelegramMenuDelivery({ chatId: 7, threadId: 41 }, { assertAuthority }, {
      async sendInteractiveMessage() { assert.equal(inFrame, false); sends++; return 99; },
      storeModelMenuState() { assert.fail(); },
    }, {
      assertAuthority, isCurrent: () => current,
      async observe(check?: () => void) {
        if (!check) return;
        await ready.promise;
        if (mode === "missing") return;
        inFrame = true;
        try { check(); } finally { inFrame = false; }
        if (mode === "replaced") current = false;
      },
    });
    rendered = true;
    const result = delivery.sendInteractiveMessage(7, "menu", "html", { inline_keyboard: [] });
    assert.equal(sends, 0);
    ready.resolve();
    if (mode === "current") assert.equal(await result, 99);
    else await assert.rejects(result, { name: "TelegramApiAuthorityError", requestIssued: false });
    assert.equal(sends, mode === "current" ? 1 : 0);
  }
});

test("Selected status publication waits for the captured proof without replaying the send or adopting a successor", async () => {
  for (const replace of [false, true]) {
    const afterSend = Promise.withResolvers<void>(), beforeStore = Promise.withResolvers<void>();
    let sent = 0, stored = 0, proofs = 0, current = true;
    const assertAuthority = () => { assert.equal(sent, 0, "No synchronous recipient read after selected issuance"); };
    const delivery = createTelegramMenuDelivery({ chatId: 7, threadId: 41 }, { assertAuthority }, {
      async sendInteractiveMessage() { sent++; return 99; },
      storeModelMenuState() { stored++; },
    }, {
      assertAuthority,
      isCurrent: () => current,
      observe(check?: () => void) {
        if (check) return check();
        return [afterSend.promise, beforeStore.promise][proofs++];
      },
    });
    const reply = delivery.sendInteractiveMessage(7, "menu", "html", { inline_keyboard: [] });
    await Promise.resolve();
    assert.deepEqual([sent, proofs, stored], [1, 1, 0]);
    afterSend.resolve();
    assert.equal(await reply, 99);
    const publication = delivery.storeModelMenuState(createMenuState(99, { chatId: 7, threadId: 41, mode: "status" }));
    assert.ok(publication);
    assert.equal(stored, 0);
    current = !replace;
    beforeStore.resolve();
    if (replace) await assert.rejects(publication, { name: "TelegramApiAuthorityError", requestIssued: true });
    else await publication;
    assert.deepEqual([sent, proofs, stored], replace ? [1, 2, 0] : [1, 3, 1]);
  }
});

import type { TelegramQueueItem } from "../lib/queue.ts";
import { createTelegramExtensionSectionRegistry } from "../lib/sections.ts";

function createMenuState<TModel extends MenuModel = MenuModel>(
  messageId: number,
  overrides: Partial<TelegramModelMenuState<TModel>> = {},
): TelegramModelMenuState<TModel> {
  return {
    chatId: 1,
    messageId,
    page: 0,
    scope: "scoped",
    scopedModels: [],
    allModels: [],
    scopedModelPatterns: [],
    canMutateScope: true,
    mode: "model",
    ...overrides,
  };
}

function createMenuModel(
  provider: string,
  id: string,
  reasoning?: boolean,
): MenuModel {
  return reasoning === undefined
    ? { provider, id }
    : { provider, id, reasoning };
}

test("System menus retain sixty messages across modes and evict the least recently accessed", t => {
  t.mock.timers.enable({ apis: ["Date"] }); t.mock.timers.setTime(1000);
  const runtime = createTelegramModelMenuRuntime();
  const modes = ["status", "model", "thinking", "queue", "settings"] as const;
  for (let i = 1; i <= 60; i++) runtime.storeState(createMenuState(i, { mode: modes[i % modes.length]! }));
  assert.equal(runtime.getState(1, 1)?.messageId, 1);
  runtime.storeState(createMenuState(61));
  assert.equal(runtime.getState(2, 1), undefined);
  assert.equal(runtime.getState(1, 1)?.messageId, 1);
  for (let i = 3; i <= 61; i++) assert.equal(runtime.getState(i, 1)?.messageId, i);
});

test("System menus and callback association capacities are independent", () => {
  const menus = createTelegramModelMenuRuntime(), callbacks = createTelegramButtonActionStore();
  for (let i = 1; i <= 60; i++) menus.storeState(createMenuState(i));
  const keys = Array.from({ length: 61 }, (_, index) => callbacks.register({ text: String(index), prompt: String(index) }));
  for (let i = 1; i <= 60; i++) assert.equal(menus.getState(i, 1)?.messageId, i);
  assert.equal(keys.filter(key => callbacks.resolve(key)).length, 60);
});

test("Menu idle TTL slides for one hour independently from an explicit fixed callback expiry", t => {
  t.mock.timers.enable({ apis: ["Date"] }); t.mock.timers.setTime(1000);
  const menus = createTelegramModelMenuRuntime(), callbacks = createTelegramButtonActionStore({ ttlMs: 60 * 60_000 });
  const key = callbacks.register({ text: "A", prompt: "A" });
  menus.storeState(createMenuState(1)); menus.storeState(createMenuState(2));
  t.mock.timers.setTime(1000 + 59 * 60_000);
  assert.equal(menus.getState(1, 1)?.messageId, 1);
  t.mock.timers.setTime(1000 + 61 * 60_000);
  assert.equal(menus.getState(2, 1), undefined);
  assert.equal(menus.getState(1, 1)?.messageId, 1);
  assert.equal(callbacks.resolve(key), undefined, "Opening a system menu cannot renew a prompt button");
  t.mock.timers.setTime(1000 + 122 * 60_000);
  assert.equal(menus.getState(1, 1), undefined);
});

test("Menu helpers store, refresh, prune, and bound model menu state", () => {
  const menus = new Map();
  storeTelegramModelMenuState(menus, createMenuState(1), {
    maxAgeMs: 100,
    maxStoredMenus: 2,
    now: 1000,
  });
  storeTelegramModelMenuState(menus, createMenuState(2), {
    maxAgeMs: 100,
    maxStoredMenus: 2,
    now: 1010,
  });
  assert.equal(
    getStoredTelegramModelMenuState(menus, 1, {
      maxAgeMs: 100,
      maxStoredMenus: 2,
      now: 1020,
    })?.messageId,
    1,
  );
  storeTelegramModelMenuState(menus, createMenuState(3), {
    maxAgeMs: 100,
    maxStoredMenus: 2,
    now: 1030,
  });
  assert.equal(menus.has("1:2"), false);
  assert.equal(menus.has("1:1"), true);
  assert.equal(menus.has("1:3"), true);
  assert.equal(
    getStoredTelegramModelMenuState(menus, 1, {
      maxAgeMs: 10,
      maxStoredMenus: 2,
      now: 1050,
    }),
    undefined,
  );
});

test("Menu helpers scope stored model menu state by chat and message", () => {
  const menus = new Map();
  storeTelegramModelMenuState(
    menus,
    { ...createMenuState(1), chatId: 10, note: "chat-10" },
    { maxAgeMs: 100, maxStoredMenus: 5, now: 1000 },
  );
  storeTelegramModelMenuState(
    menus,
    { ...createMenuState(1), chatId: 20, note: "chat-20" },
    { maxAgeMs: 100, maxStoredMenus: 5, now: 1000 },
  );

  assert.equal(
    getStoredTelegramModelMenuState(
      menus,
      1,
      { maxAgeMs: 100, maxStoredMenus: 5, now: 1010 },
      20,
    )?.note,
    "chat-20",
  );
  assert.equal(
    getStoredTelegramModelMenuState(
      menus,
      1,
      { maxAgeMs: 100, maxStoredMenus: 5, now: 1010 },
      10,
    )?.note,
    "chat-10",
  );
});

test("Menu helpers resolve and reuse cached model menu inputs", async () => {
  const model = { provider: "test", id: "alpha" };
  let reloadCount = 0;
  const resolved = await resolveCachedTelegramModelMenuInputs(undefined, {
    cacheTtlMs: 100,
    now: 1000,
    reloadSettings: async () => {
      reloadCount += 1;
    },
    refreshAvailableModels: () => [model],
    getConfiguredScopedModelPatterns: () => ["configured"],
    getCliScopedModelPatterns: () => ["cli"],
  });
  assert.deepEqual(resolved, {
    expiresAt: 1100,
    availableModels: [model],
    configuredScopedModelPatterns: ["cli"],
    cliScopedModelPatterns: ["cli"],
  });
  assert.equal(reloadCount, 1);
  assert.equal(
    await resolveCachedTelegramModelMenuInputs(resolved, {
      cacheTtlMs: 100,
      now: 1099,
      reloadSettings: async () => {
        reloadCount += 1;
      },
      refreshAvailableModels: () => [],
      getConfiguredScopedModelPatterns: () => [],
      getCliScopedModelPatterns: () => undefined,
    }),
    resolved,
  );
  assert.equal(reloadCount, 1);
});

test("Menu runtime controller owns stored state and cached inputs", async () => {
  let reloadCount = 0;
  let refreshCount = 0;
  const model = createMenuModel("openai", "gpt-5");
  const runtime = createTelegramModelMenuRuntime({
    maxAgeMs: 100,
    maxStoredMenus: 2,
  });
  runtime.storeState(createMenuState(11));
  assert.equal(runtime.getState(11)?.messageId, 11);
  const firstState = await runtime.buildState({
    chatId: 42,
    activeModel: model,
    ctx: {
      modelRegistry: {
        refresh: () => {
          refreshCount += 1;
        },
        getAvailable: () => [model],
      },
    },
    reloadSettings: async () => {
      reloadCount += 1;
    },
    getConfiguredScopedModelPatterns: () => ["openai/gpt-5"],
  });
  const secondState = await runtime.buildState({
    chatId: 42,
    activeModel: model,
    ctx: {
      modelRegistry: {
        refresh: () => {
          refreshCount += 1;
        },
        getAvailable: () => [model],
      },
    },
    reloadSettings: async () => {
      reloadCount += 1;
    },
    getConfiguredScopedModelPatterns: () => ["openai/gpt-5"],
  });
  assert.equal(firstState.chatId, 42);
  assert.equal(secondState.chatId, 42);
  assert.equal(reloadCount, 1);
  assert.equal(refreshCount, 1);
  runtime.clearCachedInputs();
  assert.equal(runtime.getState(11)?.messageId, 11);
  runtime.clear();
  assert.equal(runtime.getState(11), undefined);
});

test("Menu state builder wires runtime to settings and model-registry ports", async () => {
  let createdForCwd = "";
  let reloadCount = 0;
  let refreshCount = 0;
  const model = createMenuModel("openai", "gpt-5");
  const runtime = createTelegramModelMenuRuntime<typeof model>();
  const getModelMenuState = createTelegramModelMenuStateBuilder({
    runtime,
    createSettingsManager: async (cwd) => {
      createdForCwd = cwd;
      return {
        reload: async () => {
          reloadCount += 1;
        },
        getEnabledModels: () => ["openai/gpt-5"],
      };
    },
    getActiveModel: () => model,
  });
  const state = await getModelMenuState(42, {
    cwd: "/tmp/project",
    modelRegistry: {
      refresh: () => {
        refreshCount += 1;
      },
      getAvailable: () => [model],
    },
  });
  assert.equal(createdForCwd, "/tmp/project");
  assert.equal(reloadCount, 1);
  assert.equal(refreshCount, 1);
  assert.equal(state.chatId, 42);
  assert.deepEqual(
    state.scopedModels.map((entry) => entry.model.id),
    ["gpt-5"],
  );
});

test("Menu state builder supports settings managers without reload", async () => {
  const model = createMenuModel("openai", "gpt-5");
  const runtime = createTelegramModelMenuRuntime<typeof model>();
  const getModelMenuState = createTelegramModelMenuStateBuilder({
    runtime,
    createSettingsManager: () => ({
      getEnabledModels: () => ["openai/gpt-5"],
    }),
    getActiveModel: () => model,
  });

  const state = await getModelMenuState(42, {
    cwd: "/tmp/project",
    modelRegistry: {
      refresh: () => {},
      getAvailable: () => [model],
    },
  });

  assert.deepEqual(
    state.scopedModels.map((entry) => entry.model.id),
    ["gpt-5"],
  );
});

test("Menu runtime builds menu state from settings and model-registry ports", async () => {
  let reloadCount = 0;
  let refreshCount = 0;
  const model = createMenuModel("openai", "gpt-5");
  const result = await buildTelegramModelMenuStateRuntime({
    chatId: 42,
    activeModel: model,
    cachedInputs: undefined,
    cacheTtlMs: 5_000,
    ctx: {
      modelRegistry: {
        refresh: () => {
          refreshCount += 1;
        },
        getAvailable: () => [model],
      },
    },
    reloadSettings: async () => {
      reloadCount += 1;
    },
    getConfiguredScopedModelPatterns: () => ["configured"],
    getCliScopedModelPatterns: () => ["openai/gpt-5"],
  });
  assert.equal(reloadCount, 1);
  assert.equal(refreshCount, 1);
  assert.equal(result.state.chatId, 42);
  assert.deepEqual(
    result.state.allModels.map((entry) => entry.model.id),
    ["gpt-5"],
  );
  assert.deepEqual(result.cachedInputs.availableModels, [model]);
});

test("Menu helpers expose UI constants", () => {
  assert.equal(MODEL_MENU_TITLE, "<b>🤖 Choose a model:</b>");
  assert.equal(MODEL_PAGE_MENU_TITLE, "<b>Choose a page:</b>");
  assert.equal(TELEGRAM_MODEL_PAGE_SIZE, 6);
});

test("Menu helpers build model menu state", () => {
  const modelA = createMenuModel("openai", "gpt-5", true);
  const modelB = createMenuModel("anthropic", "claude-3", false);
  const state = buildTelegramModelMenuState({
    chatId: 1,
    activeModel: modelA,
    availableModels: [modelA, modelB],
    configuredScopedModelPatterns: ["missing-model"],
    cliScopedModelPatterns: ["missing-model"],
  });
  assert.equal(state.chatId, 1);
  assert.equal(state.scope, "all");
  assert.match(state.note ?? "", /No CLI scoped models matched/);
});

test("Menu helpers apply menu mutations and resolve model selections", () => {
  const modelA = createMenuModel("openai", "gpt-5", true);
  const state = createMenuState(2, {
    scope: "all",
    scopedModels: [{ model: modelA, thinkingLevel: "high" }],
    allModels: [{ model: modelA }],
    mode: "status",
  });
  assert.equal(applyTelegramModelScopeSelection(state, "scoped"), "changed");
  assert.equal(state.scope, "scoped");
  assert.equal(applyTelegramModelScopeSelection(state, "scoped"), "unchanged");
  assert.equal(applyTelegramModelScopeSelection(state, "bad"), "invalid");
  assert.equal(applyTelegramModelPageSelection(state, "2"), "changed");
  assert.equal(state.page, 2);
  assert.equal(applyTelegramModelPageSelection(state, "2"), "unchanged");
  assert.equal(applyTelegramModelPageSelection(state, "bad"), "invalid");
  assert.deepEqual(getTelegramModelSelection(state, "bad"), {
    kind: "invalid",
  });
  assert.deepEqual(getTelegramModelSelection(state, "9"), { kind: "missing" });
  assert.equal(getTelegramModelSelection(state, "0").kind, "selected");
});

test("Menu helpers omit pagination controls for one-page unscoped model lists", () => {
  const modelA = createMenuModel("openai", "gpt-5");
  const modelB = createMenuModel("openai", "gpt-5-mini");
  const state = createMenuState<MenuModel>(2, {
    scope: "all",
    scopedModels: [],
    allModels: [{ model: modelA }, { model: modelB }],
  });
  const markup = buildModelMenuReplyMarkup(state, modelA, 6);
  assert.deepEqual(
    markup.inline_keyboard.map((row) =>
      row.map((button) => button.callback_data),
    ),
    [["menu:back"], ["model:open:0"], ["model:open:1"]],
  );
});

test("Menu helpers derive normalized menu pages without mutating state", () => {
  const modelA = createMenuModel("openai", "gpt-5");
  const modelB = createMenuModel("anthropic", "claude-3");
  const state = createMenuState<MenuModel>(2, {
    page: 99,
    scope: "all",
    allModels: [{ model: modelA }, { model: modelB }],
  });
  const menuPage = getTelegramModelMenuPage(state, 1);
  assert.equal(menuPage.page, 1);
  assert.equal(menuPage.pageCount, 2);
  assert.equal(menuPage.start, 1);
  assert.deepEqual(menuPage.items, [{ model: modelB }]);
  assert.equal(state.page, 99);
  const markup = buildModelMenuReplyMarkup(state, modelA, 1);
  assert.equal(markup.inline_keyboard[0]?.[0]?.text, "⬆️ Main menu");
  assert.equal(markup.inline_keyboard[0]?.[0]?.callback_data, "menu:back");
  assert.equal(markup.inline_keyboard[1]?.[1]?.text, "2/2");
  assert.equal(markup.inline_keyboard[1]?.[1]?.callback_data, "model:pages");
  assert.equal(state.page, 99);
});

test("Menu helpers build model page selector markup and payloads", () => {
  const models = Array.from({ length: 31 }, (_unused, index) =>
    createMenuModel("test", `model-${index + 1}`),
  );
  const state = createMenuState<MenuModel>(2, {
    page: 1,
    scope: "all",
    allModels: models.map((model) => ({ model })),
    mode: "model-pages",
  });
  const markup = buildModelPageMenuReplyMarkup(state, TELEGRAM_MODEL_PAGE_SIZE);
  const payload = buildTelegramModelPageMenuRenderPayload(state);
  assert.equal(markup.inline_keyboard[0]?.[0]?.text, "⬆️ Back");
  assert.equal(
    markup.inline_keyboard[0]?.[0]?.callback_data,
    "model:pages:back",
  );
  assert.deepEqual(
    markup.inline_keyboard[1]?.map((button) => button.text),
    ["1", "🟣 2", "3", "4"],
  );
  assert.deepEqual(
    markup.inline_keyboard[2]?.map((button) => button.text),
    ["5", "6"],
  );
  assert.equal(payload.nextMode, "model-pages");
  assert.equal(payload.text, "<b>Choose a page:</b>");
  assert.equal(payload.mode, "html");
});

test("Menu helpers build model callback plans for paging, page menu, selection, and restart modes", () => {
  const modelA = createMenuModel("openai", "gpt-5", true);
  const modelB = createMenuModel("anthropic", "claude-3", false);
  const state = createMenuState<MenuModel>(2, {
    scope: "all",
    scopedModels: [{ model: modelA, thinkingLevel: "high" }],
    allModels: [{ model: modelA }, { model: modelB }],
  });
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pages",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "update-menu" },
  );
  assert.equal(state.mode, "model-pages");
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pages:back",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "update-menu" },
  );
  assert.equal(state.mode, "model");
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:open:1",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "update-menu" },
  );
  assert.equal(state.mode, "model-detail");
  assert.equal(state.selectedModelIndex, 1);
  assert.equal(state.selectedModelKey, "anthropic/claude-3");
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:scope-toggle",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "persist-scope",
      patterns: ["anthropic/claude-3"],
      text: "Added to scoped models",
    },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:page:1",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "update-menu" },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick:0",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "refresh-status",
      selection: state.allModels[0],
      callbackText: "Model: gpt-5",
      shouldApplyThinkingLevel: false,
    },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick:1",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: false,
      canRestartBusyRun: true,
      hasActiveToolExecutions: true,
    }),
    {
      kind: "switch-model",
      selection: state.allModels[1],
      mode: "restart-after-tool",
      callbackText:
        "Switched to claude-3. Restarting after the current tool finishes…",
    },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick:1",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: false,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "answer", text: "Pi is busy. Send /abort, /next, or /stop" },
  );
});

test("Menu helpers keep model detail selection stable after scope changes", () => {
  const modelA = createMenuModel("openai", "gpt-5");
  const modelB = createMenuModel("anthropic", "claude-3");
  const state = createMenuState<MenuModel>(2, {
    scope: "scoped",
    scopedModels: [{ model: modelA }, { model: modelB, thinkingLevel: "high" }],
    allModels: [{ model: modelA }, { model: modelB }],
    scopedModelPatterns: ["openai/gpt-5", "anthropic/claude-3:high"],
  });
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:open:1",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    { kind: "update-menu" },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick-selected",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "switch-model",
      selection: state.scopedModels[1],
      mode: "idle",
      callbackText: "Switched to claude-3",
    },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:scope-toggle",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "persist-scope",
      patterns: ["openai/gpt-5"],
      text: "Removed from scoped models",
    },
  );
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick-selected",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "switch-model",
      selection: state.allModels[1],
      mode: "idle",
      callbackText: "Switched to claude-3",
    },
  );
});

test("Menu helpers expand wildcard scope patterns when disabling one matched model", () => {
  const modelA = createMenuModel("openai", "gpt-5");
  const modelB = createMenuModel("openai", "gpt-4");
  const modelC = createMenuModel("anthropic", "claude-3");
  const state = createMenuState<MenuModel>(2, {
    scope: "scoped",
    scopedModels: [
      { model: modelA, thinkingLevel: "high" },
      { model: modelB, thinkingLevel: "high" },
      { model: modelC },
    ],
    allModels: [{ model: modelA }, { model: modelB }, { model: modelC }],
    scopedModelPatterns: [
      "openai/*:high",
      "anthropic/claude-3",
      "future/model",
    ],
    selectedModelKey: "openai/gpt-5",
    mode: "model-detail",
  });
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:scope-disable",
      state,
      activeModel: modelA,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "persist-scope",
      patterns: ["openai/gpt-4:high", "anthropic/claude-3", "future/model"],
      text: "Removed from scoped models",
    },
  );
  assert.equal(
    state.scopedModels.some((entry) => entry.model === modelA),
    false,
  );
});

test("Menu helpers apply scoped thinking from active model detail", () => {
  const model = createMenuModel("openai", "gpt-5");
  const state = createMenuState<MenuModel>(2, {
    scope: "scoped",
    scopedModels: [{ model, thinkingLevel: "high" }],
    allModels: [{ model }],
    selectedModelIndex: 0,
    selectedModelKey: "openai/gpt-5",
    mode: "model-detail",
  });
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick-selected",
      state,
      activeModel: model,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "refresh-status",
      selection: state.scopedModels[0],
      callbackText: "Model: gpt-5",
      shouldApplyThinkingLevel: true,
    },
  );
  assert.equal(state.mode, "model");
});

test("Menu helpers send active detail selection back to model list page", () => {
  const models = Array.from({ length: 8 }, (_value, index) =>
    createMenuModel("openai", `model-${index}`),
  );
  const activeModel = models[7]!;
  const state = createMenuState<MenuModel>(2, {
    scope: "all",
    scopedModels: [],
    allModels: models.map((model) => ({ model })),
    selectedModelKey: "openai/model-7",
    mode: "model-detail",
  });
  assert.deepEqual(
    buildTelegramModelCallbackPlan({
      data: "model:pick-selected",
      state,
      activeModel,
      currentThinkingLevel: "medium",
      isIdle: true,
      canRestartBusyRun: false,
      hasActiveToolExecutions: false,
    }),
    {
      kind: "refresh-status",
      selection: state.allModels[7],
      callbackText: "Model: model-7",
      shouldApplyThinkingLevel: false,
    },
  );
  assert.equal(state.mode, "model");
  assert.equal(state.page, 1);
});

test("Menu helpers open status and model menus through runtime ports", async () => {
  const events: string[] = [];
  const model = { provider: "test", id: "alpha", reasoning: true };
  const statusState = createMenuState(0);
  await openTelegramStatusMenu({
    isIdle: () => true,
    sendBusyMessage: async () => {
      events.push("unexpected:busy-status");
    },
    getModelMenuState: async () => statusState,
    buildStatusHtml: () => "status-html",
    getActiveModel: () => model,
    getThinkingLevel: () => "medium",
    sendStatusMenu: async (state, html, activeModel, level) => {
      events.push(`status:${state.chatId}:${html}:${activeModel?.id}:${level}`);
      return 11;
    },
    storeModelMenuState: (state) => {
      events.push(`store:${state.messageId}:${state.mode}`);
    },
  });
  const modelState = createMenuState(0);
  modelState.allModels = [{ model }];
  await openTelegramModelMenu({
    isIdle: () => false,
    canOfferInFlightModelSwitch: () => true,
    sendBusyMessage: async () => {
      events.push("unexpected:busy-model");
    },
    sendNoModelsMessage: async () => {
      events.push("unexpected:no-models");
    },
    getModelMenuState: async () => modelState,
    getActiveModel: () => model,
    sendModelMenu: async (state, activeModel) => {
      events.push(`model:${state.chatId}:${activeModel?.id}`);
      return 12;
    },
    storeModelMenuState: (state) => {
      events.push(`store:${state.messageId}:${state.mode}`);
    },
  });
  assert.deepEqual(events, [
    "status:1:status-html:alpha:medium",
    "store:11:status",
    "model:1:alpha",
    "store:12:model",
  ]);
});

test("Menu helpers report model-menu busy and no-model paths", async () => {
  const events: string[] = [];
  await openTelegramStatusMenu({
    isIdle: () => false,
    sendBusyMessage: async () => {
      events.push("unexpected:busy-status");
    },
    getModelMenuState: async () => createMenuState(0),
    buildStatusHtml: () => "status",
    getActiveModel: () => undefined,
    getThinkingLevel: () => "off",
    sendStatusMenu: async () => {
      events.push("status");
      return 1;
    },
    storeModelMenuState: () => {
      events.push("store-status");
    },
  });
  await openTelegramModelMenu({
    isIdle: () => true,
    canOfferInFlightModelSwitch: () => false,
    sendBusyMessage: async () => {
      events.push("unexpected:busy-model");
    },
    sendNoModelsMessage: async () => {
      events.push("no-models");
    },
    getModelMenuState: async () => createMenuState(0),
    getActiveModel: () => undefined,
    sendModelMenu: async () => 1,
    storeModelMenuState: () => {},
  });
  await openTelegramModelMenu({
    isIdle: () => false,
    canOfferInFlightModelSwitch: () => false,
    sendBusyMessage: async () => {
      events.push("busy-model");
    },
    sendNoModelsMessage: async () => {
      events.push("unexpected:no-models");
    },
    getModelMenuState: async () => createMenuState(0),
    getActiveModel: () => undefined,
    sendModelMenu: async () => 1,
    storeModelMenuState: () => {},
  });
  assert.deepEqual(events, [
    "status",
    "store-status",
    "no-models",
    "busy-model",
  ]);
});

test("Menu helpers route callback entry states before action handlers", async () => {
  const events: string[] = [];
  await handleTelegramMenuCallbackEntry("callback-1", undefined, undefined, {
    handleStatusAction: async () => false,
    handleThinkingAction: async () => false,
    handleModelAction: async () => false,
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
  });
  await handleTelegramMenuCallbackEntry("callback-2", "menu:model", undefined, {
    handleStatusAction: async () => false,
    handleThinkingAction: async () => false,
    handleModelAction: async () => false,
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
  });
  await handleTelegramMenuCallbackEntry(
    "callback-3",
    "menu:model",
    {
      chatId: 1,
      messageId: 2,
      page: 0,
      scope: "all",
      scopedModels: [],
      allModels: [],
      mode: "status",
    },
    {
      handleStatusAction: async () => {
        events.push("status");
        return true;
      },
      handleThinkingAction: async () => false,
      handleModelAction: async () => false,
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
    },
  );
  assert.deepEqual(events, [
    "answer:",
    "answer:Interactive message expired",
    "status",
  ]);
});

test("Retired status navigation expires even with a live menu", async () => {
  for (const action of ["model", "settings", "thinking", "queue"]) {
    const answers: unknown[] = [];
    const unexpected = async () => assert.fail("Expired controls must not navigate");
    await handleTelegramMenuCallbackEntry("tap", `status:${action}`, createMenuState(2), {
      handleStatusAction: unexpected, handleThinkingAction: unexpected, handleModelAction: unexpected,
      answerCallbackQuery: async (id, message) => { answers.push([id, message]); },
    });
    assert.deepEqual(answers, [["tap", "Interactive message expired"]]);
  }
});

test("Menu helpers route stored callback queries through matching action handlers", async () => {
  const events: string[] = [];
  const state = createMenuState(2);
  await handleStoredTelegramMenuCallback(
    { id: "callback-1", data: "menu:model", message: { message_id: 2 } },
    {
      getStoredModelMenuState: (messageId) => {
        events.push(`get:${messageId}`);
        return state;
      },
      handleStatusAction: async (nextState) => {
        events.push(`status:${nextState.messageId}`);
        return true;
      },
      handleThinkingAction: async () => {
        events.push("unexpected:thinking");
        return false;
      },
      handleModelAction: async () => {
        events.push("unexpected:model");
        return false;
      },
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
    },
  );
  await handleStoredTelegramMenuCallback(
    { id: "callback-2", data: "menu:model" },
    {
      getStoredModelMenuState: (messageId) => {
        events.push(`get:${messageId ?? "none"}`);
        return undefined;
      },
      handleStatusAction: async () => false,
      handleThinkingAction: async () => false,
      handleModelAction: async () => false,
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
    },
  );
  assert.deepEqual(events, [
    "get:2",
    "status:2",
    "get:none",
    "answer:Interactive message expired",
  ]);
});

test("Menu runtime routes stored callback queries through callback action ports", async () => {
  const events: string[] = [];
  const model = createMenuModel("openai", "gpt-5", true);
  const state: TelegramModelMenuState<typeof model> = {
    ...createMenuState<typeof model>(2),
    allModels: [{ model, thinkingLevel: "high" }],
    mode: "status",
  };
  let thinkingLevel:
    "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" = "medium";
  await handleTelegramMenuCallbackRuntime(
    { id: "callback-1", data: "menu:thinking", message: { message_id: 2 } },
    { idle: true },
    {
      getStoredModelMenuState: (messageId) => {
        events.push(`get:${messageId}`);
        return state;
      },
      getActiveModel: () => model,
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (level) => {
        thinkingLevel = level;
        events.push(`thinking:${level}`);
      },
      updateStatus: () => {
        events.push("status");
      },
      updateModelMenuMessage: async () => {
        events.push("model-menu");
      },
      updateThinkingMenuMessage: async () => {
        events.push("thinking-menu");
      },
      updateStatusMessage: async () => {
        events.push("status-menu");
      },
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
      isIdle: (ctx) => ctx.idle,
      hasAbortHandler: () => true,
      hasActiveToolExecutions: () => false,
      setModel: async (nextModel) => {
        events.push(`set-model:${nextModel.id}`);
        return true;
      },
      setCurrentModel: (nextModel) => {
        events.push(`current:${nextModel.id}`);
      },
      stagePendingModelSwitch: (selection) => {
        events.push(`pending:${selection.model.id}`);
      },
      restartInterruptedTelegramTurn: (selection) => {
        events.push(`restart:${selection.model.id}`);
        return true;
      },
    },
  );
  await handleTelegramMenuCallbackRuntime(
    { id: "callback-2", data: "thinking:set:high", message: { message_id: 2 } },
    { idle: true },
    {
      getStoredModelMenuState: () => state,
      getActiveModel: () => model,
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (level) => {
        thinkingLevel = level;
        events.push(`thinking:${level}`);
      },
      updateStatus: () => {
        events.push("status");
      },
      updateModelMenuMessage: async () => {
        events.push("unexpected:model-menu");
      },
      updateThinkingMenuMessage: async () => {
        events.push("thinking-menu");
      },
      updateStatusMessage: async () => {
        events.push("status-menu");
      },
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
      isIdle: (ctx) => ctx.idle,
      hasAbortHandler: () => true,
      hasActiveToolExecutions: () => false,
      setModel: async () => true,
      setCurrentModel: () => {},
      stagePendingModelSwitch: () => {},
      restartInterruptedTelegramTurn: () => true,
    },
  );
  await handleTelegramMenuCallbackRuntime(
    { id: "callback-3", data: "model:pick:0", message: { message_id: 2 } },
    { idle: false },
    {
      getStoredModelMenuState: () => state,
      getActiveModel: () => createMenuModel("anthropic", "claude-3", true),
      getThinkingLevel: () => thinkingLevel,
      setThinkingLevel: (level) => {
        thinkingLevel = level;
        events.push(`thinking:${level}`);
      },
      updateStatus: () => {
        events.push("status");
      },
      updateModelMenuMessage: async () => {
        events.push("model-menu");
      },
      updateThinkingMenuMessage: async () => {
        events.push("unexpected:thinking-menu");
      },
      updateStatusMessage: async () => {
        events.push("status-menu");
      },
      answerCallbackQuery: async (_id, text) => {
        events.push(`answer:${text ?? ""}`);
      },
      isIdle: (ctx) => ctx.idle,
      hasAbortHandler: () => true,
      hasActiveToolExecutions: () => false,
      setModel: async (nextModel) => {
        events.push(`set-model:${nextModel.id}`);
        return true;
      },
      setCurrentModel: (nextModel) => {
        events.push(`current:${nextModel.id}`);
      },
      stagePendingModelSwitch: (selection) => {
        events.push(`pending:${selection.model.id}`);
      },
      restartInterruptedTelegramTurn: (selection) => {
        events.push(`restart:${selection.model.id}`);
        return true;
      },
    },
  );
  assert.deepEqual(events, [
    "get:2",
    "thinking-menu",
    "answer:",
    "thinking:high",
    "status",
    "thinking-menu",
    "answer:Thinking: high",
    "set-model:gpt-5",
    "current:gpt-5",
    "thinking:high",
    "status",
    "restart:gpt-5",
    "model-menu",
    "answer:Switching to gpt-5 and continuing…",
  ]);
});

test("Thinking choices remain in the same submenu until explicit Main menu navigation", async () => {
  const model = createMenuModel("openai", "gpt-5", true);
  const state = createMenuState<typeof model>(2, { mode: "status", threadId: 17 });
  let level: ThinkingLevel = "medium";
  const renders: Array<{ menuMode: typeof state.mode; text: string; markup: TelegramInlineKeyboardMarkup }> = [];
  const sets: ThinkingLevel[] = [];
  const actions = createTelegramMenuActionRuntime<{ idle: boolean }, typeof model>({
    getModelMenuState: async () => state,
    getActiveModel: () => model,
    getThinkingLevel: () => level,
    buildStatusHtml: () => "Main menu",
    storeModelMenuState: () => {},
    isIdle: () => true,
    canOfferInFlightModelSwitch: () => false,
    sendTextReply: async () => undefined,
    sendInteractiveMessage: async () => { assert.fail("Selection must edit its existing menu"); },
    editInteractiveMessage: async (chatId, messageId, text, mode, markup) => {
      assert.equal(chatId, state.chatId); assert.equal(messageId, 2); assert.equal(mode, "html");
      renders.push({ menuMode: state.mode, text, markup: markup! });
    },
  });
  const deps = {
    getStoredModelMenuState: (messageId?: number, chatId?: number) => messageId === state.messageId && chatId === state.chatId ? state : undefined,
    getActiveModel: () => model, getThinkingLevel: () => level,
    setThinkingLevel: (next: ThinkingLevel) => { level = next; sets.push(next); },
    updateStatus: () => {},
    updateModelMenuMessage: actions.updateModelMenuMessage,
    updateThinkingMenuMessage: actions.updateThinkingMenuMessage,
    updateStatusMessage: actions.updateStatusMessage,
    answerCallbackQuery: async () => {},
    isIdle: (ctx: { idle: boolean }) => ctx.idle,
    hasAbortHandler: () => false, hasActiveToolExecutions: () => false,
    setModel: async () => { assert.fail("Thinking selection must not select a model"); },
    setCurrentModel: () => {}, stagePendingModelSwitch: () => {}, restartInterruptedTelegramTurn: () => false,
  };
  const click = (data: string) => handleTelegramMenuCallbackRuntime({ id: data, data,
    message: { message_id: 2, message_thread_id: 17, chat: { id: state.chatId } } }, { idle: true }, deps);
  await click("menu:thinking");
  for (const next of ["high", "off", "off"] as const) {
    await click(`thinking:set:${next}`);
    assert.equal(state.mode, "thinking", "Choosing a level must not navigate to the root");
    const last = renders.at(-1)!;
    assert.equal(last.text, buildThinkingMenuText());
    assert.deepEqual(last.markup, buildThinkingMenuReplyMarkup(next));
    assert.equal(state.threadId, 17);
  }
  assert.deepEqual(sets, ["high", "off", "off"]);
  assert.equal(renders.some(render => render.menuMode === "status"), false);
  await click("menu:back");
  assert.equal(state.mode, "status");
  assert.equal(renders.at(-1)?.text, "Main menu");
  assert.deepEqual(renders.at(-1)?.markup, buildStatusReplyMarkup(model, "off"));
});

test("Menu callback handler captures runtime ports", async () => {
  const events: string[] = [];
  const state: TelegramModelMenuState = createMenuState(2);
  const handleCallback = createTelegramMenuCallbackHandler<
    { id: string; data?: string; message?: { message_id?: number } },
    { idle: boolean }
  >({
    getStoredModelMenuState: () => state,
    getActiveModel: () => createMenuModel("openai", "gpt-5"),
    getThinkingLevel: () => "medium",
    setThinkingLevel: (level) => {
      events.push(`thinking:${level}`);
    },
    updateStatus: () => {
      events.push("status");
    },
    updateModelMenuMessage: async () => {
      events.push("model-menu");
    },
    updateThinkingMenuMessage: async () => {
      events.push("thinking-menu");
    },
    updateStatusMessage: async () => {
      events.push("status-menu");
    },
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
    isIdle: (ctx) => ctx.idle,
    hasAbortHandler: () => false,
    hasActiveToolExecutions: () => false,
    setModel: async () => true,
    setCurrentModel: () => {},
    stagePendingModelSwitch: () => {},
    restartInterruptedTelegramTurn: () => false,
  });
  await handleCallback(
    { id: "callback", data: "menu:model", message: { message_id: 2 } },
    { idle: true },
  );
  assert.deepEqual(events, ["model-menu", "answer:"]);
});

test("Menu callback adapter converts active tool count into runtime booleans", async () => {
  const events: string[] = [];
  let activeToolExecutions = 1;
  const getActiveToolExecutions = () => activeToolExecutions;
  const state: TelegramModelMenuState = {
    ...createMenuState(2),
    threadId: 42,
    allModels: [
      { model: createMenuModel("openai", "gpt-5", true) },
      { model: createMenuModel("anthropic", "claude-3", false) },
    ],
  };
  const handleCallback = createTelegramMenuCallbackHandlerForContext<
    { id: string; data?: string; message?: { message_id?: number } },
    { idle: boolean }
  >({
    getStoredModelMenuState: () => state,
    getActiveModel: () => createMenuModel("openai", "gpt-5"),
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
    updateStatus: () => {},
    updateModelMenuMessage: async () => {
      events.push("model-menu");
    },
    updateThinkingMenuMessage: async () => {},
    updateStatusMessage: async () => {},
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
    isIdle: () => false,
    hasAbortHandler: () => true,
    getActiveToolExecutions,
    setModel: async () => true,
    setCurrentModel: (nextModel) => {
      events.push(`current:${nextModel.id}`);
    },
    stagePendingModelSwitch: (selection, _ctx, continuationTurn) => {
      events.push(
        `pending:${selection.model.id}:${continuationTurn.chatId}:${continuationTurn.target?.threadId}:${continuationTurn.replyToMessageId}`,
      );
    },
    restartInterruptedTelegramTurn: (
      _selection,
      _ctx,
      continuationTurn,
    ) => {
      events.push(
        `restart:${continuationTurn.chatId}:${continuationTurn.target?.threadId}:${continuationTurn.replyToMessageId}`,
      );
      return true;
    },
  });
  await handleCallback(
    { id: "callback", data: "model:pick:1", message: { message_id: 2 } },
    { idle: false },
  );
  activeToolExecutions = 0;
  await handleCallback(
    { id: "callback", data: "model:pick:1", message: { message_id: 2 } },
    { idle: false },
  );
  assert.deepEqual(events, [
    "current:claude-3",
    "pending:claude-3:1:42:2",
    "model-menu",
    "answer:Switched to claude-3. Restarting after the current tool finishes…",
    "current:claude-3",
    "restart:1:42:2",
    "model-menu",
    "answer:Switching to claude-3 and continuing…",
  ]);
});

test("Menu helpers execute model callback actions across update, switch, and restart paths", async () => {
  const events: string[] = [];
  const modelA = createMenuModel("openai", "gpt-5", true);
  const modelB = createMenuModel("anthropic", "claude-3", false);
  const state = createMenuState<MenuModel>(2, {
    scope: "all",
    allModels: [{ model: modelA }, { model: modelB }],
  });
  assert.equal(
    await handleTelegramModelMenuCallbackAction(
      "callback-1",
      {
        data: "model:page:1",
        state,
        activeModel: modelA,
        currentThinkingLevel: "medium",
        isIdle: true,
        canRestartBusyRun: false,
        hasActiveToolExecutions: false,
      },
      {
        updateModelMenuMessage: async () => {
          events.push("update-menu");
        },
        updateStatusMessage: async () => {
          events.push("status");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
        setModel: async () => true,
        setCurrentModel: (model) => {
          events.push(`current:${model.id}`);
        },
        setThinkingLevel: (level) => {
          events.push(`thinking:${level}`);
        },
        stagePendingModelSwitch: (selection) => {
          events.push(`pending:${selection.model.id}`);
        },
        restartInterruptedTelegramTurn: (selection) => {
          events.push(`restart:${selection.model.id}`);
          return true;
        },
      },
    ),
    true,
  );
  assert.equal(
    await handleTelegramModelMenuCallbackAction(
      "callback-2",
      {
        data: "model:pick:1",
        state,
        activeModel: modelA,
        currentThinkingLevel: "medium",
        isIdle: false,
        canRestartBusyRun: true,
        hasActiveToolExecutions: true,
      },
      {
        updateModelMenuMessage: async () => {
          events.push("update-menu");
        },
        updateStatusMessage: async () => {
          events.push("unexpected:status");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
        setModel: async () => true,
        setCurrentModel: (model) => {
          events.push(`current:${model.id}`);
        },
        setThinkingLevel: (level) => {
          events.push(`thinking:${level}`);
        },
        stagePendingModelSwitch: (selection) => {
          events.push(`pending:${selection.model.id}`);
        },
        restartInterruptedTelegramTurn: (selection) => {
          events.push(`restart:${selection.model.id}`);
          return true;
        },
      },
    ),
    true,
  );
  assert.equal(
    await handleTelegramModelMenuCallbackAction(
      "callback-3",
      {
        data: "model:pick:1",
        state,
        activeModel: modelA,
        currentThinkingLevel: "medium",
        isIdle: false,
        canRestartBusyRun: true,
        hasActiveToolExecutions: false,
      },
      {
        updateModelMenuMessage: async () => {
          events.push("update-menu");
        },
        updateStatusMessage: async () => {
          events.push("unexpected:status");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
        setModel: async () => true,
        setCurrentModel: (model) => {
          events.push(`current:${model.id}`);
        },
        setThinkingLevel: (level) => {
          events.push(`thinking:${level}`);
        },
        stagePendingModelSwitch: (selection) => {
          events.push(`pending:${selection.model.id}`);
        },
        restartInterruptedTelegramTurn: (selection) => {
          events.push(`restart:${selection.model.id}`);
          return true;
        },
      },
    ),
    true,
  );
  assert.equal(events[0], "update-menu");
  assert.equal(events[1], "answer:");
  assert.equal(events[2], "current:claude-3");
  assert.equal(events[3], "pending:claude-3");
  assert.equal(events[4], "update-menu");
  assert.equal(
    events[5],
    "answer:Switched to claude-3. Restarting after the current tool finishes…",
  );
  assert.equal(events[6], "current:claude-3");
  assert.equal(events[7], "restart:claude-3");
  assert.equal(events[8], "update-menu");
  assert.equal(events[9], "answer:Switching to claude-3 and continuing…");
});

test("Menu helpers handle status and thinking callback actions", async () => {
  const events: string[] = [];
  const reasoningModel = createMenuModel("openai", "gpt-5", true);
  const plainModel = createMenuModel("openai", "gpt-4o", false);
  assert.equal(
    await handleTelegramStatusMenuCallbackAction(
      "callback-1",
      "menu:model",
      reasoningModel,
      {
        updateModelMenuMessage: async () => {
          events.push("menu:model");
        },
        updateThinkingMenuMessage: async () => {
          events.push("menu:thinking");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
      },
    ),
    true,
  );
  assert.equal(
    await handleTelegramThinkingMenuCallbackAction(
      "callback-2",
      "thinking:set:high",
      reasoningModel,
      {
        setThinkingLevel: (level) => {
          events.push(`set:${level}`);
        },
        getCurrentThinkingLevel: () => "high",
        updateThinkingMenuMessage: async () => {
          events.push("thinking:update");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
      },
    ),
    true,
  );
  assert.equal(
    await handleTelegramStatusMenuCallbackAction(
      "callback-3",
      "menu:thinking",
      plainModel,
      {
        updateModelMenuMessage: async () => {
          events.push("unexpected:model");
        },
        updateThinkingMenuMessage: async () => {
          events.push("unexpected:thinking");
        },
        answerCallbackQuery: async (_id, text) => {
          events.push(`answer:${text ?? ""}`);
        },
      },
    ),
    true,
  );
  assert.equal(events[0], "menu:model");
  assert.equal(events[1], "answer:");
  assert.equal(events[2], "set:high");
  assert.equal(events[3], "thinking:update");
  assert.equal(events[4], "answer:Thinking: high");
  assert.equal(events[5], "answer:This model has no reasoning controls");
});

test("Menu helpers build pure render payloads before transport", () => {
  const modelA = createMenuModel("openai", "gpt-5", true);
  const state = createMenuState(2, {
    scope: "all",
    allModels: [{ model: modelA }],
    mode: "status",
  });
  const modelPayload = buildTelegramModelMenuRenderPayload(state, modelA);
  const thinkingPayload = buildTelegramThinkingMenuRenderPayload(
    modelA,
    "medium",
  );
  const statusPayload = buildTelegramStatusMenuRenderPayload(
    "<b>Status</b>",
    modelA,
    "medium",
  );
  assert.equal(modelPayload.nextMode, "model");
  assert.equal(modelPayload.text, "<b>🤖 Choose a model:</b>");
  assert.equal(modelPayload.mode, "html");
  const pageState = createMenuState(3, {
    scope: "all",
    allModels: [{ model: modelA }],
    mode: "model-pages",
  });
  const pagePayload = buildTelegramModelMenuRenderPayload(pageState, modelA);
  assert.equal(pagePayload.nextMode, "model-pages");
  assert.equal(pagePayload.text, "<b>Choose a page:</b>");
  assert.equal(pagePayload.mode, "html");
  assert.equal(thinkingPayload.nextMode, "thinking");
  assert.equal(thinkingPayload.text, "<b>🧠 Choose a thinking level:</b>");
  assert.equal(thinkingPayload.mode, "html");
  assert.equal(statusPayload.nextMode, "status");
  assert.equal(statusPayload.text, "<b>Status</b>");
  assert.equal(statusPayload.mode, "html");
  assert.equal(state.mode, "status");
});

test("Menu action runtime opens and updates interactive menu messages", async () => {
  const events: string[] = [];
  let idle = true;
  const modelA = createMenuModel("openai", "gpt-5", true);
  const state = createMenuState<typeof modelA>(2, {
    scope: "all",
    allModels: [{ model: modelA }],
    mode: "status",
  });
  const runtime = createTelegramMenuActionRuntime<string, typeof modelA>({
    getModelMenuState: async () => state,
    getActiveModel: () => modelA,
    getThinkingLevel: () => "medium",
    buildStatusHtml: (ctx) => `<b>Status ${ctx}</b>`,
    storeModelMenuState: (nextState) => {
      events.push(`store:${nextState.messageId}`);
    },
    isIdle: () => idle,
    canOfferInFlightModelSwitch: () => false,
    sendTextReply: async (_chatId, _replyToMessageId, text, options) => {
      events.push(`text:${options?.parseMode}:${text}`);
    },
    editInteractiveMessage: async (chatId, messageId, text, mode) => {
      events.push(`edit:${chatId}:${messageId}:${mode}:${text}`);
    },
    sendInteractiveMessage: async (chatId, text, mode) => {
      events.push(`send:${chatId}:${mode}:${text}`);
      return 99;
    },
  });
  await runtime.updateModelMenuMessage(state, "ctx");
  await runtime.updateThinkingMenuMessage(state, "ctx");
  await runtime.updateStatusMessage(state, "ctx");
  await runtime.sendStatusMessage(1, 2, "ctx");
  await runtime.openModelMenu(1, 2, "ctx");
  assert.equal(events[0], "edit:1:2:html:<b>🤖 Choose a model:</b>");
  assert.equal(events[1], "edit:1:2:html:<b>🧠 Choose a thinking level:</b>");
  assert.equal(events[2], "edit:1:2:html:<b>Status ctx</b>");
  assert.equal(events[3], "send:1:html:<b>Status ctx</b>");
  assert.equal(events[4], "store:99");
  assert.equal(events[5], "send:1:html:<b>🤖 Choose a model:</b>");
  assert.equal(events[6], "store:99");

  idle = false;
  await runtime.openModelMenu(1, 2, "ctx");
  assert.equal(
    events[7],
    "text:HTML:<b>⏳ Cannot switch model while Pi is busy. Send /abort, /next, or /stop.</b>",
  );
});

test("Menu action runtime opens menus from a settings-backed state builder", async () => {
  const events: string[] = [];
  const statusMarkups: unknown[] = [];
  let pendingCancellations = 1;
  const modelA = createMenuModel("openai", "gpt-5");
  const state = createMenuState<typeof modelA>(2, {
    scope: "all",
    allModels: [{ model: modelA }],
  });
  type Ctx = {
    cwd: string;
    modelRegistry: {
      refresh: () => void;
      getAvailable: () => [typeof modelA];
    };
  };
  const getModelMenuState = createTelegramModelMenuStateBuilder<typeof modelA, Ctx>({
    runtime: {
      storeState: () => {},
      getState: () => undefined,
      clear: () => {},
      clearCachedInputs: () => {},
      buildState: async (options) => {
        await options.reloadSettings();
        events.push(
          `patterns:${options.getConfiguredScopedModelPatterns()?.length}`,
        );
        return state;
      },
    },
    createSettingsManager: (cwd) => ({
      reload: async () => {
        events.push(`reload:${cwd}`);
      },
      getEnabledModels: () => ["openai/*"],
    }),
    getActiveModel: () => modelA,
  });
  const runtime = createTelegramMenuActionRuntime<Ctx, typeof modelA>({
    getModelMenuState,
    getActiveModel: () => modelA,
    getThinkingLevel: () => "medium",
    getPendingCancellationCount: () => pendingCancellations,
    buildStatusHtml: () => "status",
    storeModelMenuState: (nextState) => {
      events.push(`store:${nextState.messageId}`);
    },
    isIdle: () => true,
    canOfferInFlightModelSwitch: () => false,
    sendTextReply: async () => {},
    editInteractiveMessage: async (_chat, _message, _text, _mode, markup) => { statusMarkups.push(markup); },
    sendInteractiveMessage: async (_chatId, text, _mode, markup) => {
      events.push(`send:${text}`);
      if (text === "status") statusMarkups.push(markup);
      return 99;
    },
  });
  await runtime.openModelMenu(1, 2, {
    cwd: "/repo",
    modelRegistry: { refresh: () => {}, getAvailable: () => [modelA] },
  });
  assert.deepEqual(events, [
    "reload:/repo",
    "patterns:1",
    "send:<b>🤖 Choose a model:</b>",
    "store:99",
  ]);
  const ctx = { cwd: "/repo", modelRegistry: { refresh: () => {}, getAvailable: (): [typeof modelA] => [modelA] } };
  await runtime.sendStatusMessage(1, 2, ctx);
  assert.match(JSON.stringify(statusMarkups.at(-1)), /Pending cancellations: 1/);
  assert.match(JSON.stringify(statusMarkups.at(-1)), /reroutecancel:review:open/);
  assert.doesNotMatch(JSON.stringify(statusMarkups.at(-1)), /Historical inputs|reroutecancel:history:/);
  pendingCancellations = 0;
  await runtime.updateStatusMessage(state, ctx);
  assert.doesNotMatch(JSON.stringify(statusMarkups.at(-1)), /reroutecancel/);
});

test("Menu helpers update and send interactive menu messages", async () => {
  const events: string[] = [];
  const modelA = createMenuModel("openai", "gpt-5", true);
  const state = createMenuState(2, {
    scope: "all",
    allModels: [{ model: modelA }],
    mode: "status",
  });
  const deps = {
    editInteractiveMessage: async (
      chatId: number,
      messageId: number,
      text: string,
      mode: "markdown" | "html" | "plain",
    ) => {
      events.push(`edit:${chatId}:${messageId}:${mode}:${text}`);
    },
    sendInteractiveMessage: async (
      chatId: number,
      text: string,
      mode: "markdown" | "html" | "plain",
    ) => {
      events.push(`send:${chatId}:${mode}:${text}`);
      return 99;
    },
  };
  await updateTelegramModelMenuMessage(state, modelA, deps);
  await updateTelegramThinkingMenuMessage(state, modelA, "medium", deps);
  await updateTelegramStatusMessage(
    state,
    "<b>Status</b>",
    modelA,
    "medium",
    deps,
  );
  const sentStatusId = await sendTelegramStatusMessage(
    state,
    "<b>Status</b>",
    modelA,
    "medium",
    deps,
  );
  const sentModelId = await sendTelegramModelMenuMessage(state, modelA, deps);
  assert.equal(sentStatusId, 99);
  assert.equal(sentModelId, 99);
  assert.equal(events[0], "edit:1:2:html:<b>🤖 Choose a model:</b>");
  assert.equal(events[1], "edit:1:2:html:<b>🧠 Choose a thinking level:</b>");
  assert.equal(events[2], "edit:1:2:html:<b>Status</b>");
  assert.equal(events[3], "send:1:html:<b>Status</b>");
  assert.equal(events[4], "send:1:html:<b>🤖 Choose a model:</b>");
});

test("Queue menu keeps main-menu navigation on top", async () => {
  const state = createMenuState(2);
  const queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "prompt",
      chatId: 1,
      replyToMessageId: 10,
      queueOrder: 1,
      queueLane: "priority",
      laneOrder: 1,
      priorityEmoji: "🕊",
      statusSummary: "queued <prompt>",
      sourceMessageIds: [10],
      queuedAttachments: [],
      content: [
        { type: "text", text: "[telegram] queued <prompt>\n\nfull body" },
      ],
      historyText: "",
    },
  ];
  const texts: string[] = [];
  const modes: string[] = [];
  const markups: TelegramInlineKeyboardMarkup[] = [];
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: {
      getQueuedItems: () => queuedItems,
      setQueuedItems: () => {},
      hasQueuedItems: () => queuedItems.length > 0,
    },
    queueMutationRuntime: {
      append: () => {},
      reorder: () => {},
      clear: () => 0,
      removeByMessageIds: () => 0,
      applyReactionByMessageId: (messageId, disposition) => {
        const result = Queue.applyTelegramQueuePromptReactionDisposition(queuedItems, messageId, disposition, 20);
        queuedItems.splice(0, queuedItems.length, ...result.items);
        return result.changed;
      },
    },
    sendInteractiveMessage: async (_chatId, text, mode, replyMarkup) => {
      texts.push(text);
      modes.push(mode);
      markups.push(replyMarkup);
      return 99;
    },
    editInteractiveMessage: async (
      _chatId,
      _messageId,
      text,
      mode,
      replyMarkup,
    ) => {
      texts.push(text);
      modes.push(mode);
      markups.push(replyMarkup);
    },
    answerCallbackQuery: async () => {},
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    updateStatusMessage: async () => {},
    updateStatus: () => {},
  });
  await runtime.openQueueMenu(1, 2, "ctx");
  await runtime.handleCallbackQuery(
    {
      id: "callback",
      data: "menu:queue",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  );
  await runtime.handleCallbackQuery(
    {
      id: "callback",
      data: "queue:pick:1:10",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  );
  await runtime.handleCallbackQuery(
    {
      id: "callback",
      data: "queue:prio-set:1:10:normal",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  );
  const [suppressedItem] = queuedItems;
  if (suppressedItem?.kind === "prompt") {
    suppressedItem.reactionSuppressionEmoji = "💩"; // Retained state projects canonical Skip, not a supported reaction alias.
  }
  await runtime.openQueueMenu(1, 2, "ctx");
  queuedItems.length = 0;
  await runtime.openQueueMenu(1, 2, "ctx");
  assert.equal(markups[0]?.inline_keyboard[0]?.[0]?.callback_data, "menu:back");
  assert.equal(markups[1]?.inline_keyboard[0]?.[0]?.callback_data, "menu:back");
  assert.deepEqual(markups[0]?.inline_keyboard[1], [
    { text: "🔄 Refresh", callback_data: "queue:refresh" },
  ]);
  assert.equal(
    markups[0]?.inline_keyboard[2]?.[0]?.text,
    "1. 👍 queued <prompt>",
  );
  assert.deepEqual(markups[2]?.inline_keyboard[1], [
    { text: "⚫️ Normal", callback_data: "queue:lane-set:1:10:normal" },
    { text: "🟣 Priority", callback_data: "queue:lane-set:1:10:priority" },
    { text: "⚫️ Steer", callback_data: "queue:lane-set:1:10:steer" },
  ]);
  assert.deepEqual(markups[2]?.inline_keyboard[2], [
    { text: "🟢 Keep", callback_data: "queue:skip-set:1:10:keep" },
    { text: "⚫️ Skip", callback_data: "queue:skip-set:1:10:skip" },
  ]);
  assert.deepEqual(markups[3]?.inline_keyboard[1], [
    { text: "🔵 Normal", callback_data: "queue:lane-set:1:10:normal" },
    { text: "⚫️ Priority", callback_data: "queue:lane-set:1:10:priority" },
    { text: "⚫️ Steer", callback_data: "queue:lane-set:1:10:steer" },
  ]);
  assert.deepEqual(markups[3]?.inline_keyboard[2], [
    { text: "🟢 Keep", callback_data: "queue:skip-set:1:10:keep" },
    { text: "⚫️ Skip", callback_data: "queue:skip-set:1:10:skip" },
  ]);
  assert.equal(
    markups[4]?.inline_keyboard[2]?.[0]?.text,
    "1̵ . 👎 queued <prompt>",
  );
  assert.deepEqual(markups[5]?.inline_keyboard, [
    [{ text: "⬆️ Main menu", callback_data: "menu:back" }],
    [{ text: "🔄 Refresh", callback_data: "queue:refresh:1" }],
  ]);
  assert.equal(texts[0], "<b>⏳ Queue:</b>");
  assert.equal(
    texts[2],
    "<b>1.</b> 👍\n<pre>[telegram] queued &lt;prompt&gt;\n\nfull body</pre>",
  );
  assert.equal(
    texts[3],
    "<b>1.</b>\n<pre>[telegram] queued &lt;prompt&gt;\n\nfull body</pre>",
  );
  assert.equal(texts[4], "<b>⏳ Queue:</b>");
  assert.equal(texts[5], "<b>⌛ Queue is empty</b>");
  assert.deepEqual(modes, ["html", "html", "html", "html", "html", "html"]);
});

test("Queue item detail renders prompt as raw preformatted HTML", async () => {
  const state = createMenuState(2);
  const longPathPrompt =
    `[telegram]\n[attachments] /home/user/.pi/agent/tmp/telegram\n` +
    `- /home/user/.pi/agent/tmp/telegram/file.txt\n${"&<>".repeat(2000)}`;
  const texts: string[] = [];
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: {
      getQueuedItems: () => [
        {
          kind: "prompt",
          chatId: 1,
          replyToMessageId: 10,
          queueOrder: 1,
          queueLane: "default",
          laneOrder: 1,
          statusSummary: "file prompt",
          sourceMessageIds: [10],
          queuedAttachments: [],
          content: [{ type: "text", text: longPathPrompt }],
          historyText: "",
        },
      ],
      setQueuedItems: () => {},
      hasQueuedItems: () => true,
    },
    queueMutationRuntime: {
      append: () => {},
      reorder: () => {},
      clear: () => 0,
      removeByMessageIds: () => 0,
      applyReactionByMessageId: () => false,
    },
    sendInteractiveMessage: async () => 99,
    editInteractiveMessage: async (_chatId, _messageId, text) => {
      texts.push(text);
    },
    answerCallbackQuery: async () => {},
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    updateStatusMessage: async () => {},
    updateStatus: () => {},
  });
  await runtime.handleCallbackQuery(
    {
      id: "callback",
      data: "queue:pick:1:10",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  );
  assert.match(texts[0] ?? "", /^<b>1\.<\/b>\n<pre>\[telegram\]/);
  assert.match(texts[0] ?? "", /\/home\/user\/\.pi\/agent\/tmp\/telegram/);
  assert.match(texts[0] ?? "", /&amp;&lt;&gt;/);
  assert.match(texts[0] ?? "", /… \[truncated\]<\/pre>$/);
  assert.ok((texts[0] ?? "").length < 4096);
});

test("Queue item Keep and Skip selectors share deferred-removal state", async () => {
  const state = createMenuState(2);
  const queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "prompt",
      chatId: 1,
      replyToMessageId: 10,
      queueOrder: 1,
      queueLane: "default",
      laneOrder: 1,
      statusSummary: "keep or skip",
      sourceMessageIds: [10],
      queuedAttachments: [],
      content: [{ type: "text", text: "[telegram] keep or skip" }],
      historyText: "",
    },
  ];
  const texts: string[] = [];
  const notices: Array<string | undefined> = [];
  const markups: TelegramInlineKeyboardMarkup[] = [];
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: {
      getQueuedItems: () => queuedItems,
      setQueuedItems: () => {},
      hasQueuedItems: () => queuedItems.length > 0,
    },
    queueMutationRuntime: {
      append: () => {},
      reorder: () => {},
      clear: () => 0,
      removeByMessageIds: () => 0,
      applyReactionByMessageId: (messageId, disposition) => {
        const result = Queue.applyTelegramQueuePromptReactionDisposition(queuedItems, messageId, disposition, 20);
        queuedItems.splice(0, queuedItems.length, ...result.items);
        return result.changed;
      },
    },
    sendInteractiveMessage: async () => 99,
    editInteractiveMessage: async (
      _chatId,
      _messageId,
      text,
      _mode,
      replyMarkup,
    ) => {
      texts.push(text);
      markups.push(replyMarkup);
    },
    answerCallbackQuery: async (_id, text) => {
      notices.push(text);
    },
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    updateStatusMessage: async () => {},
    updateStatus: () => {},
  });

  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "skip",
      data: "queue:skip-set:1:10:skip",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), true);
  assert.equal(
    queuedItems[0]?.kind === "prompt"
      ? queuedItems[0].reactionSuppressionEmoji
      : undefined,
    "👎",
  );
  assert.equal(texts[0], "<s>1</s>. 👎\n<pre>[telegram] keep or skip</pre>");
  assert.deepEqual(markups[0]?.inline_keyboard[2], [
    { text: "⚫️ Keep", callback_data: "queue:skip-set:1:10:keep" },
    { text: "🔴 Skip", callback_data: "queue:skip-set:1:10:skip" },
  ]);

  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "priority-while-skipped",
      data: "queue:prio-set:1:10:priority",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), true);
  assert.equal(queuedItems[0]?.queueLane, "priority");
  assert.equal(
    queuedItems[0]?.kind === "prompt"
      ? queuedItems[0].reactionSuppressionEmoji
      : undefined,
    "👎",
  );
  assert.deepEqual(markups[1]?.inline_keyboard[1], [
    { text: "⚫️ Normal", callback_data: "queue:lane-set:1:10:normal" },
    { text: "🟣 Priority", callback_data: "queue:lane-set:1:10:priority" },
    { text: "⚫️ Steer", callback_data: "queue:lane-set:1:10:steer" },
  ]);
  assert.deepEqual(markups[1]?.inline_keyboard[2], [
    { text: "⚫️ Keep", callback_data: "queue:skip-set:1:10:keep" },
    { text: "🔴 Skip", callback_data: "queue:skip-set:1:10:skip" },
  ]);

  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "keep",
      data: "queue:skip-set:1:10:keep",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), true);
  assert.equal(
    queuedItems[0]?.kind === "prompt"
      ? queuedItems[0].reactionSuppressionEmoji
      : "unexpected",
    undefined,
  );
  assert.equal(queuedItems[0]?.queueLane, "priority");
  assert.equal(texts[2], "<b>1.</b> 👍\n<pre>[telegram] keep or skip</pre>");
  assert.deepEqual(markups[2]?.inline_keyboard[1], [
    { text: "⚫️ Normal", callback_data: "queue:lane-set:1:10:normal" },
    { text: "🟣 Priority", callback_data: "queue:lane-set:1:10:priority" },
    { text: "⚫️ Steer", callback_data: "queue:lane-set:1:10:steer" },
  ]);
  assert.deepEqual(markups[2]?.inline_keyboard[2], [
    { text: "🟢 Keep", callback_data: "queue:skip-set:1:10:keep" },
    { text: "⚫️ Skip", callback_data: "queue:skip-set:1:10:skip" },
  ]);
  assert.deepEqual(notices, [undefined, "Prioritized", undefined]);

  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "removed-delete-action",
      data: "queue:delete:1:10",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), false);
  assert.equal(queuedItems.length, 1);
});

function createSteerMenuFixture(item: Queue.PendingTelegramTurn, pending = false) {
  const store = Queue.createTelegramQueueStore<string>(); store.setQueuedItems([item]);
  let order = 20;
  const markup: TelegramInlineKeyboardMarkup[] = [], texts: string[] = [], toasts: Array<string | undefined> = [];
  const mutation = Queue.createTelegramQueueMutationController<string>({ ...store,
    hasPendingDispatch: () => pending, allocateLaneOrder: () => ++order, updateStatus: () => {} });
  const state = createMenuState(2);
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: store, queueMutationRuntime: mutation, hasPendingDispatch: () => pending,
    sendInteractiveMessage: async () => 99,
    editInteractiveMessage: async (_chat, _message, text, _mode, keyboard) => { texts.push(text); markup.push(keyboard); },
    answerCallbackQuery: async (_id, text) => { toasts.push(text); },
    getModelMenuState: async () => state, getStoredModelMenuState: () => state,
    storeModelMenuState: () => {}, updateStatusMessage: async () => {}, updateStatus: () => {},
  });
  return { ...store, mutation, markup, texts, toasts,
    click: (data: string) => runtime.handleCallbackQuery({ id: "control", data,
      message: { chat: { id: 1 }, message_id: 2 } }, "ctx"),
  };
}

function createSteerMenuPrompt(overrides: Partial<Queue.PendingTelegramTurn> = {}): Queue.PendingTelegramTurn {
  return { kind: "prompt", chatId: 1, replyToMessageId: 10, queueOrder: 1, queueLane: "default", laneOrder: 1,
    sourceMessageIds: [10], queuedAttachments: [], content: [{ type: "text", text: "prompt" }], historyText: "prompt",
    statusSummary: "prompt", ...overrides };
}

test("A dispatched guest is inspection-only and stale Skip callbacks retain its reply owner", async () => {
  const guest = createSteerMenuPrompt({ guestQueryId: "guest", guestInlineMessageId: "inline" });
  const fixture = createSteerMenuFixture(guest, true);
  await fixture.click("queue:guest-pick:1");
  assert.deepEqual(fixture.markup.at(-1)!.inline_keyboard, [[{ text: "⬆️ Back", callback_data: "queue:list" }]]);
  assert.match(fixture.texts.at(-1)!, /Dispatch protected/);
  await fixture.click("queue:guest-skip:1");
  assert.strictEqual(fixture.getQueuedItems()[0], guest);
  assert.equal(fixture.toasts.at(-1), "Queue item is protected");
});

test("Group queue controls handle negative chat IDs without changing a same-ID private prompt", async () => {
  const dm = createSteerMenuPrompt();
  const group = createSteerMenuPrompt({ chatId: -7, surface: "group", queueOrder: 2, laneOrder: 2 });
  const fixture = createSteerMenuFixture(dm);
  fixture.setQueuedItems([dm, group]);
  await fixture.click("queue:pick:-7:10");
  assert.match(JSON.stringify(fixture.markup.at(-1)), /queue:lane-set:-7:10:priority/);
  await fixture.click("queue:lane-set:-7:10:priority");
  await fixture.click("queue:skip-set:-7:10:skip");
  const next = fixture.getQueuedItems().find(item => item.chatId === -7) as Queue.PendingTelegramTurn;
  assert.equal(next.queueLane, "priority");
  assert.equal(next.reactionSuppressionEmoji, "👎");
  assert.ok(fixture.getQueuedItems().includes(dm));
});

test("Steer menu selectors change only their axis and retain FIFO identity", async () => {
  const fixture = createSteerMenuFixture(createSteerMenuPrompt());
  await fixture.click("queue:lane-set:1:10:steer");
  const steer = fixture.getQueuedItems()[0] as Queue.PendingTelegramTurn;
  assert.equal(steer.queueOrder, 1); assert.equal(steer.queueLane, "steer");
  assert.deepEqual(fixture.markup[0]!.inline_keyboard[1]!.map(cell => cell.text), ["⚫️ Normal", "⚫️ Priority", "🟡 Steer"]);
  await fixture.click("queue:skip-set:1:10:skip");
  const skipped = fixture.getQueuedItems()[0] as Queue.PendingTelegramTurn;
  assert.equal(skipped.laneOrder, steer.laneOrder); assert.equal(skipped.queueLane, "steer");
  assert.equal(skipped.priorityEmoji, "🔥"); assert.equal(skipped.reactionSuppressionEmoji, "👎");
  await fixture.click("queue:skip-set:1:10:keep");
  assert.equal((fixture.getQueuedItems()[0] as Queue.PendingTelegramTurn).laneOrder, steer.laneOrder);
  await fixture.click("queue:prio-set:1:10:priority"); // Retained published legacy buttons still have explicit lane intent.
  const priority = fixture.getQueuedItems()[0] as Queue.PendingTelegramTurn;
  assert.equal(priority.queueLane, "priority"); assert.equal(priority.priorityEmoji, "👍");
  assert.deepEqual(fixture.markup.at(-1)!.inline_keyboard[1]!.map(cell => [cell.text, cell.callback_data]), [
    ["⚫️ Normal", "queue:lane-set:1:10:normal"],
    ["🟣 Priority", "queue:lane-set:1:10:priority"],
    ["⚫️ Steer", "queue:lane-set:1:10:steer"],
  ]);
  assert.ok(priority.laneOrder > steer.laneOrder);
  await fixture.click("queue:lane-set:1:10:normal");
  assert.equal(fixture.getQueuedItems()[0]!.queueLane, "default");
  assert.deepEqual(fixture.markup.at(-1)!.inline_keyboard[1]!.map(cell => cell.text), ["🔵 Normal", "⚫️ Priority", "⚫️ Steer"]);
  assert.deepEqual(fixture.toasts, ["Steer selected", undefined, undefined, "Prioritized", "Normal priority"]);
});

test("Legacy priority toggle reads the current lane and preserves Skip", async () => {
  const fixture = createSteerMenuFixture(createSteerMenuPrompt({ reactionSuppressionEmoji: "👎" }));
  for (const lane of ["priority", "default"]) {
    assert.equal(await fixture.click("queue:prio:1:10"), true);
    const item = fixture.getQueuedItems()[0] as Queue.PendingTelegramTurn;
    assert.equal(item.queueLane, lane);
    assert.equal(item.reactionSuppressionEmoji, "👎");
  }
  assert.deepEqual(fixture.toasts, ["Prioritized", "Normal priority"]);
});

test("Steer menus expose capacity and frozen truth without granting protected mutations", async () => {
  for (const mode of ["frozen", "pending", "capacity", "control"] as const) {
    const item = createSteerMenuPrompt({ queueLane: mode === "control" ? "control" : "steer",
      ...(mode === "frozen" ? { steerAttempted: true } : {}),
      ...(mode === "capacity" ? { content: [{ type: "text", text: "x".repeat(Queue.TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES) }] } : {}),
      ...(mode === "control" ? { sourceMessageIds: [] } : {}),
    });
    const fixture = createSteerMenuFixture(item, mode === "pending");
    await fixture.click("queue:pick:1:10");
    const before = fixture.getQueuedItems()[0];
    if (mode === "capacity") {
      assert.match(fixture.texts[0]!, /Idle Steer capacity exceeded/);
      assert.equal(fixture.markup[0]!.inline_keyboard.length, 3);
      await fixture.click("queue:lane-set:1:10:normal");
      assert.equal(fixture.getQueuedItems()[0]!.queueLane, "default");
    } else {
      assert.equal(fixture.markup[0]!.inline_keyboard.length, 1);
      if (mode !== "control") assert.match(fixture.texts[0]!, /SDK\/model use is unconfirmed/);
      await fixture.click("queue:prio-set:1:10:normal"); await fixture.click("queue:skip-set:1:10:skip");
      assert.equal(fixture.getQueuedItems()[0], before);
      if (mode === "pending") assert.equal(fixture.mutation.applyReactionByMessageId(10,
        { kind: "reaction-transition", promptLane: "default", priorityEmoji: null }, "ctx"), false);
      assert.deepEqual(fixture.toasts, [undefined, "Queue item is protected", "Queue item is protected"]);
    }
  }
});

test("Queue menu discards the selected guest prompt by queue order and dismisses its placeholder", async () => {
  const state = createMenuState(2);
  let queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "prompt",
      chatId: 0,
      replyToMessageId: 0,
      queueOrder: 21,
      queueLane: "default",
      laneOrder: 1,
      statusSummary: "first guest",
      sourceMessageIds: [],
      queuedAttachments: [],
      content: [{ type: "text", text: "first guest" }],
      historyText: "",
      guestQueryId: "guest-1",
      guestInlineMessageId: "inline-1",
    },
    {
      kind: "prompt",
      chatId: 0,
      replyToMessageId: 0,
      queueOrder: 22,
      queueLane: "default",
      laneOrder: 2,
      statusSummary: "second guest",
      sourceMessageIds: [],
      queuedAttachments: [],
      content: [{ type: "text", text: "second guest" }],
      historyText: "",
      guestQueryId: "guest-2",
      guestInlineMessageId: "inline-2",
    },
  ];
  const markups: TelegramInlineKeyboardMarkup[] = [];
  const notices: Array<string | undefined> = [];
  const dismissed: string[] = [];
  const discardedOrders: number[] = [];
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: {
      getQueuedItems: () => queuedItems,
      setQueuedItems: (items) => {
        queuedItems = items;
      },
      hasQueuedItems: () => queuedItems.length > 0,
    },
    queueMutationRuntime: {
      append: () => {},
      reorder: () => {},
      clear: () => 0,
      removeByMessageIds: () => 0,
      removeGuestPromptByQueueOrder: (queueOrder) => {
        const item = queuedItems.find((entry) => {
          return entry.kind === "prompt" && entry.queueOrder === queueOrder;
        });
        if (!item) return false;
        discardedOrders.push(queueOrder);
        queuedItems = queuedItems.filter((entry) => entry !== item);
        return true;
      },
      applyReactionByMessageId: () => false,
    },
    sendInteractiveMessage: async (_chatId, _text, _mode, replyMarkup) => {
      markups.push(replyMarkup);
      return 2;
    },
    editInteractiveMessage: async (
      _chatId,
      _messageId,
      _text,
      _mode,
      replyMarkup,
    ) => {
      markups.push(replyMarkup);
    },
    answerCallbackQuery: async (_id, text) => {
      notices.push(text);
    },
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    updateStatusMessage: async () => {},
    updateStatus: () => {},
    dismissGuestPlaceholder: async (inlineMessageId) => {
      dismissed.push(inlineMessageId);
    },
  });

  await runtime.openQueueMenu(1, 10, "ctx");
  assert.equal(
    markups[0]?.inline_keyboard[2]?.[0]?.callback_data,
    "queue:guest-pick:21",
  );
  assert.equal(
    markups[0]?.inline_keyboard[3]?.[0]?.callback_data,
    "queue:guest-pick:22",
  );
  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "pick-second-guest",
      data: "queue:guest-pick:22",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), true);
  assert.deepEqual(markups[1]?.inline_keyboard[1], [
    { text: "🔴 Skip", callback_data: "queue:guest-skip:22" },
  ]);

  assert.equal(await runtime.handleCallbackQuery(
    {
      id: "skip-second-guest",
      data: "queue:guest-skip:22",
      message: { chat: { id: 1 }, message_id: 2 },
    },
    "ctx",
  ), true);
  assert.deepEqual(discardedOrders, [22]);
  assert.deepEqual(dismissed, ["inline-2"]);
  assert.deepEqual(queuedItems.map((item) => item.queueOrder), [21]);
  assert.equal(notices.at(-1), "Guest prompt skipped");
});

test("Queue refresh rotates empty queue title", async () => {
  const state = createMenuState(2);
  const texts: string[] = [];
  const markups: TelegramInlineKeyboardMarkup[] = [];
  const runtime = createTelegramQueueMenuRuntime<string>({
    telegramQueueStore: {
      getQueuedItems: () => [],
      setQueuedItems: () => {},
      hasQueuedItems: () => false,
    },
    queueMutationRuntime: {
      append: () => {},
      reorder: () => {},
      clear: () => 0,
      removeByMessageIds: () => 0,
      applyReactionByMessageId: () => false,
    },
    sendInteractiveMessage: async (_chatId, text, _mode, replyMarkup) => {
      texts.push(text);
      markups.push(replyMarkup);
      return 99;
    },
    editInteractiveMessage: async (
      _chatId,
      _messageId,
      text,
      _mode,
      replyMarkup,
    ) => {
      texts.push(text);
      markups.push(replyMarkup);
    },
    answerCallbackQuery: async () => {},
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    updateStatusMessage: async () => {},
    updateStatus: () => {},
  });
  await runtime.openQueueMenu(1, 2, "ctx");
  await runtime.handleCallbackQuery(
    {
      id: "refresh-1",
      data: "queue:refresh:1",
      message: { chat: { id: 1 }, message_id: 99 },
    },
    "ctx",
  );
  await runtime.handleCallbackQuery(
    {
      id: "refresh-2",
      data: "queue:refresh:2",
      message: { chat: { id: 1 }, message_id: 99 },
    },
    "ctx",
  );
  assert.deepEqual(texts, [
    "<b>⌛ Queue is empty</b>",
    "<b>🫙 Still nothing in queue</b>",
    "<b>🍃 Queue remains empty</b>",
  ]);
  assert.equal(
    markups[0]?.inline_keyboard[1]?.[0]?.callback_data,
    "queue:refresh:1",
  );
  assert.equal(
    markups[1]?.inline_keyboard[1]?.[0]?.callback_data,
    "queue:refresh:2",
  );
  assert.equal(
    markups[2]?.inline_keyboard[1]?.[0]?.callback_data,
    "queue:refresh:3",
  );
});

test("Menu helpers build model, thinking, and status UI payloads", () => {
  const modelA = createMenuModel("openai", "gpt-5", true);
  const modelB = createMenuModel("anthropic", "claude-3", false);
  const state = createMenuState<MenuModel>(2, {
    scopedModels: [{ model: modelA, thinkingLevel: "high" }],
    allModels: [{ model: modelB }],
  });
  assert.deepEqual(getModelMenuItems(state), state.scopedModels);
  assert.equal(
    formatScopedModelButtonText(state.scopedModels[0], modelA),
    "🟢 openai/gpt-5 (high)",
  );
  const modelMarkup = buildModelMenuReplyMarkup(state, modelA, 6);
  state.mode = "model-detail";
  state.selectedModelKey = "openai/gpt-5";
  state.allModels = [{ model: modelA }];
  const detailPayload = buildTelegramModelMenuRenderPayload(state, modelA);
  assert.deepEqual(detailPayload.replyMarkup.inline_keyboard[1], [
    { text: "🟢 Active", callback_data: "model:pick-selected" },
  ]);
  assert.deepEqual(detailPayload.replyMarkup.inline_keyboard[2], [
    { text: "🟡 Scoped", callback_data: "model:scope-enable" },
    { text: "⚫️ All", callback_data: "model:scope-disable" },
  ]);
  const disabledDetailPayload = buildTelegramModelMenuRenderPayload(
    state,
    modelB,
  );
  assert.deepEqual(disabledDetailPayload.replyMarkup.inline_keyboard[1], [
    { text: "☑️ Activate", callback_data: "model:pick-selected" },
  ]);
  assert.equal(modelMarkup.inline_keyboard[0]?.[0]?.callback_data, "menu:back");
  assert.deepEqual(modelMarkup.inline_keyboard[1], [
    { text: "🟡 Scoped", callback_data: "model:scope:scoped" },
    { text: "⚫️ All", callback_data: "model:scope:all" },
  ]);
  assert.equal(
    modelMarkup.inline_keyboard[2]?.[0]?.callback_data,
    "model:open:0",
  );
  const thinkingText = buildThinkingMenuText();
  assert.equal(thinkingText, "<b>🧠 Choose a thinking level:</b>");
  const thinkingMarkup = buildThinkingMenuReplyMarkup("medium");
  assert.equal(thinkingMarkup.inline_keyboard[0]?.[0]?.text, "⬆️ Main menu");
  assert.equal(
    thinkingMarkup.inline_keyboard[0]?.[0]?.callback_data,
    "menu:back",
  );
  assert.deepEqual(thinkingMarkup.inline_keyboard.slice(1), [
    [{ text: "off", callback_data: "thinking:set:off" }],
    [
      { text: "minimal", callback_data: "thinking:set:minimal" },
      { text: "low", callback_data: "thinking:set:low" },
      { text: "🟢 medium", callback_data: "thinking:set:medium" },
    ],
    [
      { text: "high", callback_data: "thinking:set:high" },
      { text: "xhigh", callback_data: "thinking:set:xhigh" },
      { text: "max", callback_data: "thinking:set:max" },
    ],
  ]);
  const statusMarkup = buildStatusReplyMarkup(modelA, "medium", 3);
  const statusCallbackData = statusMarkup.inline_keyboard.flatMap((row) =>
    row.map((button) => button.callback_data),
  );
  assert.equal(statusMarkup.inline_keyboard.length, 4);
  assert.equal(
    statusMarkup.inline_keyboard[0]?.[0]?.text.startsWith("🤖 Model"),
    true,
  );
  assert.equal(
    statusMarkup.inline_keyboard[1]?.[0]?.text.startsWith("🧠 Thinking"),
    true,
  );
  assert.equal(statusMarkup.inline_keyboard[2]?.[0]?.text, "⏳ Queue: 3");
  assert.equal(statusMarkup.inline_keyboard.at(-1)?.[0]?.text, "⚙️ Settings");
  assert.equal(
    buildStatusReplyMarkup(undefined, "off", 0).inline_keyboard[1]?.[0]?.text,
    "⌛ Queue: 0",
  );
  assert.deepEqual(statusCallbackData, [
    "menu:model",
    "menu:thinking",
    "menu:queue",
    "menu:settings",
  ]);
  assert.equal(
    statusCallbackData.some((callbackData) =>
      callbackData.startsWith("status:"),
    ),
    false,
  );
  const noReasoningMarkup = buildStatusReplyMarkup(modelB, "medium");
  assert.equal(noReasoningMarkup.inline_keyboard.length, 3);
});

test("Section callback actions preserve callback thread target", async () => {
  const registry = createTelegramExtensionSectionRegistry();
  const enqueued: Array<unknown> = [];
  const opened: Array<unknown> = [];
  registry.register({
    id: "demo",
    label: "Demo",
    render: () => ({ text: "Demo" }),
    handleCallback: async (ctx) => {
      await ctx.enqueuePrompt("section prompt");
      await ctx.open({ text: "Opened" });
      return "handled" as const;
    },
  });

  await handleTelegramMenuCallbackRuntime(
    {
      id: "cb-section",
      data: "section:0:run",
      message: {
        message_id: 2,
        message_thread_id: 55,
        chat: { id: -1001 },
      },
    },
    {},
    {
      getStoredModelMenuState: () => createMenuState(2),
      getActiveModel: () => undefined,
      getThinkingLevel: () => "medium",
      setThinkingLevel: () => {},
      updateStatus: () => {},
      updateModelMenuMessage: async () => {},
      updateThinkingMenuMessage: async () => {},
      updateStatusMessage: async () => {},
      answerCallbackQuery: async () => {},
      isIdle: () => true,
      hasAbortHandler: () => false,
      hasActiveToolExecutions: () => false,
      setModel: async () => true,
      setCurrentModel: () => {},
      stagePendingModelSwitch: () => {},
      restartInterruptedTelegramTurn: () => false,
      sectionRegistry: registry,
      sendInteractiveMessage: async (
        _chatId,
        text,
        _mode,
        _markup,
        options,
      ) => {
        opened.push({ text, target: options?.target });
        return 3;
      },
      enqueueSectionPrompt: async (prompt, _ctx, target) => {
        enqueued.push({ prompt, target });
      },
    },
  );

  assert.deepEqual(enqueued, [
    { prompt: "section prompt", target: { chatId: -1001, threadId: 55 } },
  ]);
  assert.deepEqual(opened, [
    { text: "Opened", target: { chatId: -1001, threadId: 55 } },
  ]);
});

test("Settings menu exposes time injection mode selection", () => {
  assert.deepEqual(
    buildTelegramSettingsMenuReplyMarkup(false, "manual", "hidden")
      .inline_keyboard[5],
    [
      {
        text: "🕒 Time injection: hidden",
        callback_data: "settings:open:time-injection",
      },
    ],
  );
  assert.deepEqual(
    buildTelegramSettingsMenuReplyMarkup(false, "manual", "interval")
      .inline_keyboard[5],
    [
      {
        text: "🕒 Time injection: interval",
        callback_data: "settings:open:time-injection",
      },
    ],
  );
  assert.deepEqual(
    buildTimeInjectionModeSettingsReplyMarkup("hidden").inline_keyboard[1],
    [
      {
        text: "🟢 hidden",
        callback_data: "settings:set:time-injection:hidden",
      },
    ],
  );
  assert.deepEqual(
    buildTimeInjectionModeSettingsReplyMarkup("always").inline_keyboard[2],
    [
      {
        text: "🟢 always",
        callback_data: "settings:set:time-injection:always",
      },
    ],
  );
});

test("Settings menu marks voice mode selection with model-style dot", () => {
  assert.deepEqual(
    buildVoiceReplyModeSettingsReplyMarkup("manual", false).inline_keyboard[1],
    [{ text: "🟢 manual", callback_data: "settings:set:voice-reply:manual" }],
  );
  assert.deepEqual(
    buildVoiceReplyModeSettingsReplyMarkup("mirror").inline_keyboard[2],
    [{ text: "🟢 mirror", callback_data: "settings:set:voice-reply:mirror" }],
  );
  assert.deepEqual(
    buildTelegramSettingsMenuReplyMarkup(
      false,
      "manual",
      "hidden",
      undefined,
      false,
    ).inline_keyboard[3],
    [
      {
        text: "👄 Voice reply: manual",
        callback_data: "settings:open:voice-reply",
      },
    ],
  );
  assert.deepEqual(
    buildTelegramSettingsMenuReplyMarkup(false, "always", "hidden")
      .inline_keyboard[3],
    [
      {
        text: "👄 Voice reply: always",
        callback_data: "settings:open:voice-reply",
      },
    ],
  );
});

test("Settings menu rehydrates expired state before persisting and rendering voice mode", async () => {
  let mode: "manual" | "mirror" | "always" | undefined;
  let configured = false;
  const events: string[] = [];
  const runtime = createTelegramSettingsMenuRuntime({
    getModelMenuState: async (chatId) => {
      events.push(`rehydrate:${chatId}`);
      return {
        chatId,
        messageId: 0,
        mode: "model" as const,
        page: 2,
        scope: "all" as const,
        scopedModels: [],
        allModels: [],
      };
    },
    getStoredModelMenuState: () => undefined,
    storeModelMenuState: (state) => {
      events.push(`store:${state.chatId}:${state.messageId}:${state.mode}`);
    },
    editInteractiveMessage: async (chatId, messageId, text) => {
      events.push(`edit:${chatId}:${messageId}:${text.includes("mirror")}`);
    },
    sendInteractiveMessage: async () => 2,
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
    areDraftPreviewsEnabled: () => false,
    getAssistantRenderingMode: () => "rich" as const,
    getActivityVerbosity: () => "quiet" as const,
    getTimeInjectionMode: () => "hidden",
    getVoiceReplyMode: () => mode ?? "manual",
    isVoiceReplyModeConfigured: () => configured,
    isAutomaticThreadCleanupEnabled: () => true,
    setDraftPreviewsEnabled: async () => {},
    setAssistantRenderingMode: async () => {},
    setActivityVerbosity: async () => {},
    setVoiceReplyMode: async (nextMode) => {
      mode = nextMode;
      configured = nextMode !== undefined;
      events.push(`set:${nextMode}`);
    },
    setTimeInjectionMode: async () => {},
    setAutomaticThreadCleanupEnabled: async () => {},
  });

  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "cb1",
        data: "settings:set:voice-reply:mirror",
        message: { message_id: 99, chat: { id: 1 } },
      },
      {},
    ),
    true,
  );

  assert.equal(mode, "mirror");
  assert.deepEqual(events, [
    "rehydrate:1",
    "store:1:99:settings",
    "set:mirror",
    "edit:1:99:true",
    "answer:Voice reply mode: mirror",
  ]);
});

test("Settings activity callback persists through the real config store while agent work remains active", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-live-activity-setting-"));
  const configPath = join(agentDir, "telegram.json");
  const store = createTelegramConfigStore({
    agentDir,
    configPath,
    initialConfig: { assistant: { activity: "verbose" } },
  });
  const controls = createTelegramConfigControls(store);
  await store.persist();
  const activity = createTelegramActivityVerbosityRuntime({
    getActivityMode: controls.getActivityVerbosity,
    refreshActivityMode: controls.refreshActivityVerbosity,
    resolveTarget: (event) => event.target,
    captureAuthority: () => 1,
    isAuthorityActive: (authority) => authority === 1,
    sendMessage: async () => ({ message_id: 1 }),
    sendRichMessage: async () => ({ message_id: 2 }),
    editMessageText: async () => "edited",
  });
  activity.accept({
    type: "agent-start",
    activityId: "active-agent-work",
    sequence: 1,
    source: "telegram",
    target: { chatId: 1 },
    timestamp: Date.now(),
  });
  await activity.waitForIdle();
  const events: string[] = [];
  const state = {
    chatId: 1,
    messageId: 99,
    mode: "settings" as const,
    page: 0,
    scope: "all" as const,
    scopedModels: [],
    allModels: [],
  };
  const runtime = createTelegramSettingsMenuRuntime({
    reloadConfig: store.load,
    getModelMenuState: async () => state,
    getStoredModelMenuState: () => state,
    storeModelMenuState: () => {},
    editInteractiveMessage: async (_chatId, _messageId, text) => {
      events.push(`edit:${text.includes("<code>quiet</code>")}`);
    },
    sendInteractiveMessage: async () => 99,
    answerCallbackQuery: async (_id, text) => {
      events.push(`answer:${text ?? ""}`);
    },
    areDraftPreviewsEnabled: controls.areDraftPreviewsEnabled,
    getAssistantRenderingMode: controls.getAssistantRenderingMode,
    getActivityVerbosity: controls.getActivityVerbosity,
    getTimeInjectionMode: controls.getTimeInjectionMode,
    getVoiceReplyMode: controls.getVoiceReplyMode,
    isVoiceReplyModeConfigured: controls.isVoiceReplyModeConfigured,
    isAutomaticThreadCleanupEnabled: controls.isAutomaticThreadCleanupEnabled,
    setDraftPreviewsEnabled: controls.setDraftPreviewsEnabled,
    setAssistantRenderingMode: controls.setAssistantRenderingMode,
    setActivityVerbosity: controls.setActivityVerbosity,
    setVoiceReplyMode: controls.setVoiceReplyMode,
    setTimeInjectionMode: controls.setTimeInjectionMode,
    setAutomaticThreadCleanupEnabled: controls.setAutomaticThreadCleanupEnabled,
  });
  try {
    const callback = runtime.handleCallbackQuery(
      {
        id: "activity-callback",
        data: "settings:set:activity-verbosity:quiet",
        message: { message_id: 99, chat: { id: 1 } },
      },
      {},
    );
    await Promise.race([
      callback,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("Activity setting waited for active agent work")),
          2_000,
        )
      ),
    ]);
    assert.equal(controls.getActivityVerbosity(), "quiet");
    assert.deepEqual(events, ["edit:true", "answer:Activity: quiet"]);
    assert.equal(
      JSON.parse(await readFile(configPath, "utf8")).assistant.activity,
      "quiet",
    );
  } finally {
    activity.stop();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("Settings submenu headings include current values", () => {
  assert.match(
    buildTimeInjectionModeSettingsText("interval"),
    /^<b>🕒 Time injection mode:<\/b> <code>interval<\/code>/,
  );
  assert.match(
    buildVoiceReplyModeSettingsText("manual", false),
    /^<b>👄 Voice reply mode:<\/b> <code>manual<\/code>/,
  );
});
