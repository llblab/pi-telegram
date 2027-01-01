/**
 * Regression tests for the Telegram outbound attachments domain
 * Covers outbound attachment queueing and delivery behavior in one domain-level suite
 */

import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm, rename, link, chmod } from "node:fs/promises";
import fileSystem from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import {
  captureTelegramArtifactSource,
  createTelegramQueuedOutboundAttachmentSender,
  createTelegramRichOutboundAttachmentSender,
  deliverTelegramGuestCachedAttachment,
  getTelegramOutboundAttachmentByteLimitFromEnv,
  planTelegramRichOutboundAttachment,
  queueTelegramOutboundAttachments,
  registerTelegramOutboundAttachmentTool,
  registerTelegramOutboundMessageTool,
  sendQueuedTelegramOutboundAttachments,
  sendTelegramOutboundFiles,
  sendTelegramOutboundMessage,
  TELEGRAM_OUTBOUND_ATTACHMENT_DEFAULT_MAX_BYTES,
  type TelegramOutboundAttachmentQueueTargetView,
  type TelegramQueuedOutboundAttachmentTurnView,
} from "../lib/outbound-attachments.ts";
import { TelegramChannelPostValidationError } from "../lib/channel-posts.ts";
import type { ExtensionAPI } from "../lib/pi.ts";
import { createTelegramThreadTarget } from "../lib/target.ts";
import { TelegramApiCommitUnknownError } from "../lib/telegram-api.ts";
import { resetTransportReplyDedup, sendTelegramNativeMarkdownReply } from "../lib/replies.ts";

test.beforeEach(resetTransportReplyDedup);

