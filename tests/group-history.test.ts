/**
 * Regression tests for the ephemeral RAM group history ring buffer and telegram_group_history tool
 * Covers opt-in/denyUsers gating, 3-cap eviction, topic/profile isolation, privacy-mode inference,
 * pre-journal background chatter filtering, and turn-locked tool execution
 * Zones: telegram inbound, pi agent tool
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Journal from "../lib/journal.ts";

import {
  createTelegramActiveToolFence,
} from "../lib/active-tools.ts";
import {
  TELEGRAM_GROUP_HISTORY_TOOL_NAME,
  type TelegramProfileAccessConfig,
} from "../lib/config.ts";
import {
  createTelegramGroupHistoryBatchFilter,
  createTelegramGroupHistoryBuffer,
  extractTelegramGroupHistoryContent,
  registerTelegramGroupHistoryTool,
} from "../lib/group-history.ts";
import { parseTelegramAccessCommand } from "../lib/commands.ts";
import {
  createTelegramDurablePollingRuntimeAssembly,
  createTelegramPollingControllerState,
} from "../lib/polling.ts";
import type { ExtensionAPI } from "../lib/pi.ts";

test("extractTelegramGroupHistoryContent formats lightweight media placeholders without downloading files", () => {
  assert.equal(
    extractTelegramGroupHistoryContent({ photo: [{}], caption: "Check this log" }),
    "[photo] Check this log",
  );
  assert.equal(
    extractTelegramGroupHistoryContent({ voice: {} }),
    "[voice]",
  );
  assert.equal(
    extractTelegramGroupHistoryContent({
      document: { file_name: "report.pdf" },
      caption: "Q1",
    }),
    "[document: report.pdf] Q1",
  );
  assert.equal(
    extractTelegramGroupHistoryContent({ sticker: { emoji: "🔥" } }),
    "[sticker 🔥]",
  );
  assert.equal(extractTelegramGroupHistoryContent({}), undefined);
});

test("Group history buffer enforces opt-in groups, denyUsers exclusion, edit deduplication, and topic/profile isolation", () => {
  let now = 10_000;
  const buffer = createTelegramGroupHistoryBuffer({ now: () => now });
  const access: TelegramProfileAccessConfig = {
    denyUsers: [{ userId: 99, addedAtMs: 1 }],
    groups: [
      { chatId: -1001, enabled: true, members: "allowlist" },
      { chatId: -1002, enabled: false, members: "allowlist" },
      { chatId: -1003, enabled: true, members: "allowlist", history: { enabled: false } },
    ],
  };

  // Disabled, unknown, private, history-disabled, and denyUsers messages are never buffered
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7 }, text: "dm" },
    }),
    false,
  );
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: { message_id: 2, chat: { id: -1002, type: "supergroup" }, from: { id: 42 }, text: "off" },
    }),
    false,
  );
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: { message_id: 3, chat: { id: -1003, type: "supergroup" }, from: { id: 42 }, text: "history off" },
    }),
    false,
  );
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: { message_id: 4, chat: { id: -1001, type: "supergroup" }, from: { id: 99, username: "blocked" }, text: "spam" },
    }),
    false,
  );

  // Valid opt-in group messages stay isolated by (profile, chatId, threadId?)
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: {
        message_id: 10,
        message_thread_id: 5,
        date: 10,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, username: "alice" },
        text: "@my_bot hello",
      },
    }),
    true,
  );
  // Edited message updates message_id 10 in place without creating a duplicate
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      edited: true,
      message: {
        message_id: 10,
        message_thread_id: 5,
        date: 10,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, username: "alice" },
        text: "@my_bot hello edited",
      },
    }),
    true,
  );
  assert.equal(
    buffer.recordMessage({
      profileName: "default",
      access,
      message: {
        message_id: 11,
        message_thread_id: 6,
        date: 11,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 43, first_name: "Bob" },
        text: "other topic",
      },
    }),
    true,
  );

  const topic5 = buffer.query({ profileName: "default", chatId: -1001, threadId: 5, access });
  assert.equal(topic5.entries.length, 1);
  assert.equal(topic5.entries[0]!.text, "@my_bot hello edited");
  assert.equal(topic5.entries[0]!.edited, true);
  assert.equal(topic5.privacyModeMayHideMessages, true, "Only addressed messages observed -> privacy mode may hide chatter");

  const topic6 = buffer.query({ profileName: "default", chatId: -1001, threadId: 6, access });
  assert.equal(topic6.entries.length, 1);
  assert.equal(topic6.entries[0]!.senderLabel, "Bob");
  assert.equal(topic6.privacyModeMayHideMessages, true, "One message is not a visibility certificate");
  buffer.observeVisibility("default", true);
  assert.equal(buffer.query({ chatId: -1001, threadId: 6, access }).privacyModeMayHideMessages, false);
  assert.equal(buffer.query({ profileName: "work", chatId: -1001, threadId: 6, access }).privacyModeMayHideMessages, true);

  // Sibling profile is isolated; clearProfile clears only that profile
  assert.equal(buffer.query({ profileName: "work", chatId: -1001, threadId: 5, access }).entries.length, 0);
  buffer.clearProfile("default");
  assert.equal(buffer.query({ profileName: "default", chatId: -1001, threadId: 5, access }).entries.length, 0);
  assert.equal(buffer.query({ profileName: "default", chatId: -1001, threadId: 5, access }).bufferSinceMs, null);
});

test("Group history buffer enforces maxMessages, maxAgeMs, and maxBytes caps and supports query filters", () => {
  let now = 100_000;
  const buffer = createTelegramGroupHistoryBuffer({ now: () => now });
  const access: TelegramProfileAccessConfig = {
    groups: [
      {
        chatId: -1001,
        enabled: true,
        members: "allowlist",
        history: { enabled: true, maxMessages: 3, maxAgeMs: 60_000, maxBytes: 400 },
      },
    ],
  };

  for (let i = 1; i <= 5; i++) {
    now = 100_000 + i * 1_000;
    buffer.recordMessage({
      profileName: "default",
      access,
      message: {
        message_id: i,
        date: Math.trunc(now / 1_000),
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, username: "alice" },
        text: `msg ${i}`,
      },
    });
  }
  const byCount = buffer.query({ profileName: "default", chatId: -1001, access });
  assert.deepEqual(
    byCount.entries.map((e) => e.messageId),
    [3, 4, 5],
    "maxMessages=3 retains only the 3 newest messages",
  );
  assert.equal(byCount.truncated, true);
  assert.equal(byCount.bufferSinceMs, 103_000);

  // Query filters: before_message_id, query substring, and limit
  const filtered = buffer.query({
    profileName: "default",
    chatId: -1001,
    access,
    params: { before_message_id: 5, query: "msg", limit: 1 },
  });
  assert.deepEqual(filtered.entries.map((e) => e.messageId), [4]);
  assert.equal(filtered.truncated, true);

  // maxAgeMs prunes expired entries on query
  now = 200_000;
  const expired = buffer.query({ profileName: "default", chatId: -1001, access });
  assert.equal(expired.entries.length, 0);
  assert.equal(expired.truncated, true);

  // maxBytes cap evicts older entries when total byte size exceeds cap
  const bigAccess: TelegramProfileAccessConfig = {
    groups: [
      {
        chatId: -1009,
        enabled: true,
        members: "allowlist",
        history: { enabled: true, maxMessages: 100, maxAgeMs: 60_000, maxBytes: 260 },
      },
    ],
  };
  for (let i = 1; i <= 3; i++) {
    buffer.recordMessage({
      profileName: "default",
      access: bigAccess,
      message: {
        message_id: i,
        date: Math.trunc(now / 1_000),
        chat: { id: -1009, type: "supergroup" },
        from: { id: 42, username: "alice" },
        text: "x".repeat(120),
      },
    });
  }
  const byBytes = buffer.query({ profileName: "default", chatId: -1009, access: bigAccess });
  assert.equal(byBytes.entries.length, 1);
  assert.equal(byBytes.entries[0]!.messageId, 3);
  assert.equal(byBytes.truncated, true);
});

test("History applies current policy and late edits without reviving older text", () => {
  const buffer = createTelegramGroupHistoryBuffer({ now: () => 10_000_000 });
  const access = { groups: [{ chatId: -1, enabled: true }] };
  const query = { chatId: -1, access };
  const record = (id: number, date: number, text: string, edited = false) => buffer.recordMessage({
    access, message: { message_id: id, date, text, from: { id }, chat: { id: -1, type: "group" } }, edited,
  });
  record(3, 9900, "last");
  record(1, 2000, "expired", true);
  record(2, 9800, "initial edit", true);
  record(2, 9800, "old");
  assert.equal(buffer.query(query).entries[0]?.text, "initial edit");
  const filter = createTelegramGroupHistoryBatchFilter({
    buffer, getProfileAccess: () => access, getActiveProfileName: () => undefined,
    getAllowedUserId: () => 7, getBotIdentity: () => ({ botId: 99 }),
  });
  const edit = (update_id: number, edit_date: number, text: string) => ({
    update_id, edited_message: { message_id: 2, date: 9800, edit_date, text, from: { id: 2 }, chat: { id: -1, type: "group" } },
  });
  filter([edit(10, 9900, "first edit"), edit(11, 9900, "corrected")]);
  assert.equal(buffer.query(query).entries[0]?.text, "corrected");
  filter([edit(10, 9900, "same-second replay"), edit(12, 9899, "older edit")]);
  const retained = buffer.query(query).entries[0]!;
  assert.equal(retained.timestampMs, 9800000);
  assert.ok(!("editDate" in retained) && !("updateId" in retained));
  assert.deepEqual(buffer.query(query).entries.map(e => e.text), ["corrected", "last"]);
  buffer.reconcile(undefined, { ...access, denyUsers: [{ userId: 2 }] });
  assert.deepEqual(buffer.query(query).entries.map(e => e.text), ["last"]);
  assert.deepEqual(buffer.query({ chatId: -1, access: { groups: [{ chatId: -1, enabled: false }] } }).entries, []);
  assert.equal(buffer.query(query).bufferSinceMs, null);
});

test("Pre-journal group history batch filter keeps background chatter in RAM only while advancing cursor", async t => {
  const buffer = createTelegramGroupHistoryBuffer();
  const access: TelegramProfileAccessConfig = {
    groups: [{ chatId: -1001, enabled: true, members: "allowlist" }],
  };
  let hasRawHandlers = false;
  const filter = createTelegramGroupHistoryBatchFilter({
    buffer,
    getActiveProfileName: () => "default",
    getProfileAccess: () => access,
    getAllowedUserId: () => 7,
    getBotIdentity: () => ({ botId: 99, botUsername: "my_bot" }),
    wantsGroupMessages: () => hasRawHandlers,
    isOwnerAccessCommand: (text, botUsername) =>
      parseTelegramAccessCommand(text, botUsername) !== undefined,
  });

  const updates = [
    {
      update_id: 10,
      message: { message_id: 1, chat: { id: -1001, type: "supergroup" }, from: { id: 42, username: "alice" }, text: "background chatter" },
    },
    {
      update_id: 11,
      message: { message_id: 2, chat: { id: -1001, type: "supergroup" }, from: { id: 42, username: "alice" }, text: "@my_bot help" },
    },
    {
      update_id: 12,
      message: { message_id: 3, chat: { id: -1001, type: "supergroup" }, from: { id: 7 }, text: "/group off" },
    },
    {
      update_id: 13,
      message: { message_id: 4, chat: { id: 7, type: "private" }, from: { id: 7 }, text: "private dm" },
    },
  ];

  // Without raw companion handlers: update 10 stays RAM-only, 11/12/13 enter durable journal
  const durable = filter(updates);
  assert.deepEqual(durable.map((u) => u.update_id), [11, 12, 13]);
  const buffered = buffer.query({ profileName: "default", chatId: -1001, access });
  assert.deepEqual(buffered.entries.map((e) => e.messageId), [1, 2, 3]);
  assert.equal(buffered.privacyModeMayHideMessages, true);

  // With raw companion handlers: background chatter is STILL buffered in RAM AND preserved for companion handlers
  hasRawHandlers = true;
  assert.deepEqual(filter(updates).map((u) => u.update_id), [10, 11, 12, 13]);

  hasRawHandlers = false;
  const dir = await mkdtemp(join(tmpdir(), "pt-history-cursor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const mode of ["empty", "background", "mixed", "failed"]) {
    const open = () => Journal.createTelegramUpdateJournalStore({
      path: join(dir, mode + ".json"),
      botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture", botId: 99 }),
      withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dir, "journal.mutex.sqlite")),
    });
    open().appendBatch([], 9);
    const offsets: unknown[] = [];
    let signals = 0;
    const appended: number[][] = [];
    for (const restart of mode === "mixed" ? [0, 1, 2] : [0, 1]) {
      const journal = open();
      const done = Promise.withResolvers<void>();
      const assembly = createTelegramDurablePollingRuntimeAssembly<(typeof updates)[number], object>({
        state: createTelegramPollingControllerState(),
        getConfig: () => ({ botToken: "fixture" }), hasBotToken: () => true,
        deleteWebhook: async () => {},
        getUpdates: async request => {
          offsets.push(request.offset);
          if (restart === 2 && offsets.length === 5) {
            const reordered = Object.fromEntries(Object.entries(updates[3]!).reverse());
            return [{ ...updates[0]!, update_id: 12 }, reordered as (typeof updates)[number]];
          }
          if (restart && offsets.length === 3 && mode === "background") return [updates[0]!];
          if (restart && offsets.length === 3 && mode === "mixed")
            return [updates[1]!, { ...updates[0]!, update_id: 12 }, updates[3]!];
          if (offsets.length === 1 && mode === "empty") return [];
          if (offsets.length === 1) return mode === "background" ? [updates[0]!] :
            [updates[1]!, { ...updates[0]!, update_id: 12 }];
          done.resolve();
          throw new DOMException("stop", "AbortError");
        },
        filterEphemeralUpdates: filter,
        journal: {
          getPollingSnapshot: journal.read,
          capturePollingAppend: current => ({
            current, assertBootstrap() {}, async bootstrap() { assert.fail(); },
            async append(batch, { cursor, evidence, prepare }) {
              appended.push(batch.map(u => u.update_id));
              if (mode === "failed") throw new Error("failed append");
              prepare(journal.appendBatch(batch, cursor, current, evidence));
            },
          }),
          getAcceptedThroughUpdateId: () => journal.read().acceptedThroughUpdateId,
          readLowCursorStop: () => undefined,
          recordLowCursorStop: () => { throw new Error("unexpected low-cursor stop write"); },
          getEntryCount: () => journal.read().entries.length,
          signalWorker: () => { signals++; }, getBootstrapEntryCount: () => 0, onSessionStart: async () => {},
        },
        sleep: async () => {}, stopTypingLoop: () => {}, updateStatus: () => {},
      });
      try {
        await assembly.admission.start({});
        await done.promise;
        if (!restart) assert.equal(signals, mode === "failed" || mode === "empty" ? 0 : 1);
      } finally { await assembly.admission.stop(); }
    }
    const next = mode === "mixed" ? 13 : mode === "background" ? 11 : 10;
    assert.deepEqual(offsets, next === 10 ? [10, mode === "empty" ? undefined : next, next] :
      mode === "mixed" ? [10, next, undefined, 14, undefined, 14] : [10, next, undefined, 11]);
    assert.deepEqual(appended, mode === "empty" ? [] : mode === "background" ? [[]] : mode === "mixed" ? [[11], [13]] : [[11]]);
    const reopened = open().read();
    assert.deepEqual(reopened.entries.map(e => e.update.update_id), mode === "mixed" ? [11, 13] : []);
    assert.deepEqual(reopened.pollingBatch?.map(item => item.updateId),
      mode === "mixed" ? [11, 12, 13] : mode === "background" ? [10] : undefined);
  }
});

test("telegram_group_history tool is read-only, defaultActive:false, locked to active group turn, and fenced by activeToolFence", async () => {
  const buffer = createTelegramGroupHistoryBuffer();
  const access: TelegramProfileAccessConfig = {
    groups: [{ chatId: -1001, enabled: true, members: "allowlist" }],
  };
  buffer.recordMessage({
    profileName: "default",
    access,
    message: { message_id: 1, message_thread_id: 12, chat: { id: -1001, type: "supergroup" }, from: { id: 42, username: "alice" }, text: "topic 12 msg" },
  });
  buffer.recordMessage({
    profileName: "default",
    access,
    message: { message_id: 2, message_thread_id: 99, chat: { id: -1001, type: "supergroup" }, from: { id: 42, username: "alice" }, text: "topic 99 secret" },
  });

  let activeTurn: { chatId: number; target?: { chatId: number; threadId?: number }; surface?: "private" | "guest" | "group" } | undefined;
  let registeredTool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  const fakePi = {
    registerTool(def: Parameters<ExtensionAPI["registerTool"]>[0]) {
      registeredTool = def;
    },
  } as unknown as ExtensionAPI;

  let profile = "default";
  registerTelegramGroupHistoryTool(fakePi, {
    buffer,
    getActiveTurn: () => activeTurn,
    getActiveProfileName: () => profile,
    getProfileAccess: () => access,
  });

  assert.ok(registeredTool);
  assert.equal(registeredTool.name, TELEGRAM_GROUP_HISTORY_TOOL_NAME);
  assert.equal(registeredTool.defaultActive, false);
  assert.equal(registeredTool.annotations?.readOnlyHint, true);
  assert.equal("chat_id" in (registeredTool.parameters as { properties: Record<string, unknown> }).properties, false);
  assert.equal("thread_id" in (registeredTool.parameters as { properties: Record<string, unknown> }).properties, false);

  // Fail-closed outside group turns (none, private, guest)
  for (const turn of [
    undefined,
    { chatId: 7, surface: "private" as const },
    { chatId: 0, surface: "guest" as const },
  ]) {
    activeTurn = turn;
    await assert.rejects(
      registeredTool.execute("call-1", {}, undefined, undefined, {} as never),
      /only available during an active Telegram group turn/u,
    );
  }

  // Locked strictly to active group turn's (chatId, threadId)
  activeTurn = { chatId: -1001, target: { chatId: -1001, threadId: 12 }, surface: "group" };
  const result = await registeredTool.execute("call-2", { limit: 10 }, undefined, undefined, {} as never);
  const details = result.details as { chatId: number; threadId?: number; entries: Array<{ text: string }> };
  assert.equal(details.chatId, -1001);
  assert.equal(details.threadId, 12);
  assert.deepEqual(details.entries.map((e) => e.text), ["topic 12 msg"]);

  // Even a synchronous buffer crosses the tool's await before returning the result.
  for (const change of ["replacement", "topic", "profile", "end"]) {
    activeTurn = { chatId: -1001, target: { chatId: -1001, threadId: 12 }, surface: "group" };
    const pending = registeredTool.execute("late", {}, undefined, undefined, {} as never);
    if (change === "replacement") activeTurn = { ...activeTurn };
    else if (change === "topic") activeTurn.target!.threadId = 99;
    else if (change === "profile") profile = "work";
    else activeTurn = undefined;
    await assert.rejects(pending, /no longer current/);
    profile = "default";
  }

  // ActiveToolFence activates telegram_group_history for BOTH owner and allowed group turns, and removes it on restore
  let activeTools = ["read", "bash", "edit"];
  const allTools = [
    { name: "read" },
    { name: "bash" },
    { name: "edit" },
    { name: TELEGRAM_GROUP_HISTORY_TOOL_NAME },
  ];
  const fence = createTelegramActiveToolFence({
    getActiveTools: () => activeTools,
    getAllTools: () => allTools,
    setActiveTools: (names) => { activeTools = [...names]; },
  });

  fence.narrowForTurn({ trustRole: "owner", surface: "group" });
  assert.deepEqual(activeTools, ["read", "bash", "edit", TELEGRAM_GROUP_HISTORY_TOOL_NAME]);

  fence.narrowForTurn({ trustRole: "allowed", surface: "group" });
  assert.deepEqual(
    activeTools,
    [TELEGRAM_GROUP_HISTORY_TOOL_NAME],
    "A non-owner turn keeps no local filesystem tool, only the group history reader",
  );

  fence.restore();
  assert.deepEqual(activeTools, ["read", "bash", "edit"]);
});

test("Group history buffer records, searches, and preserves quotedText and externalReplyFrom across edits", () => {
  let now = 500_000;
  const buffer = createTelegramGroupHistoryBuffer({ now: () => now });
  const access: TelegramProfileAccessConfig = {
    groups: [
      {
        chatId: -1001,
        enabled: true,
        members: "allowlist",
        history: { enabled: true, maxMessages: 20, maxAgeMs: 60_000, maxBytes: 4096 },
      },
    ],
  };

  buffer.recordMessage({
    profileName: "default",
    access,
    message: {
      message_id: 10,
      date: 500,
      chat: { id: -1001, type: "supergroup" },
      from: { id: 42, username: "alice" },
      text: "Check this excerpt",
      external_reply: {
        origin: { type: "user", sender_user: { id: 77, username: "bob" } },
        chat: { id: -1002, title: "Releases" },
      },
      quote: { text: "Deprecated flag removed", is_manual: true },
    },
  });

  // Edit omits quote/external_reply metadata -> buffer preserves original quote attribution.
  buffer.recordMessage({
    profileName: "default",
    access,
    edited: true,
    updateId: 2,
    message: {
      message_id: 10,
      date: 500,
      edit_date: 505,
      chat: { id: -1001, type: "supergroup" },
      from: { id: 42, username: "alice" },
      text: "Check this updated excerpt",
    },
  });

  const byQuote = buffer.query({
    profileName: "default",
    chatId: -1001,
    access,
    params: { query: "deprecated flag" },
  });
  assert.equal(byQuote.entries.length, 1);
  assert.equal(byQuote.entries[0]!.text, "Check this updated excerpt");
  assert.equal(byQuote.entries[0]!.quotedText, "Deprecated flag removed");
  assert.equal(byQuote.entries[0]!.externalReplyFrom, "@bob (Releases)");
  assert.equal(byQuote.entries[0]!.edited, true);

  const byExternalOrigin = buffer.query({
    profileName: "default",
    chatId: -1001,
    access,
    params: { query: "releases" },
  });
  assert.equal(byExternalOrigin.entries.length, 1);

  // Blocking a quoted author excludes their quotes on admission and purges buffered quotes on reconcile.
  const deniedAccess: TelegramProfileAccessConfig = {
    ...access,
    denyUsers: [{ userId: 77, addedAtMs: 1 }],
  };
  buffer.reconcile("default", deniedAccess);
  const afterBlock = buffer.query({
    profileName: "default",
    chatId: -1001,
    access: deniedAccess,
  });
  assert.equal(afterBlock.entries.length, 1);
  assert.equal(afterBlock.entries[0]!.text, "Check this updated excerpt");
  assert.equal(afterBlock.entries[0]!.quotedText, undefined);
  assert.equal(afterBlock.entries[0]!.externalReplyFrom, undefined);
  assert.equal("quotedSenderId" in afterBlock.entries[0]!, false);

  // New message quoting a blocked user (reply_to_message or external_reply) omits quotedText/externalReplyFrom,
  // and later edits cannot revive redacted quote data.
  buffer.recordMessage({
    profileName: "default",
    access: deniedAccess,
    message: {
      message_id: 11,
      date: 510,
      chat: { id: -1001, type: "supergroup" },
      from: { id: 42, username: "alice" },
      text: "Responding to blocked reply",
      reply_to_message: { message_id: 9, from: { id: 77, username: "bob" } },
      quote: { text: "Secret blocked text", is_manual: true },
    },
  });
  for (const [message_id, text] of [[10, "Edited after block"], [11, "Responding to blocked reply"]] as const) {
    buffer.recordMessage({
      profileName: "default",
      access: deniedAccess,
      edited: true,
      updateId: 3,
      message: {
        message_id, text, date: 500, edit_date: 515,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, username: "alice" },
        // Telegram can omit the replied author on edit. No new proof of origin
        // is needed to keep the original suppression in force.
        quote: { text: "Attempted revival", is_manual: true },
      },
    });
  }
  const blockedSearch = buffer.query({
    profileName: "default",
    chatId: -1001,
    access: deniedAccess,
    params: { query: "blocked text" },
  });
  assert.equal(blockedSearch.entries.length, 0);
  const allAfter = buffer.query({
    profileName: "default",
    chatId: -1001,
    access: deniedAccess,
  });
  assert.deepEqual(
    allAfter.entries.map((entry) => ({
      id: entry.messageId,
      text: entry.text,
      quotedText: entry.quotedText,
      externalReplyFrom: entry.externalReplyFrom,
    })),
    [
      { id: 10, text: "Edited after block", quotedText: undefined, externalReplyFrom: undefined },
      { id: 11, text: "Responding to blocked reply", quotedText: undefined, externalReplyFrom: undefined },
    ],
  );
});
