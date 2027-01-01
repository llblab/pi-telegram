/**
 * Regression tests for Telegram settings menu helpers
 * Exercises settings text/markup, callback mutations, stale-message fallback, and runtime wiring
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as Config from "../lib/config.ts";
import * as Journal from "../lib/journal.ts";
import * as Updates from "../lib/updates.ts";

import type { TelegramThreadDisplayMode } from "../lib/config.ts";
import {
  buildAccessSettingsPage,
  buildActivityVerbositySettingsReplyMarkup,
  buildActivityVerbositySettingsText,
  buildAssistantRenderingSettingsReplyMarkup,
  buildAssistantRenderingSettingsText,
  buildAutomaticThreadCleanupSettingsReplyMarkup,
  buildAutomaticThreadCleanupSettingsText,
  buildDraftPreviewsSettingsReplyMarkup,
  buildDraftPreviewsSettingsText,
  buildInactiveThreadReviewReplyMarkup,
  buildTelegramSettingsMenuReplyMarkup,
  buildThreadDisplaySettingsReplyMarkup,
  buildThreadDisplaySettingsText,
  type TelegramSettingsMenuCallbackDeps,
  buildTelegramSettingsMenuText,
  buildTimeInjectionModeSettingsReplyMarkup,
  buildTimeInjectionModeSettingsText,
  buildVoiceReplyModeSettingsReplyMarkup,
  buildVoiceReplyModeSettingsText,
  createTelegramSettingsMenuRuntime,
  handleTelegramSettingsMenuCallbackAction,
} from "../lib/menu-settings.ts";

function getSettingsDescriptionOrder(text: string): string[] {
  return Array.from(
    text.matchAll(/<code>-<\/code> <code>([^<]+)<\/code>/gu),
    (match) => match[1]!,
  );
}

function getSettingsControlOrder(markup: {
  inline_keyboard: Array<Array<{ callback_data?: string }>>;
}): string[] {
  return markup.inline_keyboard
    .slice(1)
    .flat()
    .map((button) => {
      assert.ok(button.callback_data);
      return button.callback_data.split(":").at(-1)!;
    });
}

test("Thread display Settings offer all automatic modes and gate mutation", async () => {
  const markup = buildThreadDisplaySettingsReplyMarkup("letters");
  const root = buildTelegramSettingsMenuReplyMarkup(true, "rich", "manual", "hidden", undefined, false, false, "verbose", "names");
  assert.ok(root.inline_keyboard.flat().some((button) => button.callback_data === "settings:open:thread-display"));
  const classic = buildTelegramSettingsMenuReplyMarkup(true, "rich", "manual", "hidden");
  assert.equal(classic.inline_keyboard.flat().some((button) => button.callback_data === "settings:open:thread-display"), false);
  assert.deepEqual(getSettingsControlOrder(markup),
    ["letters", "names", "directory-title", "directory-snake"]);
  assert.deepEqual(markup.inline_keyboard.slice(1).map((row) => row[0].text),
    ["🟢 letters", "names", "directory-title", "directory-snake"]);
  const calls: string[] = [];
  let currentMode: TelegramThreadDisplayMode = "names";
  let renderedText = "";
  let fail = false;
  const deps: TelegramSettingsMenuCallbackDeps = {
    getThreadDisplayMode: () => currentMode,
    async setThreadDisplayMode(mode) {
      calls.push(`set:${mode}`);
      if (fail) throw new Error("partial failure");
      currentMode = mode;
    },
    areDraftPreviewsEnabled: () => true,
    getAssistantRenderingMode: () => "rich", getActivityVerbosity: () => "verbose",
    getTimeInjectionMode: () => "hidden", getVoiceReplyMode: () => "manual",
    isVoiceReplyModeConfigured: () => false, isAutomaticThreadCleanupEnabled: () => false,
    async setDraftPreviewsEnabled() {}, async setAssistantRenderingMode() {},
    async setActivityVerbosity() {}, async setVoiceReplyMode() {},
    async setTimeInjectionMode() {}, async setAutomaticThreadCleanupEnabled() {},
    async updateSettingsMessage(text) { renderedText = text; calls.push("update"); },
    async answerCallbackQuery(_id, text) { calls.push(text ?? "ack"); },
  };
  await handleTelegramSettingsMenuCallbackAction("q", "settings:open:thread-display", deps);
  assert.deepEqual(calls, ["update", "ack"]);
  assert.equal(renderedText, buildThreadDisplaySettingsText("names"));
  calls.length = 0;
  await handleTelegramSettingsMenuCallbackAction("q", "settings:set:thread-display:directory-snake", deps);
  assert.deepEqual(calls, ["set:directory-snake", "update", "ack"]);
  assert.equal(renderedText, buildThreadDisplaySettingsText("directory-snake"));
  calls.length = 0;
  await handleTelegramSettingsMenuCallbackAction("q", "settings:set:thread-display:names", deps);
  assert.deepEqual(calls, ["set:names", "update", "ack"]);
  assert.equal(renderedText, buildThreadDisplaySettingsText("names"));
  calls.length = 0;
  fail = true;
  await handleTelegramSettingsMenuCallbackAction("q", "settings:set:thread-display:letters", deps);
  assert.equal(calls.includes("update"), false);
  assert.match(calls.at(-1)!, /not fully applied/);
  calls.length = 0;
  await handleTelegramSettingsMenuCallbackAction("q", "settings:set:thread-display:invalid", deps);
  assert.deepEqual(calls, ["Unknown Thread display mode"]);
  calls.length = 0;
  await handleTelegramSettingsMenuCallbackAction("q", "settings:set:thread-display:letters", {
    ...deps, getThreadDisplayMode: () => undefined,
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /requires Threaded Mode/);
});

test("Settings descriptions follow visible control order", () => {
  const surfaces = [
    [
      buildAutomaticThreadCleanupSettingsText(true),
      buildAutomaticThreadCleanupSettingsReplyMarkup(true),
    ],
    [
      buildDraftPreviewsSettingsText(false),
      buildDraftPreviewsSettingsReplyMarkup(false),
    ],
    [
      buildAssistantRenderingSettingsText("rich"),
      buildAssistantRenderingSettingsReplyMarkup("rich"),
    ],
    [
      buildActivityVerbositySettingsText("verbose"),
      buildActivityVerbositySettingsReplyMarkup("verbose"),
    ],
    [
      buildVoiceReplyModeSettingsText("manual"),
      buildVoiceReplyModeSettingsReplyMarkup("manual"),
    ],
    [
      buildTimeInjectionModeSettingsText("interval"),
      buildTimeInjectionModeSettingsReplyMarkup("interval"),
    ],
  ] as const;

  for (const [text, markup] of surfaces) {
    assert.deepEqual(
      getSettingsDescriptionOrder(text),
      getSettingsControlOrder(markup),
    );
  }
});

test("Thread display detail follows the setting-card style and marks only the current option", () => {
  const values = ["letters", "names", "directory-title", "directory-snake"] as const;
  const labels = ["letters", "names", "directory-title", "directory-snake"] as const;
  for (const mode of values) {
    const text = buildThreadDisplaySettingsText(mode);
    const label = labels[values.indexOf(mode)];
    assert.ok(text.startsWith(`<b>🧵 Thread display:</b> <code>${label}</code>\n`));
    assert.deepEqual(getSettingsDescriptionOrder(text), labels);
    assert.equal((text.match(/\(default\)/gu) ?? []).length, 1);
    assert.match(text, /Choose how this bot profile labels Telegram tabs and Pi terminal status\. Each slot is unique across this bot profile\./u);
    assert.match(text, /<code>letters<\/code> \(default\):/u);
    assert.doesNotMatch(text, /manual <code>\/name Name<\/code>/u);
    for (const example of ["A", "B", "Anchor", "Briar", "api_tools", "frontend_extensions_a", "Api Tools", "Frontend \/ Extensions A"]) {
      assert.match(text, new RegExp(`<b><i>${example}</i></b>`, "u"));
    }
    assert.doesNotMatch(text, /Switching changes labels only/u);
    assert.ok(text.endsWith("frontend_extensions_a</i></b>."));
    const rows = buildThreadDisplaySettingsReplyMarkup(mode).inline_keyboard;
    assert.deepEqual(rows[0], [{ text: "⬆️ Back", callback_data: "settings:list" }]);
    assert.deepEqual(rows.slice(1).map((row) => row[0].text),
      labels.map((value, index) => `${mode === values[index] ? "🟢 " : ""}${value}`));
    assert.ok(rows.every((row) => row.length === 1));
  }
  const customText = buildThreadDisplaySettingsText("directory-title", true);
  assert.ok(customText.startsWith("<b>🧵 Thread display:</b> <code>custom</code>\n"));
  assert.match(customText, /Set a manual name for the current Thread with \/name <code>Name<\/code>\./u);
  assert.deepEqual(
    buildThreadDisplaySettingsReplyMarkup("directory-title", true).inline_keyboard
      .slice(1).map((row) => row[0].text),
    labels,
  );
});

test("Draft preview settings identify on as the default without changing the current state label", () => {
  for (const enabled of [false, true]) {
    const text = buildDraftPreviewsSettingsText(enabled);
    assert.match(text, new RegExp(`<code>${enabled ? "on" : "off"}</code>$`, "m"));
    assert.match(text, /<code>on<\/code> \(default\):/);
    assert.doesNotMatch(text, /<code>off<\/code> \(default\):/);
  }
});

test("Settings menu text and reply markup expose built-in controls", () => {
  assert.equal(buildTelegramSettingsMenuText(), "<b>⚙️ Settings:</b>");

  const markup = buildTelegramSettingsMenuReplyMarkup(
    false,
    "manual",
    "hidden",
    undefined,
    false,
  );

  assert.deepEqual(
    markup.inline_keyboard.map((row) => row[0]?.callback_data),
    [
      "menu:back",
      "settings:open:draft-previews",
      "settings:open:assistant-rendering",
      "settings:open:voice-reply",
      "settings:open:activity-verbosity",
      "settings:open:time-injection",
    ],
  );
  assert.equal(
    markup.inline_keyboard[1]?.[0]?.text,
    "📝 Draft previews: off",
  );
  assert.equal(markup.inline_keyboard[2]?.[0]?.text, "🧾 Rendering: rich");
  assert.equal(
    markup.inline_keyboard[3]?.[0]?.text,
    "👄 Voice reply: manual",
  );
  assert.equal(markup.inline_keyboard[4]?.[0]?.text, "🔬 Activity: quiet");
  assert.equal(markup.inline_keyboard[5]?.[0]?.text, "🕒 Time injection: hidden");
  assert.equal(markup.inline_keyboard.length, 6);
  const customMarkup = buildTelegramSettingsMenuReplyMarkup(
    false,
    "rich",
    "manual",
    "hidden",
    undefined,
    true,
    true,
    "quiet",
    "directory-title",
    true,
  );
  assert.equal(customMarkup.inline_keyboard.at(-2)?.[0]?.text, "🧹 Thread cleanup: on");
  assert.equal(customMarkup.inline_keyboard.at(-1)?.[0]?.text, "🧵 Thread display: custom");
});

test("Settings detail markups show active values", () => {
  const cleanupText = buildAutomaticThreadCleanupSettingsText(true);
  assert.match(cleanupText, /<code>on<\/code>/);
  assert.match(
    cleanupText,
    /manual <code>\/telegram-disconnect<\/code> still confirms/,
  );
  assert.match(cleanupText, /Review never deletes tabs\./);
  assert.equal(
    buildAutomaticThreadCleanupSettingsReplyMarkup(false).inline_keyboard[1]?.[1]
      ?.text,
    "🟡 Off",
  );
  assert.equal(buildAutomaticThreadCleanupSettingsReplyMarkup(false).inline_keyboard.length, 2);
  assert.equal(buildAutomaticThreadCleanupSettingsReplyMarkup(false, true).inline_keyboard[2]?.[0]?.text,
    "🔎 Review inactive tabs");
  const operationId = `thread-cleanup:${"a".repeat(32)}`;
  const confirmation = buildInactiveThreadReviewReplyMarkup(operationId, true);
  assert.equal(confirmation.inline_keyboard[1]?.[0]?.text, "🧹 Clean inactive tabs");
  assert.equal(confirmation.inline_keyboard[1]?.[0]?.callback_data?.length, 62);
  assert.equal(buildInactiveThreadReviewReplyMarkup("thread-cleanup:bad", true).inline_keyboard.length, 1);
  assert.match(buildDraftPreviewsSettingsText(false), /<code>off<\/code>/);
  assert.equal(
    buildDraftPreviewsSettingsReplyMarkup(true).inline_keyboard[1]?.[0]?.text,
    "🟢 On",
  );
  assert.match(
    buildAssistantRenderingSettingsText("html"),
    /<code>html<\/code>/,
  );
  assert.equal(
    buildAssistantRenderingSettingsReplyMarkup("rich").inline_keyboard[1]?.[0]
      ?.text,
    "🟢 rich",
  );
  assert.equal(
    buildTimeInjectionModeSettingsReplyMarkup("interval")
      .inline_keyboard[3]?.[0]?.text,
    "🟢 interval",
  );
  assert.equal(
    buildVoiceReplyModeSettingsReplyMarkup("mirror", true)
      .inline_keyboard[2]?.[0]?.text,
    "🟢 mirror",
  );
  assert.equal(
    buildVoiceReplyModeSettingsReplyMarkup("manual", false)
      .inline_keyboard[1]?.[0]?.text,
    "🟢 manual",
  );
});

test("Activity settings expose quiet, thinking, tools, and verbose", () => {
  const text = buildActivityVerbositySettingsText("thinking");
  assert.match(text, /<code>thinking<\/code>/);
  assert.match(text, /persistent collapsed thinking/);
  const rows = buildActivityVerbositySettingsReplyMarkup("tools").inline_keyboard;
  const labels = rows.flat().map((button) => button.text);
  assert.deepEqual(labels, [
    "⬆️ Back",
    "quiet",
    "thinking",
    "🟢 tools",
    "verbose",
  ]);
  assert.deepEqual(rows.map((row) => row.map((button) => button.text)), [
    ["⬆️ Back"],
    ["quiet"],
    ["thinking", "🟢 tools"],
    ["verbose"],
  ]);
});

test("Settings callback action mutates live settings and retires stale proactive controls", async () => {
  const calls: string[] = [];
  const bodies: string[] = [];
  const deps = {
    getVoiceReplyMode: () => "manual" as const,
    isVoiceReplyModeConfigured: () => true,
    getTimeInjectionMode: () => "hidden" as const,
    isAutomaticThreadCleanupEnabled: () => true,
    areDraftPreviewsEnabled: () => false,
    getAssistantRenderingMode: () => "rich" as const,
    getActivityVerbosity: () => "quiet" as const,
    setDraftPreviewsEnabled: async (enabled: boolean) => {
      calls.push(`draft-previews:${enabled}`);
    },
    setAssistantRenderingMode: async (mode: "rich" | "html") => {
      calls.push(`rendering:${mode}`);
    },
    setActivityVerbosity: async (
      verbosity: "quiet" | "thinking" | "tools" | "verbose",
    ) => {
      calls.push(`activity:${verbosity}`);
    },
    setVoiceReplyMode: async (
      mode: "manual" | "mirror" | "always" | undefined,
    ) => {
      calls.push(`voice:${mode ?? "manual"}`);
    },
    setTimeInjectionMode: async (mode: "hidden" | "always" | "interval") => {
      calls.push(`time:${mode}`);
    },
    setAutomaticThreadCleanupEnabled: async (enabled: boolean) => {
      calls.push(`automatic-thread-cleanup:${enabled}`);
    },
    reviewInactiveThreads: async () => ({ count: 2,
      operationId: `thread-cleanup:${"a".repeat(32)}`,
      blockedLetters: [{ slot: "F", reason: "accepted-work" as const }] }),
    cleanInactiveThreads: async (operationId: string) => {
      calls.push(`clean:${operationId}`);
      return { deleted: 2, outcomeUnknown: 0, blocked: 1,
        recovery: "authority-blocked" as const };
    },
    updateSettingsMessage: async (text: string) => {
      bodies.push(text);
      calls.push(`update:${text.split("\n")[0]}`);
    },
    answerCallbackQuery: async (_id: string, text?: string) => {
      calls.push(`answer:${text ?? ""}`);
    },
  };

  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q1",
      "settings:set:voice-reply:manual",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q2",
      "settings:set:time:off",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q3",
      "settings:set:draft-previews:on",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q4",
      "settings:set:assistant-rendering:html",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q5",
      "settings:set:activity-verbosity:verbose",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q6",
      "settings:set:proactive:on",
      deps,
    ),
    true,
  );
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction(
      "q7",
      "settings:set:automatic-thread-cleanup:off",
      deps,
    ),
    true,
  );
  assert.equal(await handleTelegramSettingsMenuCallbackAction(
    "q8", "settings:review:inactive-threads", deps), true);
  assert.equal(calls.some(call => call.startsWith("clean:")), false, "preview is not confirmation");
  assert.match(bodies.at(-1)!, /deletes these Telegram tabs and all their messages/);
  assert.match(bodies.at(-1)!, /Pi session history and project files are not removed/);
  assert.match(bodies.at(-1)!, /Choose Back to leave without deleting anything/);
  assert.match(bodies.at(-1)!, /<code>F<\/code> — Accepted work/);
  assert.equal(await handleTelegramSettingsMenuCallbackAction("q9",
    `settings:clean:thread-cleanup:${"a".repeat(32)}`, deps), true);
  assert.equal(
    await handleTelegramSettingsMenuCallbackAction("q10", "other", deps),
    false,
  );

  assert.deepEqual(calls, [
    "voice:manual",
    "update:<b>👄 Voice reply mode:</b> <code>manual</code>",
    "answer:Voice reply mode: manual",
    "time:hidden",
    "update:<b>🕒 Time injection mode:</b> <code>hidden</code>",
    "answer:Time injection: hidden",
    "draft-previews:true",
    "update:<b>📝 Draft previews:</b> <code>off</code>",
    "answer:Draft previews enabled",
    "rendering:html",
    "update:<b>🧾 Assistant rendering:</b> <code>rich</code>",
    "answer:Rendering: html",
    "activity:verbose",
    "update:<b>🔬 Activity:</b> <code>quiet</code>",
    "answer:Activity: verbose",
    "update:<b>⚙️ Settings:</b>",
    "answer:Public assistant output is always delivered while Telegram is connected",
    "automatic-thread-cleanup:false",
    "update:<b>🧹 Thread cleanup:</b> <code>on</code>",
    "answer:Thread cleanup disabled",
    "update:<b>🔎 Inactive tabs review:</b>",
    "answer:Review prepared. No tabs were deleted",
    `clean:thread-cleanup:${"a".repeat(32)}`,
    "answer:Deleted: 2. Outcome unknown: 0. Blocked: 1. Recovery: cleanup authority unavailable",
  ]);
});

test("Empty inactive tab review publishes blocked letters and only Back", async () => {
  const operationId = `thread-cleanup:${"a".repeat(32)}`;
  const handled = await handleTelegramSettingsMenuCallbackAction(
    "q", "settings:review:inactive-threads", {
      areDraftPreviewsEnabled: () => true,
      getAssistantRenderingMode: () => "rich", getActivityVerbosity: () => "verbose",
      getTimeInjectionMode: () => "hidden", getVoiceReplyMode: () => "manual",
      isVoiceReplyModeConfigured: () => false, isAutomaticThreadCleanupEnabled: () => false,
      async setDraftPreviewsEnabled() {}, async setAssistantRenderingMode() {},
      async setActivityVerbosity() {}, async setTimeInjectionMode() {},
      async setVoiceReplyMode() {}, async setAutomaticThreadCleanupEnabled() {},
      async reviewInactiveThreads() { return { count: 0, operationId, blockedLetters: [
        { slot: "A", reason: "live-owner" }, { slot: "C", reason: "live-owner" },
        { slot: "D", reason: "evidence-uncertain" },
      ] }; },
      async cleanInactiveThreads() { assert.fail("review must not clean"); },
      async updateSettingsMessage(text, markup) {
        assert.match(text, /No proven inactive tabs\.\nNo tabs were deleted\./);
        assert.match(text, /<code>A, C<\/code> — Live owner/);
        assert.match(text, /<code>D<\/code> — Protection or binding evidence uncertain/);
        assert.deepEqual(markup.inline_keyboard.flat().map((button) => button.callback_data),
          ["settings:open:automatic-thread-cleanup"]);
      },
      async answerCallbackQuery(_id, text) { assert.equal(text, "No proven inactive tabs"); },
    },
  );
  assert.equal(handled, true);
});

test("Settings runtime opens menus and rehydrates stale callback state", async () => {
  const state: any = {
    chatId: 1,
    messageId: 2,
    mode: "status",
    page: 0,
    scope: "all",
    scopedModels: [],
    allModels: [],
  };
  const calls: string[] = [];
  let storedState: typeof state | undefined;
  let editedActivityLabel = "";
  const runtime = createTelegramSettingsMenuRuntime({
    reloadConfig: async () => {
      calls.push("reload-config");
    },
    getVoiceReplyMode: () => "manual",
    isVoiceReplyModeConfigured: () => true,
    getTimeInjectionMode: () => "hidden",
    isAutomaticThreadCleanupEnabled: () => true,
    areDraftPreviewsEnabled: () => false,
    getAssistantRenderingMode: () => "rich",
    getActivityVerbosity: () => "verbose",
    setDraftPreviewsEnabled: async (enabled) => {
      calls.push(`draft-previews:${enabled}`);
    },
    setAssistantRenderingMode: async (mode) => {
      calls.push(`rendering:${mode}`);
    },
    setActivityVerbosity: async (activity) => {
      calls.push(`activity:${activity}`);
    },
    setVoiceReplyMode: async (mode) => {
      calls.push(`voice:${mode ?? "hidden"}`);
    },
    setTimeInjectionMode: async (mode) => {
      calls.push(`time:${mode}`);
    },
    setAutomaticThreadCleanupEnabled: async (enabled) => {
      calls.push(`automatic-thread-cleanup:${enabled}`);
    },
    getModelMenuState: async (_chatId, _ctx, threadId) => {
      state.threadId = threadId;
      return state;
    },
    getStoredModelMenuState: () => storedState,
    storeModelMenuState: (nextState) => {
      storedState = nextState;
      calls.push(`store:${nextState.mode}`);
    },
    editInteractiveMessage: async (
      _chatId,
      _messageId,
      _text,
      _mode,
      markup,
    ) => {
      editedActivityLabel =
        markup.inline_keyboard
          .flat()
          .find(
            (button) =>
              button.callback_data === "settings:open:activity-verbosity",
          )?.text ?? "";
      calls.push("edit");
    },
    sendInteractiveMessage: async (_chatId, _text, mode) => {
      calls.push(`send:${mode}`);
      return 99;
    },
    answerCallbackQuery: async (_id, text) => {
      calls.push(`answer:${text ?? ""}`);
    },
  });

  await runtime.openSettingsMenu(1, 2, "ctx");
  assert.equal(state.messageId, 99);
  assert.equal(state.mode, "settings");
  assert.deepEqual(calls, [
    "reload-config",
    "send:html",
    "store:settings",
  ]);

  calls.length = 0;
  await runtime.updateSettingsMenuMessage(state, "ctx");
  assert.deepEqual(calls, ["reload-config", "edit"]);
  assert.equal(editedActivityLabel, "🔬 Activity: verbose");

  storedState = undefined;
  calls.length = 0;
  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "q1",
        data: "settings:set:voice-reply:always",
        message: { message_id: 99, message_thread_id: 7, chat: { id: 1 } },
      },
      "ctx",
    ),
    true,
  );
  assert.equal(storedState?.threadId, 7);
  assert.equal(
    await runtime.handleCallbackQuery(
      {
        id: "q2",
        data: "settings:set:time:off",
        message: { message_id: 99, chat: { id: 1 } },
      },
      "ctx",
    ),
    true,
  );
  assert.deepEqual(calls, [
    "reload-config",
    "store:settings",
    "voice:always",
    "edit",
    "answer:Voice reply mode: always",
    "reload-config",
    "time:hidden",
    "edit",
    "answer:Time injection: hidden",
  ]);
});

test("Settings menu renders Access summary and handles revoke, unblock, and group toggle callbacks", async t => {
  let access = {
    allowUsers: [{ userId: 42, label: "@bob", scope: "groups" as const, addedAtMs: 1 }],
    denyUsers: [{ userId: 99, label: "@spam", addedAtMs: 2 }],
    groups: [{ chatId: -1001, label: "Core", enabled: true, members: "allowlist" as const }],
  };
  const rootMarkup = buildTelegramSettingsMenuReplyMarkup(
    true,
    "rich",
    "mirror",
    "interval",
    undefined,
    true,
    true,
    "quiet",
    "letters",
    false,
    access,
  );
  assert.ok(
    rootMarkup.inline_keyboard.some((row) =>
      row.some((btn) => btn.callback_data === "settings:open:access" && btn.text === "🔐 Access: 1 allowed, 1 group, 1 blocked"),
    ),
  );

  const edits: Array<{ text: string; markup: unknown }> = [];
  const answers: Array<string | undefined> = [];
  const deps: TelegramSettingsMenuCallbackDeps = {
    areDraftPreviewsEnabled: () => true,
    getAssistantRenderingMode: () => "rich",
    getActivityVerbosity: () => "quiet",
    getVoiceReplyMode: () => "mirror",
    getTimeInjectionMode: () => "interval",
    isVoiceReplyModeConfigured: () => true,
    isAutomaticThreadCleanupEnabled: () => true,
    getProfileAccess: () => access,
    setDraftPreviewsEnabled: async () => {},
    setAssistantRenderingMode: async () => {},
    setActivityVerbosity: async () => {},
    setVoiceReplyMode: async () => {},
    setTimeInjectionMode: async () => {},
    setAutomaticThreadCleanupEnabled: async () => {},
    revokeAccessUser: async (userId) => {
      access = { ...access, allowUsers: access.allowUsers.filter((u) => u.userId !== userId) };
      return { ok: true, changed: true, access };
    },
    unblockAccessUser: async (userId) => {
      access = { ...access, denyUsers: access.denyUsers.filter((u) => u.userId !== userId) };
      return { ok: true, changed: true, access };
    },
    setAccessGroupEnabled: async ({ chatId, enabled }) => {
      access = {
        ...access,
        groups: access.groups.map((g) => (g.chatId === chatId ? { ...g, enabled } : g)),
      };
      return { ok: true, changed: true, access };
    },
    updateSettingsMessage: async (text, markup) => {
      edits.push({ text, markup });
    },
    answerCallbackQuery: async (_id, text) => {
      answers.push(text);
    },
  };

  assert.equal(await handleTelegramSettingsMenuCallbackAction("q1", "settings:open:access", deps), true);
  assert.match(JSON.stringify(edits.at(-1)?.markup), /settings:access:allowed/u);
  const overview = buildAccessSettingsPage(access);
  const icons = [overview.text.replace(/^<b>/u, ""), ...overview.markup.inline_keyboard.flat().map(cell => cell.text)]
    .map(label => label.split(" ")[0]);
  assert.equal(new Set(icons).size, icons.length, "Each Access destination has a distinct marker");
  const page = buildAccessSettingsPage(access, 42);
  assert.match(page.text, /@bob.*42/u);
  assert.ok(
    page.markup.inline_keyboard.some((row) =>
      row.some((btn) => btn.callback_data === "settings:access:revoke:42:1:0"),
    ),
  );
  assert.equal(await handleTelegramSettingsMenuCallbackAction("q2", "settings:access:revoke:42:1:0", deps), true);
  assert.equal(await handleTelegramSettingsMenuCallbackAction("q3", "settings:access:unblock:99:2:0", deps), true);
  const disable = buildAccessSettingsPage(access, -1001).markup.inline_keyboard.flat()
    .find(cell => cell.callback_data.startsWith("settings:access:off:"))!.callback_data;
  await assert.rejects(handleTelegramSettingsMenuCallbackAction("q4", disable, {
    ...deps, updateSettingsMessage: async () => { throw new Error("feedback interrupted"); },
  }), /feedback interrupted/);
  assert.equal(access.groups[0]?.enabled, false);
  assert.equal(await handleTelegramSettingsMenuCallbackAction("q4", disable, deps), true);
  assert.deepEqual(answers, [undefined, "User access revoked", "User unblocked", "Access changed. Review the refreshed card"]);
  assert.equal(access.allowUsers.length, 0);
  assert.equal(access.denyUsers.length, 0);
  assert.equal(access.groups[0]?.enabled, false);
  assert.equal(edits.length, 4);
  access.groups = Array.from({ length: 13 }, (_, index) => ({
    ...access.groups[0]!, chatId: -1001 - index, label: "room".repeat(32),
  }));
  await handleTelegramSettingsMenuCallbackAction("q5", "settings:access:groups:1", deps);
  assert.match(edits.at(-1)!.text, /Page 2 of 2/u);
  assert.match(JSON.stringify(edits.at(-1)!.markup), /settings:access:view:-1013:1/u);
  await assert.rejects(handleTelegramSettingsMenuCallbackAction("q6", "settings:access:list:-1013:0:1", {
    ...deps, assertCurrent() { throw new Error("replaced"); },
  }), /replaced/);
  assert.equal(access.groups[12]!.enabled, false);
  const revised = { allowUsers: [{ userId: 42, addedAtMs: 1, updatedAtMs: 10, scope: "guest" as const }] };
  await handleTelegramSettingsMenuCallbackAction("stale", "settings:access:revoke:42:1:0", {
    ...deps, getProfileAccess: () => revised,
    revokeAccessUser: async () => assert.fail("A stale view cannot revoke a revised grant"),
  });
  assert.match(JSON.stringify(edits.at(-1)?.markup), /settings:access:revoke:42:a:0/u);

  // The policy write survives a failed menu refresh. Replay the actual journal
  // source after a fresh config load, with a newer operator decision in place.
  const agentDir = await mkdtemp(join(tmpdir(), "access-replay-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const configPath = join(agentDir, "telegram.json");
  const botToken = "123:menu-fixture";
  await Config.createTelegramConfigStore({ agentDir, configPath, initialConfig: {
    profiles: { default: { botToken, allowedUserId: 7 } },
  } }).persist();
  const options = { path: join(agentDir, "journal.json"), botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken }) };
  const key = Journal.createTelegramUpdateJournalBindingKey(options);
  let now = Date.now(), mutations = 0;
  let original = "";
  for (const replay of [false, true]) {
    const store = Config.createTelegramConfigStore({ agentDir, configPath });
    await store.load();
    const controls = Config.createTelegramConfigControls(store);
    const journal = Journal.createTelegramUpdateJournalStore({ ...options, getNowMs: () => now });
    if (!replay) {
      await controls.allowAccessUser({ userId: 42, scope: "groups", autoEnableGroup: { chatId: -1001 } });
      original = buildAccessSettingsPage(controls.getProfileAccess(), -1001).markup.inline_keyboard.flat()
        .find(cell => cell.callback_data?.startsWith("settings:access:off:"))!.callback_data!;
      journal.appendBatch([{ update_id: 1, callback_query: { id: "retry", data: original, from: { id: 7, is_bot: false } } }], 1);
    }
    const worker = Updates.createTelegramUpdateAdmissionWorkerRuntime<Journal.TelegramJournaledUpdate & Updates.TelegramUpdateFlow, object>({
      journal, getJournalBindingKey: () => key, hasAuthority: () => true, getNowMs: () => now,
      scheduleRetry() { return 0; }, cancelRetry() {},
      async defaultHandle(update, _ctx, execution) {
        const query = update.callback_query;
        assert.ok(query && typeof query.id === "string" && "data" in query && typeof query.data === "string");
        assert.equal(query.data, original);
        await handleTelegramSettingsMenuCallbackAction(query.id, query.data, {
          ...deps, getProfileAccess: controls.getProfileAccess, assertCurrent: () => execution?.assertCurrent(),
          setAccessGroupEnabled: async (change, guard) => {
            mutations++;
            return controls.setAccessGroupEnabled(change, guard);
          },
          updateSettingsMessage: async (text, markup) => {
            if (!replay) throw new Error("refresh interrupted");
            edits.push({ text, markup });
          },
        });
      },
    });
    try {
      worker.start({});
      await worker.waitForDrain();
      assert.equal(mutations, 1);
      assert.equal(controls.getProfileAccess().groups?.[0]?.enabled, replay);
      if (!replay) {
        assert.equal(journal.read().entries[0]?.state, "retry-wait");
        await controls.setAccessGroupEnabled({ chatId: -1001, enabled: true });
        now += 60_000;
      } else {
        assert.deepEqual(journal.read().entries, []);
        assert.equal(journal.read().acceptedThroughUpdateId, 1);
        const refreshed = buildAccessSettingsPage(controls.getProfileAccess(), -1001).markup;
        assert.deepEqual(edits.at(-1)?.markup, refreshed);
        assert.ok(!refreshed.inline_keyboard.flat().some(cell => cell.callback_data === original));
      }
    } finally { await worker.stop(); }
  }
});