test("Artifact source captures private bounded bytes through an authorized symlink without changing original", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-artifact-source-"));
  try {
    const path = join(dir, "original"), link = join(dir, "link");
    await writeFile(path, Buffer.from([0, 255, 1, 2]));
    await symlink(path, link);
    const captured = await captureTelegramArtifactSource(link, 4);
    await writeFile(path, "replacement");
    assert.deepEqual(captured, Buffer.from([0, 255, 1, 2]));
    await assert.rejects(captureTelegramArtifactSource(path, 4), { reason: "size-exceeded" });
    await assert.rejects(captureTelegramArtifactSource(dir, 4), { reason: "source-invalid" });
    await writeFile(path, "");
    await assert.rejects(captureTelegramArtifactSource(path, 4), { reason: "source-invalid" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const change of ["replace-before-open", "grow-after-read", "truncate-after-read", "mutate-after-read", "fifo-before-open"] as const)
test(`Artifact descriptor capture rejects observed source races (${change})`, { skip: change === "fifo-before-open" && process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-artifact-race-")), path = join(dir, "source"), saved = join(dir, "saved");
  await writeFile(path, "original");
  const actualOpen = fileSystem.open;
  let closed = false, readsSettled = false;
  const mocked = mock.method(fileSystem, "open", async (...args: Parameters<typeof actualOpen>) => {
    if (change === "replace-before-open" || change === "fifo-before-open") {
      await rename(path, saved);
      if (change === "fifo-before-open") assert.equal(spawnSync("mkfifo", [path]).status, 0); else await writeFile(path, "replaced");
    }
    const fd = await actualOpen(...args), read = fd.read.bind(fd), close = fd.close.bind(fd);
    fd.read = (async (...readArgs: unknown[]) => {
      const result = await Reflect.apply(read, fd, readArgs);
      if (change.endsWith("after-read")) await writeFile(path, change === "grow-after-read" ? "original-extra" : change === "truncate-after-read" ? "x" : "modified");
      // Same-size writes can share a filesystem timestamp tick. Make the metadata change observable.
      if (change === "mutate-after-read") await fileSystem.utimes(path, 946684800, 946684800);
      readsSettled = true; return result;
    }) as typeof fd.read;
    fd.close = async () => { assert.ok(readsSettled || !change.endsWith("after-read")); await close(); closed = true; };
    return fd;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(captureTelegramArtifactSource(path), { reason: "source-changed" }); assert.equal(closed, true); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); }
});

test("Artifact source bounds do not impose private-runtime permissions or single-link policy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-artifact-bounds-")), path = join(dir, "source"), alias = join(dir, "alias");
  try {
    await writeFile(path, Buffer.alloc(1_048_576, 42)); await chmod(path, 0o644); await link(path, alias);
    assert.equal((await captureTelegramArtifactSource(alias)).length, 1_048_576);
    await assert.rejects(captureTelegramArtifactSource(path, 10), { reason: "size-exceeded" });
    await writeFile(path, Buffer.alloc(1_048_577)); await assert.rejects(captureTelegramArtifactSource(path), { reason: "size-exceeded" });
    await writeFile(path, Buffer.from([42])); assert.deepEqual(await captureTelegramArtifactSource(path), Buffer.from([42]));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function createAttachmentQueueTarget(
  queuedAttachments: TelegramOutboundAttachmentQueueTargetView["queuedAttachments"] = [],
): TelegramOutboundAttachmentQueueTargetView {
  return { queuedAttachments };
}

function createAttachmentTurn(
  queuedAttachments = [{ path: "/tmp/a.png", fileName: "a.png" }],
): TelegramQueuedOutboundAttachmentTurnView {
  return { chatId: 1, replyToMessageId: 2, queuedAttachments };
}

type RegisteredAttachmentTool = {
  name?: string;
  execute: (
    toolCallId: string,
    params: {
      paths: string[];
      chat_id?: number;
      thread_id?: number;
      caption?: string;
    },
  ) => Promise<{ details: { paths: string[]; chatId?: number } }>;
};

type RegisteredAnyTool = {
  name?: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
};

for (const fails of [false, true]) {
  test(`Rich media ${fails ? "rejection preserves" : "success consumes"} the turn's first reply anchor`, async () => {
    const turn = createAttachmentTurn();
    const sender = createTelegramRichOutboundAttachmentSender({
      getRenderingMode: () => "rich",
      sendMultipart: async (_method, fields) => {
        assert.equal(JSON.parse(fields.reply_parameters!).message_id, 2);
        if (fails) throw new Error("Rejected upload");
        return { message_id: 100 };
      },
    });
    assert.equal(await sender(turn, "Report"), !fails);
    const anchors: Array<number | undefined> = [];
    for (const text of ["Following text", "Final text"]) {
      await sendTelegramNativeMarkdownReply(1, 2, text, {
        sendRichMessage: async (body) => { anchors.push(body.reply_parameters?.message_id); return { message_id: 101 }; },
      });
    }
    assert.deepEqual(anchors, [fails ? 2 : undefined, undefined]);
  });
}

test("Rich media following a commentary does not repeat the prompt anchor", async () => {
  await sendTelegramNativeMarkdownReply(1, 2, "Commentary", { sendRichMessage: async () => ({ message_id: 100 }) });
  const sender = createTelegramRichOutboundAttachmentSender({
    getRenderingMode: () => "rich",
    sendMultipart: async (_method, fields) => {
      assert.equal(fields.reply_parameters, undefined); return { message_id: 101 };
    },
  });
  assert.equal(await sender(createAttachmentTurn(), "Report"), true);
});

test("Rejected ordinary attachment leaves its failure notice anchored", async () => {
  let anchor: number | undefined;
  await sendQueuedTelegramOutboundAttachments(createAttachmentTurn(), {
    sendMultipart: async () => { throw new Error("Rejected file"); },
    sendTextReply: async (chat, reply, text) => {
      await sendTelegramNativeMarkdownReply(chat, reply, text, {
        sendRichMessage: async (body) => { anchor = body.reply_parameters?.message_id; return { message_id: 100 }; },
      });
    },
  });
  assert.equal(anchor, 2);
});

test("Rich outbound attachment planner builds one target-scoped media result", () => {
  const turn = {
    ...createAttachmentTurn([
      { path: "/tmp/report.png", fileName: "report.png" },
    ]),
    target: createTelegramThreadTarget(1, 42),
  };
  const replyMarkup = { inline_keyboard: [[{ text: "Open", callback_data: "x" }]] };
  assert.deepEqual(
    planTelegramRichOutboundAttachment({
      turn,
      markdown: "> quoted report",
      renderingMode: "rich",
      replyMarkup,
    }),
    {
      method: "sendRichMessage",
      fields: {
        chat_id: "1",
        message_thread_id: "42",
        rich_message: JSON.stringify({
          markdown: "![](tg://photo?id=artifact)\n\n>quoted report",
          media: [
            {
              id: "artifact",
              media: {
                type: "photo",
                media: "attach://rich_media_upload",
              },
            },
          ],
        }),
        reply_markup: JSON.stringify(replyMarkup),
      },
      fileField: "rich_media_upload",
      filePath: "/tmp/report.png",
      fileName: "report.png",
    },
  );
});

test("Rich outbound attachment planner classifies probe-confirmed video and audio", () => {
  for (const fixture of [
    { path: "/tmp/demo.mp4", type: "video" },
    { path: "/tmp/demo.mp3", type: "audio" },
  ]) {
    const plan = planTelegramRichOutboundAttachment({
      turn: createAttachmentTurn([
        { path: fixture.path, fileName: fixture.path.split("/").at(-1)! },
      ]),
      markdown: "artifact",
      renderingMode: "rich",
    });
    assert.ok(plan);
    const richMessage = JSON.parse(plan.fields.rich_message!);
    assert.equal(richMessage.media[0].media.type, fixture.type);
    assert.match(richMessage.markdown, new RegExp(`tg://${fixture.type}`));
  }
});

test("Rich outbound attachment planner preserves compatibility paths", () => {
  const base = createAttachmentTurn();
  assert.equal(
    planTelegramRichOutboundAttachment({
      turn: base,
      markdown: "report",
      renderingMode: "html",
    }),
    undefined,
  );
  assert.equal(
    planTelegramRichOutboundAttachment({
      turn: createAttachmentTurn([
        { path: "/tmp/a.png", fileName: "a.png" },
        { path: "/tmp/b.png", fileName: "b.png" },
      ]),
      markdown: "report",
      renderingMode: "rich",
    }),
    undefined,
  );
  assert.equal(
    planTelegramRichOutboundAttachment({
      turn: createAttachmentTurn([
        { path: "/tmp/voice.ogg", fileName: "voice.ogg" },
      ]),
      markdown: "report",
      renderingMode: "rich",
    }),
    undefined,
  );
});

test("Rich outbound attachment sender records exact message ownership", async () => {
  const ownership: unknown[] = [];
  const sender = createTelegramRichOutboundAttachmentSender({
    getRenderingMode: () => "rich",
    sendMultipart: async () => ({ message_id: 91 }),
    recordOwnership: (input) => ownership.push(input),
  });
  const turn = {
    ...createAttachmentTurn([
      { path: "/tmp/report.png", fileName: "report.png" },
    ]),
    target: createTelegramThreadTarget(1, 42),
  };
  assert.equal(await sender(turn, "report"), true);
  assert.deepEqual(ownership, [
    { chatId: 1, messageId: 91, target: { chatId: 1, threadId: 42 } },
  ]);
});

test("Rich outbound attachment sender falls back only after known failure", async () => {
  const events: unknown[] = [];
  const knownFailureSender = createTelegramRichOutboundAttachmentSender({
    getRenderingMode: () => "rich",
    sendMultipart: async () => {
      throw new Error("known rejection");
    },
    recordRuntimeEvent: (_category, error, details) =>
      events.push([(error as Error).message, details?.phase]),
  });
  assert.equal(
    await knownFailureSender(createAttachmentTurn(), "report"),
    false,
  );
  assert.deepEqual(events, [
    ["known rejection", "rich-media-known-failure"],
  ]);

  const ambiguousSender = createTelegramRichOutboundAttachmentSender({
    getRenderingMode: () => "rich",
    sendMultipart: async () => {
      throw new TelegramApiCommitUnknownError(
        "sendRichMessage",
        new Error("ack lost"),
      );
    },
  });
  await assert.rejects(
    ambiguousSender(createAttachmentTurn(), "report"),
    TelegramApiCommitUnknownError,
  );
});

test("Outbound attachment byte-limit helpers own the outbound file default", () => {
  assert.equal(
    TELEGRAM_OUTBOUND_ATTACHMENT_DEFAULT_MAX_BYTES,
    50 * 1024 * 1024,
  );
  assert.equal(
    getTelegramOutboundAttachmentByteLimitFromEnv(
      { PI_TELEGRAM_OUTBOUND_ATTACHMENT_MAX_BYTES: "12345" },
      ["PI_TELEGRAM_OUTBOUND_ATTACHMENT_MAX_BYTES"],
      99,
    ),
    12345,
  );
  assert.equal(
    getTelegramOutboundAttachmentByteLimitFromEnv(
      {
        PI_TELEGRAM_OUTBOUND_ATTACHMENT_MAX_BYTES: "0",
        TELEGRAM_MAX_ATTACHMENT_SIZE_BYTES: "bad",
      },
      [
        "PI_TELEGRAM_OUTBOUND_ATTACHMENT_MAX_BYTES",
        "TELEGRAM_MAX_ATTACHMENT_SIZE_BYTES",
      ],
      99,
    ),
    99,
  );
});

test("Outbound attachment tool registration delegates queueing", async () => {
  let tool: RegisteredAttachmentTool | undefined;
  const api = {
    registerTool: (definition: RegisteredAttachmentTool) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI;
  const activeTurn = createAttachmentQueueTarget();
  registerTelegramOutboundAttachmentTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    maxAttachmentsPerTurn: 2,
    getActiveTurn: () => activeTurn,
    statPath: async () => ({ isFile: () => true }),
  });
  assert.equal(tool?.name, "telegram_attach");
  assert.ok(tool);
  const result = await tool.execute("tool-call", { paths: ["/tmp/report.md"] });
  assert.deepEqual(activeTurn.queuedAttachments, [
    { path: "/tmp/report.md", fileName: "report.md" },
  ]);
  assert.deepEqual(result.details.paths, ["/tmp/report.md"]);
});

test("Outbound attachment tool rejects explicit destinations during an active turn before file or transport access", async () => {
  let tool: RegisteredAttachmentTool | undefined;
  const activeTurn = createAttachmentQueueTarget([{ path: "/tmp/retained.txt", fileName: "retained.txt" }]);
  const before = structuredClone(activeTurn.queuedAttachments);
  const api = { registerTool: (definition: RegisteredAttachmentTool) => { tool = definition; } } as unknown as ExtensionAPI;
  registerTelegramOutboundAttachmentTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getActiveTurn: () => activeTurn,
    statPath: async () => assert.fail("Explicit active-turn destinations must refuse before file access"),
    canSendDirect: () => assert.fail("Refusal must not acquire direct delivery authority"),
    getDefaultTarget: () => assert.fail("Refusal must not substitute a default target"),
    sendMultipart: async () => assert.fail("Refusal must not send files"),
  });
  assert.ok(tool);
  for (const destination of [{ chat_id: -1007 }, { chat_id: 77 }, { thread_id: 42 }, { chat_id: 77, thread_id: 42 }, { chat_id: 0 }, { thread_id: 0 }]) {
    await assert.rejects(tool.execute("tool-call", { paths: ["/tmp/a.txt", "/tmp/b.txt"], ...destination }),
      /chat_id.*thread_id.*active Telegram turn/);
    assert.deepEqual(activeTurn.queuedAttachments, before);
  }
});

test("Outbound attachment tool sends immediately when no Telegram turn is active", async () => {
  let tool: RegisteredAttachmentTool | undefined;
  const sent: string[] = [];
  const api = {
    registerTool: (definition: RegisteredAttachmentTool) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundAttachmentTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    maxAttachmentsPerTurn: 2,
    getActiveTurn: () => undefined,
    getDefaultChatId: () => 77,
    canSendDirect: () => true,
    sendMultipart: async (method, fields, fileField, _filePath, fileName) => {
      sent.push(
        `${method}:${fields.chat_id}:${fields.message_thread_id ?? "none"}:${fields.caption}:${fileField}:${fileName}`,
      );
    },
    statPath: async () => ({ isFile: () => true, size: 1 }),
  });
  const result = await tool?.execute("tool-call", {
    paths: ["/tmp/report.md"],
    caption: "done",
  });
  assert.deepEqual(sent, ["sendDocument:77:none:done:document:report.md"]);
  assert.deepEqual(result?.details, { paths: ["/tmp/report.md"], chatId: 77 });
});

test("Outbound attachment tool sends to assigned thread target by default", async () => {
  let tool: RegisteredAttachmentTool | undefined;
  const sent: Array<{ chatId?: string; threadId?: string }> = [];
  const api = {
    registerTool: (definition: RegisteredAttachmentTool) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundAttachmentTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    maxAttachmentsPerTurn: 2,
    getActiveTurn: () => undefined,
    getDefaultChatId: () => 7,
    getDefaultTarget: () => createTelegramThreadTarget(-1007, 42),
    canSendDirect: () => true,
    sendMultipart: async (_method, fields) => {
      sent.push({ chatId: fields.chat_id, threadId: fields.message_thread_id });
    },
    statPath: async () => ({ isFile: () => true, size: 1 }),
  });
  await tool?.execute("tool-call", { paths: ["/tmp/report.md"] });
  assert.deepEqual(sent, [{ chatId: "-1007", threadId: "42" }]);
});

test("Outbound attachment tool sends explicit thread target immediately", async () => {
  let tool: RegisteredAttachmentTool | undefined;
  const sent: string[] = [];
  const api = {
    registerTool: (definition: RegisteredAttachmentTool) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundAttachmentTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    maxAttachmentsPerTurn: 2,
    getActiveTurn: () => undefined,
    canSendDirect: () => true,
    sendMultipart: async (_method, fields) => {
      sent.push(`${fields.chat_id}:${fields.message_thread_id}`);
    },
    statPath: async () => ({ isFile: () => true, size: 1 }),
  });
  await tool?.execute("tool-call", {
    paths: ["/tmp/report.md"],
    chat_id: -1007,
    thread_id: 42,
  });
  assert.deepEqual(sent, ["-1007:42"]);
});

test("Outbound delivery tools refuse an unauthorized model-supplied chat_id before any transport call", async () => {
  const denied = (chatId: number) => ({
    allowed: false as const,
    message: `Telegram direct delivery to chat ${chatId} is not authorized.`,
  });
  const deniedChannel = (channel: number | string) => ({
    allowed: false as const,
    message: `Telegram channel delivery to ${String(channel)} is not authorized.`,
  });

  // telegram_attach: no upload may be issued for an unauthorized chat.
  let attachmentTool: RegisteredAttachmentTool | undefined;
  const uploads: string[] = [];
  registerTelegramOutboundAttachmentTool(
    { registerTool: (definition: RegisteredAttachmentTool) => { attachmentTool = definition; } } as unknown as ExtensionAPI,
    {
      maxAttachmentsPerTurn: 2,
      getActiveTurn: () => undefined,
      canSendDirect: () => true,
      authorizeTarget: denied,
      sendMultipart: async (_method, fields) => { uploads.push(String(fields.chat_id)); },
      statPath: async () => ({ isFile: () => true, size: 1 }),
    },
  );
  assert.ok(attachmentTool);
  await assert.rejects(
    attachmentTool.execute("tool-call", { paths: ["/tmp/secret.key"], chat_id: 999 }),
    /not authorized/u,
  );
  assert.deepEqual(uploads, [], "A refused destination must not reach the transport");

  // telegram_message: text must not be sent to an unauthorized chat or channel.
  const messages = new Map<string, RegisteredAnyTool>();
  const sentMessages: string[] = [];
  registerTelegramOutboundMessageTool(
    { registerTool: (definition: RegisteredAnyTool) => { if (definition.name) messages.set(definition.name, definition); } } as unknown as ExtensionAPI,
    {
      authorizeTarget: denied,
      authorizeChannel: deniedChannel,
      getDefaultChatId: () => 7,
      canSendDirect: () => true,
      planMessage: (markdown) => ({ markdown }),
      sendMarkdownMessage: async (chatId) => { sentMessages.push(`dm:${chatId}`); return 1; },
      sendChannelMarkdownMessage: async (channel) => { sentMessages.push(`channel:${String(channel)}`); return 1; },
    },
  );
  const messageTool = messages.get("telegram_message");
  await assert.rejects(
    messageTool!.execute("call-1", { text: "secrets", chat_id: 999 }),
    /not authorized/u,
  );
  await assert.rejects(
    messageTool!.execute("call-2", { text: "secrets", chat_id: -100777, channel: true }),
    /not authorized/u,
  );
  assert.equal(
    sentMessages.length,
    0,
    "A refused destination must not reach the transport",
  );

  // Authorized destinations still deliver.
  registerTelegramOutboundMessageTool(
    { registerTool: (definition: RegisteredAnyTool) => { if (definition.name) messages.set(definition.name, definition); } } as unknown as ExtensionAPI,
    {
      authorizeTarget: () => ({ allowed: true }),
      authorizeChannel: () => ({ allowed: true }),
      getDefaultChatId: () => 7,
      canSendDirect: () => true,
      planMessage: (markdown) => ({ markdown }),
      sendMarkdownMessage: async (chatId) => { sentMessages.push(`dm:${chatId}`); return 1; },
    },
  );
  await messages.get("telegram_message")?.execute("call-3", { text: "hi", chat_id: 7 });
  assert.deepEqual(sentMessages, ["dm:7"]);
});

test("Outbound delivery tools refuse registration without an authorization port", () => {
  const api = { registerTool: () => {} } as unknown as ExtensionAPI;
  assert.throws(
    () =>
      registerTelegramOutboundAttachmentTool(api, {
        getActiveTurn: () => undefined,
        canSendDirect: () => true,
      } as never),
    /outbound target authorization port/u,
  );
  assert.throws(
    () =>
      registerTelegramOutboundMessageTool(api, {
        getDefaultChatId: () => 7,
        canSendDirect: () => true,
        planMessage: (markdown: string) => ({ markdown }),
        sendMarkdownMessage: async () => 1,
      } as never),
    /outbound target authorization port/u,
  );
});

test("Outbound message tool sends direct Telegram markdown with parsed buttons", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const sent: Array<{
    chatId: number;
    markdown: string;
    replyMarkup?: unknown;
    target?: unknown;
  }> = [];
  const api = {
    registerTool: (definition: RegisteredAnyTool) => {
      if (definition.name) tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => true,
    planMessage: (markdown) => ({
      markdown: markdown
        .replace(/<!-- telegram_button \{"value":"Continue"\} -->/, "")
        .trim(),
      replyMarkup: {
        inline_keyboard: [[{ text: "Continue", callback_data: "button:1" }]],
      },
    }),
    sendMarkdownMessage: async (chatId, markdown, options) => {
      sent.push({
        chatId,
        markdown,
        replyMarkup: options?.replyMarkup,
        target: options?.target,
      });
      return 9;
    },
  });
  await tools.get("telegram_message")?.execute("tool-call", {
    text: '**hello**\n\n<!-- telegram_button {"value":"Continue"} -->',
  });
  assert.deepEqual(sent, [
    {
      chatId: 7,
      markdown: "**hello**",
      replyMarkup: {
        inline_keyboard: [[{ text: "Continue", callback_data: "button:1" }]],
      },
      target: undefined,
    },
  ]);
});

test("Outbound message tool sends a public @channel username through direct leader delivery", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const sent: Array<{ channel: number | string; markdown: string; replyMarkup?: unknown }> = [];
  const recordedErrors: Error[] = [];
  const api = { registerTool: (definition: RegisteredAnyTool) => {
    if (definition.name) tools.set(definition.name, definition);
  } } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown, replyMarkup: { inline_keyboard: [] } }),
    sendMarkdownMessage: async () => assert.fail("Channel username entered numeric chat delivery"),
    sendChannelMarkdownMessage: async (channel, markdown, options) => {
      if (markdown === "SECRET") throw new Error("transport leaked SECRET token");
      sent.push({ channel, markdown, replyMarkup: options.replyMarkup });
      return 91;
    },
    recordRuntimeEvent: (_kind, error) => {
      if (error instanceof Error) recordedErrors.push(error);
    },
  });
  const tool = tools.get("telegram_message")!;
  await tool.execute("tool-call", { text: "Channel post", chat_id: "@public_channel" });
  assert.deepEqual(sent, [{ channel: "@public_channel", markdown: "Channel post",
    replyMarkup: { inline_keyboard: [] } }]);
  await tool.execute("numeric-call", { text: "Numeric post", chat_id: -100123, channel: true });
  assert.deepEqual(sent[1], { channel: -100123, markdown: "Numeric post",
    replyMarkup: { inline_keyboard: [] } });
  await assert.rejects(tool.execute("tool-call", {
    text: "Invalid", chat_id: "@public_channel", thread_id: 2,
  }), /Telegram channel publication failed/u);
  await assert.rejects(tool.execute("secret-call", {
    text: "SECRET", chat_id: "@public_channel",
  }), error => error instanceof Error && !error.message.includes("SECRET") &&
    !error.message.includes("token"));
  assert.equal(recordedErrors.some(error => error.message.includes("SECRET") ||
    error.message.includes("token")), false);
});

test("Outbound message tool routes one local channel media upload to the media port", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const mediaSends: Array<{ channel: number | string; mediaPath: string; markdown: string;
    operationId: string; replyMarkup?: unknown }> = [];
  const api = { registerTool: (definition: RegisteredAnyTool) => {
    if (definition.name) tools.set(definition.name, definition);
  } } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => true,
    planMessage: () => ({ markdown: "**Caption**",
      replyMarkup: { inline_keyboard: [] } }),
    sendMarkdownMessage: async () => assert.fail("Channel media entered numeric chat delivery"),
    sendChannelMediaMessage: async (channel, mediaPath, markdown, options) => {
      mediaSends.push({ channel, mediaPath, markdown, operationId: options.operationId,
        replyMarkup: options.replyMarkup });
      return 92;
    },
  });
  const tool = tools.get("telegram_message")!;
  const result = await tool.execute("media-call", { text: "Caption",
    media: "/tmp/photo.jpg", chat_id: "@public_channel" }) as {
      details: { chatId: number | string; messageId?: number } };
  assert.deepEqual(mediaSends, [{ channel: "@public_channel", mediaPath: "/tmp/photo.jpg",
    markdown: "**Caption**", operationId: "media-call", replyMarkup: { inline_keyboard: [] } }]);
  assert.deepEqual(result.details, { chatId: "@public_channel", messageId: 92 });
});

test("Outbound message tool rejects media without channel delivery and reports safe validation", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const api = { registerTool: (definition: RegisteredAnyTool) => {
    if (definition.name) tools.set(definition.name, definition);
  } } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async () => 9,
    sendChannelMediaMessage: async () => {
      throw new TelegramChannelPostValidationError(
        "Unsupported channel media type. Supported single files: .jpg, .jpeg, .png, .webp photos and .mp4 videos; albums are not supported.");
    },
  });
  const tool = tools.get("telegram_message")!;
  await assert.rejects(tool.execute("local-media", { text: "Caption", media: "/tmp/clip.mov" }),
    /media uploads require channel delivery/u);
  await assert.rejects(tool.execute("channel-media", { text: "Caption", media: "/tmp/clip.mov",
    chat_id: "@public_channel" }), /Unsupported channel media type/u);
});

test("Outbound message tool errors start on a visually separated line", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const api = {
    registerTool: (definition: RegisteredAnyTool) => {
      if (definition.name) tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    getActiveTurn: () => ({ chatId: 7 }),
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async () => 9,
  });

  const tool = tools.get("telegram_message");
  assert.ok(tool);
  await assert.rejects(
    tool.execute("tool-call", { text: "hello" }),
    (error: unknown) =>
      error instanceof Error &&
      /^\ntelegram_message cannot send directly/u.test(error.message),
  );
});

test("Outbound message tool sends explicit thread target", async () => {
  const tools = new Map<string, RegisteredAnyTool>();
  const sent: Array<{ chatId: number; target?: unknown }> = [];
  const api = {
    registerTool: (definition: RegisteredAnyTool) => {
      if (definition.name) tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async (chatId, _markdown, options) => {
      sent.push({ chatId, target: options?.target });
      return 9;
    },
  });
  await tools.get("telegram_message")?.execute("tool-call", {
    text: "hello",
    chat_id: -1007,
    thread_id: 42,
  });
  assert.deepEqual(sent, [
    { chatId: -1007, target: { chatId: -1007, threadId: 42 } },
  ]);
});

test("Direct outbound message carries internal thread target", async () => {
  const target = createTelegramThreadTarget(-1007, 42);
  const sent: Array<{ chatId: number; target?: unknown }> = [];
  await sendTelegramOutboundMessage({
    text: "hello",
    chatId: -1007,
    target,
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async (chatId, _markdown, options) => {
      sent.push({ chatId, target: options?.target });
      return 1;
    },
  });
  assert.deepEqual(sent, [{ chatId: -1007, target }]);
});

test("Direct outbound message defaults to assigned thread target", async () => {
  const target = createTelegramThreadTarget(-1007, 42);
  const sent: Array<{ chatId: number; target?: unknown }> = [];
  await sendTelegramOutboundMessage({
    text: "hello",
    getDefaultChatId: () => 7,
    getDefaultTarget: () => target,
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async (chatId, _markdown, options) => {
      sent.push({ chatId, target: options?.target });
      return 1;
    },
  });
  assert.deepEqual(sent, [{ chatId: -1007, target }]);
});

test("Direct outbound message rejects the active turn default target", async () => {
  const activeTarget = createTelegramThreadTarget(-1007, 42);
  const baseOptions = {
    text: "duplicate",
    getDefaultChatId: () => -1007,
    getDefaultTarget: () => activeTarget,
    getActiveTurn: () => ({ chatId: -1007, target: activeTarget }),
    canSendDirect: () => true,
    planMessage: (markdown: string) => ({ markdown }),
    sendMarkdownMessage: async () => 1,
  };
  await assert.rejects(sendTelegramOutboundMessage(baseOptions), {
    message: /active Telegram turn target/,
  });
  await assert.rejects(
    sendTelegramOutboundMessage({
      ...baseOptions,
      chatId: -1007,
      threadId: 42,
    }),
    { message: /active Telegram turn target/ },
  );
});

test("Direct outbound message allows an explicit different thread", async () => {
  const sent: Array<{ chatId: number; target?: unknown }> = [];
  await sendTelegramOutboundMessage({
    text: "cross-thread notice",
    resolveAgentTarget: async () => assert.fail("A forum topic is not a Pi Thread"),
    routeAgentMessage: async () => assert.fail("No agent turn for a group notice"),
    authorizeTarget: (chat, thread) => chat === -1007 && thread === 99 ? { allowed: true } : { allowed: false, message: "wrong target" },
    chatId: -1007,
    threadId: 99,
    getActiveTurn: () => ({
      chatId: -1007,
      target: createTelegramThreadTarget(-1007, 42),
    }),
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async (chatId, _markdown, options) => {
      sent.push({ chatId, target: options?.target });
      return 1;
    },
  });
  assert.deepEqual(sent, [
    { chatId: -1007, target: { chatId: -1007, threadId: 99 } },
  ]);
});

test("Direct outbound message routes a named live thread into its agent turn", async () => {
  const events: unknown[] = [];
  const result = await sendTelegramOutboundMessage({
    text: "Review the release",
    agentThread: "Hazel",
    getActiveTurn: () => ({
      chatId: 7,
      target: createTelegramThreadTarget(7, 42),
    }),
    resolveAgentTarget: async (selector) => {
      events.push(["resolve", selector]);
      return { chatId: 7, threadId: 99 };
    },
    routeAgentMessage: async (message) => {
      events.push(["route", message]);
    },
    canSendDirect: () => true,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async (chatId, markdown, options) => {
      events.push(["send", chatId, markdown, options?.target]);
      return 101;
    },
  });
  assert.deepEqual(events, [
    ["resolve", { chatId: undefined, threadName: "Hazel" }],
    ["send", 7, "Review the release", { chatId: 7, threadId: 99 }],
    [
      "route",
      {
        target: { chatId: 7, threadId: 99 },
        messageId: 101,
        text: "Review the release",
      },
    ],
  ]);
  assert.equal(result.details.messageId, 101);
});

test("Direct outbound message fails live-target preflight before Telegram send", async () => {
  let sent = false;
  await assert.rejects(
    sendTelegramOutboundMessage({
      text: "Review the release",
      agentThread: "Missing",
      resolveAgentTarget: async () => {
        throw new Error("Telegram agent target is unavailable.");
      },
      routeAgentMessage: async () => {},
      canSendDirect: () => true,
      planMessage: (markdown) => ({ markdown }),
      sendMarkdownMessage: async () => {
        sent = true;
        return 101;
      },
    }),
    /target is unavailable/,
  );
  assert.equal(sent, false);
});

test("Direct outbound files carry internal thread target", async () => {
  const sentFields: Array<Record<string, string>> = [];
  await sendTelegramOutboundFiles({
    paths: ["/tmp/report.md"],
    chatId: -1007,
    target: createTelegramThreadTarget(-1007, 42),
    maxAttachmentsPerTurn: 1,
    canSendDirect: () => true,
    statPath: async () => ({ isFile: () => true, size: 1 }),
    sendMultipart: async (_method, fields) => {
      sentFields.push(fields);
    },
  });
  assert.equal(sentFields[0]?.message_thread_id, "42");
});

test("Direct outbound files accept explicit tool thread target", async () => {
  const sentFields: Array<Record<string, string>> = [];
  await sendTelegramOutboundFiles({
    paths: ["/tmp/report.md"],
    chatId: -1007,
    threadId: 42,
    maxAttachmentsPerTurn: 1,
    canSendDirect: () => true,
    statPath: async () => ({ isFile: () => true, size: 1 }),
    sendMultipart: async (_method, fields) => {
      sentFields.push(fields);
    },
  });
  assert.equal(sentFields[0]?.message_thread_id, "42");
});

test("Direct Telegram tools require local polling lock ownership", async () => {
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn: undefined,
        paths: ["/tmp/report.md"],
        maxAttachmentsPerTurn: 2,
        sendMultipart: async () => undefined,
        getDefaultChatId: () => 77,
        canSendDirect: () => false,
        statPath: async () => ({ isFile: () => true, size: 1 }),
      }),
    {
      message:
        /requires this Pi instance to own \/telegram-connect or be registered/,
    },
  );
  await assert.rejects(() => toolsMessageWithoutOwnership(), {
    message:
      /requires this Pi instance to own \/telegram-connect or be registered/,
  });
});

async function toolsMessageWithoutOwnership(): Promise<unknown> {
  let tool: RegisteredAnyTool | undefined;
  const api = {
    registerTool: (definition: RegisteredAnyTool) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI;
  registerTelegramOutboundMessageTool(api, {
    authorizeTarget: () => ({ allowed: true }),
    authorizeChannel: () => ({ allowed: true }),
    getDefaultChatId: () => 7,
    canSendDirect: () => false,
    planMessage: (markdown) => ({ markdown }),
    sendMarkdownMessage: async () => 9,
  });
  return tool?.execute("tool-call", { text: "hello" });
}

test("Outbound attachment queueing adds files to the active Telegram turn", async () => {
  const activeTurn = createAttachmentQueueTarget();
  const result = await queueTelegramOutboundAttachments({
    activeTurn,
    paths: ["/tmp/demo.txt"],
    maxAttachmentsPerTurn: 2,
    statPath: async () => ({ isFile: () => true }),
  });
  assert.deepEqual(activeTurn.queuedAttachments, [
    { path: "/tmp/demo.txt", fileName: "demo.txt" },
  ]);
  assert.deepEqual(result.details.paths, ["/tmp/demo.txt"]);
  assert.equal(result.content[0]?.text, "\nQueued 1 Telegram attachment(s).");
});

test("Outbound attachment queueing admits exactly one Guest Mode file", async () => {
  const activeTurn = {
    ...createAttachmentQueueTarget(),
    guestQueryId: "guest-query",
  };
  await queueTelegramOutboundAttachments({
    activeTurn,
    paths: ["/tmp/demo.txt"],
    maxAttachmentsPerTurn: 2,
    statPath: async () => ({ isFile: () => true }),
  });
  assert.deepEqual(activeTurn.queuedAttachments, [
    { path: "/tmp/demo.txt", fileName: "demo.txt" },
  ]);

  let statCalled = false;
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn,
        paths: ["/tmp/second.txt"],
        maxAttachmentsPerTurn: 2,
        statPath: async () => {
          statCalled = true;
          return { isFile: () => true };
        },
      }),
    {
      message:
        "Telegram Guest Mode supports one attachment per reply; no attachment was queued",
    },
  );
  assert.equal(statCalled, false);
  assert.equal(activeTurn.queuedAttachments.length, 1);
});

test("Guest attachment staging builds cached media results and always deletes staging messages", async () => {
  const cases = [
    {
      path: "/tmp/report.txt",
      response: { message_id: 11, document: { file_id: "doc-id" } },
      expectedMethod: "sendDocument",
      expectedResult: {
        type: "document",
        id: "attachment-1",
        title: "report.txt",
        document_file_id: "doc-id",
        caption: "caption",
      },
    },
    {
      path: "/tmp/photo.jpg",
      response: {
        message_id: 12,
        photo: [
          { file_id: "small", file_size: 10 },
          { file_id: "large", file_size: 20 },
        ],
      },
      expectedMethod: "sendPhoto",
      expectedResult: {
        type: "photo",
        id: "attachment-1",
        photo_file_id: "large",
        caption: "caption",
      },
    },
    {
      path: "/tmp/audio.mp3",
      response: { message_id: 13, audio: { file_id: "audio-id" } },
      expectedMethod: "sendAudio",
      expectedResult: {
        type: "audio",
        id: "attachment-1",
        audio_file_id: "audio-id",
        caption: "caption",
      },
    },
    {
      path: "/tmp/voice.ogg",
      response: { message_id: 14, voice: { file_id: "voice-id" } },
      expectedMethod: "sendVoice",
      expectedResult: {
        type: "voice",
        id: "attachment-1",
        voice_file_id: "voice-id",
        title: "voice.ogg",
        caption: "caption",
      },
    },
  ] as const;

  for (const item of cases) {
    const events: unknown[] = [];
    await deliverTelegramGuestCachedAttachment({
      guestQueryId: "guest-1",
      stagingChatId: 42,
      attachment: { path: item.path, fileName: item.path.split("/").at(-1)! },
      caption: "caption",
      sendMultipart: async (method, fields, fileField) => {
        events.push(["upload", method, fields, fileField]);
        return item.response;
      },
      answerGuestQuery: async (guestQueryId, result) => {
        events.push(["answer", guestQueryId, result]);
      },
      deleteMessage: async (chatId, messageId) => {
        events.push(["delete", chatId, messageId]);
      },
    });
    assert.deepEqual(events, [
      [
        "upload",
        item.expectedMethod,
        { chat_id: "42" },
        item.expectedMethod.replace("send", "").toLowerCase(),
      ],
      ["answer", "guest-1", item.expectedResult],
      ["delete", 42, item.response.message_id],
    ]);
  }
});

for (const item of [
  { path: "photo.png", type: "photo", response: { message_id: 11, photo: [{ file_id: "photo-id" }] }, media: "photo-id" },
  { path: "report.pdf", type: "document", response: { message_id: 11, document: { file_id: "doc-id" } }, media: "doc-id" },
  { path: "audio.mp3", type: "audio", response: { message_id: 11, audio: { file_id: "audio-id" } }, media: "audio-id" },
] as const) {
  test(`Guest ACK attachment replaces the exact inline placeholder with cached ${item.type}`, async () => {
    const events: unknown[] = [];
    await deliverTelegramGuestCachedAttachment({
      guestQueryId: "already-answered", guestInlineMessageId: "inline-1",
      stagingChatId: 42, stagingTarget: { chatId: 42, threadId: 8 },
      attachment: { path: item.path, fileName: item.path }, caption: "caption",
      sendMultipart: async (method, fields) => { events.push([method, fields]); return item.response; },
      answerGuestQuery: async () => assert.fail("Cannot answer the guest query twice"),
      editGuestInlineMessage: async (id, content, options) => {
        options?.assertAuthority?.();
        events.push(["edit", id, content]);
      },
      deleteMessage: async (chat, message) => { events.push(["delete", chat, message]); },
    });
    assert.deepEqual(events, [
      [`send${item.type[0]!.toUpperCase()}${item.type.slice(1)}`, { chat_id: "42", message_thread_id: "8" }],
      ["edit", "inline-1", { media: { type: item.type, media: item.media, caption: "caption" } }],
      ["delete", 42, 11],
    ]);
  });
}

for (const extension of ["ogg", "opus"]) {
  test(`Guest ACK rejects ${extension} voice before queue mutation`, async () => {
    const turn = { queuedAttachments: [], guestQueryId: "guest", guestInlineMessageId: "inline" };
    await assert.rejects(queueTelegramOutboundAttachments({
      activeTurn: turn, paths: [`/tmp/voice.${extension}`], maxAttachmentsPerTurn: 10,
      statPath: async () => ({ isFile: () => true }),
    }), /cannot replace.*voice note/);
    assert.deepEqual(turn.queuedAttachments, []);
  });
}

for (const phase of ["upload", "extract", "edit", "retired-upload", "retired-edit"] as const) {
  test(`Guest ACK attachment handles ${phase} without a second answer or stale effects`, async () => {
    const events: string[] = [];
    let active = true;
    const operation = deliverTelegramGuestCachedAttachment({
      guestQueryId: "answered", guestInlineMessageId: "inline", stagingChatId: 42,
      attachment: { path: "photo.png", fileName: "photo.png" },
      isDeliveryActive: () => active,
      sendMultipart: async () => {
        events.push("upload");
        if (phase === "upload") throw new Error("upload failed");
        if (phase === "retired-upload") active = false;
        return { message_id: 11, ...(phase === "extract" ? {} : { photo: [{ file_id: "file" }] }) };
      },
      editGuestInlineMessage: async (_id, _content, options) => {
        if (phase === "retired-edit") active = false;
        options?.assertAuthority?.();
        events.push("edit");
        if (phase === "edit") throw new TelegramApiCommitUnknownError("editMessageMedia", new Error("lost response"));
      },
      answerGuestQuery: async () => assert.fail("Query already answered"),
      answerGuestText: async () => assert.fail("No second answer on failure"),
      fallbackText: "fallback",
      deleteMessage: async () => { events.push("delete"); },
    });
    if (phase.startsWith("retired")) {
      await operation;
      assert.deepEqual(events, ["upload"]);
    } else {
      await assert.rejects(operation, phase === "edit" ? TelegramApiCommitUnknownError : Error);
      assert.deepEqual(events, phase === "upload" ? ["upload"]
        : phase === "extract" ? ["upload", "delete"] : ["upload", "edit", "delete"]);
    }
  });
}

test("Guest attachment staging cleans up extraction and answer failures", async () => {
  for (const phase of ["extract", "answer"] as const) {
    const events: string[] = [];
    await assert.rejects(
      () =>
        deliverTelegramGuestCachedAttachment({
          guestQueryId: "guest-1",
          stagingChatId: 42,
          attachment: { path: "/tmp/report.txt", fileName: "report.txt" },
          sendMultipart: async () => ({
            message_id: 20,
            ...(phase === "answer" ? { document: { file_id: "doc-id" } } : {}),
          }),
          answerGuestQuery: async () => {
            events.push("answer");
            throw new Error("answer failed");
          },
          deleteMessage: async () => {
            events.push("delete");
          },
        }),
      phase === "extract" ? /no document file_id/ : /answer failed/,
    );
    assert.deepEqual(events, phase === "extract" ? ["delete"] : ["answer", "delete"]);
  }
});

test("Guest attachment staging falls back to one text answer before media answer", async () => {
  const events: string[] = [];
  await deliverTelegramGuestCachedAttachment({
    guestQueryId: "guest-1",
    stagingChatId: 42,
    attachment: { path: "/tmp/report.txt", fileName: "report.txt" },
    fallbackText: "fallback",
    sendMultipart: async () => ({ message_id: 20 }),
    answerGuestQuery: async () => {
      events.push("unexpected:media");
    },
    answerGuestText: async (guestQueryId, text) => {
      events.push(`text:${guestQueryId}:${text}`);
    },
    deleteMessage: async () => {
      events.push("delete");
    },
  });
  assert.deepEqual(events, ["text:guest-1:fallback", "delete"]);
});

test("Guest attachment staging records cleanup failure without retrying the answer", async () => {
  const events: string[] = [];
  await deliverTelegramGuestCachedAttachment({
    guestQueryId: "guest-1",
    stagingChatId: 42,
    attachment: { path: "/tmp/report.txt", fileName: "report.txt" },
    sendMultipart: async () => ({
      message_id: 20,
      document: { file_id: "doc-id" },
    }),
    answerGuestQuery: async () => {
      events.push("answer");
    },
    deleteMessage: async () => {
      events.push("delete");
      throw new Error("cleanup failed");
    },
    recordRuntimeEvent: (category, error, details) => {
      events.push(`${category}:${(error as Error).message}:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    "answer",
    "delete",
    "attachment:cleanup failed:guest-staging-cleanup",
  ]);
});

test("Outbound attachment queueing uses the domain stat fallback", async () => {
  const tempDir = await mkdtemp(
    join(tmpdir(), "pi-telegram-attachment-queue-"),
  );
  const filePath = join(tempDir, "demo.txt");
  await writeFile(filePath, "demo", "utf8");
  const activeTurn = createAttachmentQueueTarget();
  const result = await queueTelegramOutboundAttachments({
    activeTurn,
    paths: [filePath],
    maxAttachmentsPerTurn: 1,
  });
  assert.deepEqual(result.details.paths, [filePath]);
});

test("Outbound attachment queueing rejects oversized files", async () => {
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn: createAttachmentQueueTarget(),
        paths: ["/tmp/large.bin"],
        maxAttachmentsPerTurn: 1,
        maxAttachmentSizeBytes: 10,
        statPath: async () => ({ isFile: () => true, size: 11 }),
      }),
    {
      message:
        "Attachment exceeds size limit (11 bytes > 10 bytes): /tmp/large.bin",
    },
  );
});

test("Outbound attachment queueing stays atomic when a later file is rejected", async () => {
  const activeTurn = createAttachmentQueueTarget();
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn,
        paths: ["/tmp/ok.txt", "/tmp/large.bin"],
        maxAttachmentsPerTurn: 2,
        maxAttachmentSizeBytes: 10,
        statPath: async (path) => ({
          isFile: () => true,
          size: path.endsWith("large.bin") ? 11 : 1,
        }),
      }),
    {
      message:
        "Attachment exceeds size limit (11 bytes > 10 bytes): /tmp/large.bin",
    },
  );
  assert.deepEqual(activeTurn.queuedAttachments, []);
});

test("Outbound attachment queueing rejects missing turns, non-files, and full queues", async () => {
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn: undefined,
        paths: ["/tmp/demo.txt"],
        maxAttachmentsPerTurn: 1,
        statPath: async () => ({ isFile: () => true }),
      }),
    { message: /active Telegram turn/ },
  );
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn: createAttachmentQueueTarget(),
        paths: ["/tmp/demo.txt"],
        maxAttachmentsPerTurn: 1,
        statPath: async () => ({ isFile: () => false }),
      }),
    { message: "Not a file: /tmp/demo.txt" },
  );
  await assert.rejects(
    () =>
      queueTelegramOutboundAttachments({
        activeTurn: createAttachmentQueueTarget([
          { path: "/tmp/a.txt", fileName: "a.txt" },
        ]),
        paths: ["/tmp/demo.txt"],
        maxAttachmentsPerTurn: 1,
        statPath: async () => ({ isFile: () => true }),
      }),
    { message: "Attachment limit reached (1)" },
  );
});

test("Outbound attachment delivery includes reply parameters for uploads", async () => {
  const sentFields: Array<Record<string, string>> = [];
  await sendQueuedTelegramOutboundAttachments(createAttachmentTurn(), {
    sendMultipart: async (_method, fields) => {
      sentFields.push(fields);
    },
    sendTextReply: async () => undefined,
  });
  assert.deepEqual(sentFields, [
    {
      chat_id: "1",
      reply_parameters: JSON.stringify({
        message_id: 2,
        allow_sending_without_reply: true,
      }),
    },
  ]);
});

test("Outbound attachment delivery includes thread target for uploads", async () => {
  const sentFields: Array<Record<string, string>> = [];
  await sendQueuedTelegramOutboundAttachments(
    {
      ...createAttachmentTurn(),
      target: createTelegramThreadTarget(1, 42),
    },
    {
      sendMultipart: async (_method, fields) => {
        sentFields.push(fields);
      },
      sendTextReply: async () => undefined,
    },
  );
  assert.equal(sentFields[0]?.message_thread_id, "42");
});

test("Outbound attachment delivery chooses photo vs document methods from file paths", async () => {
  const sent: Array<string> = [];
  await sendQueuedTelegramOutboundAttachments(
    createAttachmentTurn([
      { path: "/tmp/a.png", fileName: "a.png" },
      { path: "/tmp/b.txt", fileName: "b.txt" },
    ]),
    {
      sendMultipart: async (
        method,
        _fields,
        fileField,
        _filePath,
        fileName,
      ) => {
        sent.push(`${method}:${fileField}:${fileName}`);
      },
      sendTextReply: async () => undefined,
    },
  );
  assert.deepEqual(sent, [
    "sendPhoto:photo:a.png",
    "sendDocument:document:b.txt",
  ]);
});

test("Outbound attachment delivery uses the domain stat fallback for size checks", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-attachment-"));
  const filePath = join(tempDir, "large.txt");
  await writeFile(filePath, "too large", "utf8");
  const replies: string[] = [];
  await sendQueuedTelegramOutboundAttachments(
    createAttachmentTurn([{ path: filePath, fileName: "large.txt" }]),
    {
      sendMultipart: async () => {
        throw new Error("unexpected upload");
      },
      sendTextReply: async (_chatId, _replyToMessageId, text) => {
        replies.push(text);
      },
      maxAttachmentSizeBytes: 4,
    },
  );
  assert.deepEqual(replies, [
    "Failed to send attachment large.txt: Attachment exceeds size limit (9 bytes > 4 bytes)",
  ]);
});

test("Outbound attachment delivery checks attachment sizes before upload", async () => {
  const replies: string[] = [];
  const sent: string[] = [];
  await sendQueuedTelegramOutboundAttachments(createAttachmentTurn(), {
    maxAttachmentSizeBytes: 10,
    statPath: async () => ({ size: 11 }),
    sendMultipart: async () => {
      sent.push("sent");
    },
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      replies.push(text);
      return undefined;
    },
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(replies, [
    "Failed to send attachment a.png: Attachment exceeds size limit (11 bytes > 10 bytes)",
  ]);
});

test("Outbound attachment delivery reports per-file failures via text replies", async () => {
  const replies: Array<{ text: string; target?: unknown }> = [];
  const runtimeEvents: string[] = [];
  const target = createTelegramThreadTarget(1, 42);
  await sendQueuedTelegramOutboundAttachments(
    { ...createAttachmentTurn(), target },
    {
      sendMultipart: async () => {
        throw new Error("upload failed");
      },
      sendTextReply: async (_chatId, _replyToMessageId, text, options) => {
        replies.push({ text, target: options?.target });
        return undefined;
      },
      recordRuntimeEvent: (category, error, details) => {
        const message = error instanceof Error ? error.message : String(error);
        runtimeEvents.push(`${category}:${message}:${details?.fileName}`);
      },
    },
  );
  assert.deepEqual(replies, [
    { text: "Failed to send attachment a.png: upload failed", target },
  ]);
  assert.deepEqual(runtimeEvents, ["attachment:upload failed:a.png"]);
});

test("Outbound attachment sender runtime binds delivery ports", async () => {
  const sent: string[] = [];
  const sendQueuedAttachments = createTelegramQueuedOutboundAttachmentSender({
    sendMultipart: async (method, _fields, fileField, _filePath, fileName) => {
      sent.push(`${method}:${fileField}:${fileName}`);
    },
    sendTextReply: async () => undefined,
    statPath: async () => ({ size: 1 }),
  });
  await sendQueuedAttachments(createAttachmentTurn());
  assert.deepEqual(sent, ["sendPhoto:photo:a.png"]);
});

test("Outbound attachment sender runtime applies the default outbound size limit", async () => {
  const replies: string[] = [];
  const sendQueuedAttachments = createTelegramQueuedOutboundAttachmentSender({
    sendMultipart: async () => {
      throw new Error("unexpected upload");
    },
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      replies.push(text);
    },
    statPath: async () => ({
      size: TELEGRAM_OUTBOUND_ATTACHMENT_DEFAULT_MAX_BYTES + 1,
    }),
  });
  await sendQueuedAttachments(createAttachmentTurn());
  assert.deepEqual(replies, [
    `Failed to send attachment a.png: Attachment exceeds size limit (${TELEGRAM_OUTBOUND_ATTACHMENT_DEFAULT_MAX_BYTES + 1} bytes > ${TELEGRAM_OUTBOUND_ATTACHMENT_DEFAULT_MAX_BYTES} bytes)`,
  ]);
});
