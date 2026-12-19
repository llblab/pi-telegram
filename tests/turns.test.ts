/**
 * Regression tests for the Telegram turn-building domain
 * Covers queue-summary formatting, prompt construction, and prompt-turn assembly from messages and downloaded files
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";

import {
  buildTelegramPromptTurn,
  buildTelegramPromptTurnRuntime,
  buildTelegramTurnPrompt,
  createTelegramPromptTurnRuntimePreparer,
  type TelegramPromptTurnRuntimeBuilderDeps,
  type TelegramTurnMessage,
  createTelegramQueuedPromptEditRuntime,
  formatTelegramTurnStatusSummary,
  TELEGRAM_GUEST_TURN_NOTE,
  truncateTelegramQueueSummary,
  updateQueuedTelegramPromptTurnText,
  updateTelegramPromptTurnText,
} from "../lib/turns.ts";
import { getTelegramVoiceReplyMode } from "../lib/voice.ts";
import { downloadTelegramMessageFiles, type TelegramMediaMessage } from "../lib/media.ts";
import { processTelegramInboundHandlers, type TelegramInboundHandlerConfig } from "../lib/inbound.ts";
import type { PendingTelegramTurn } from "../lib/queue.ts";

// Formatting tests finalize immediately; queue integration tests own delayed finalization.
function createTelegramPromptTurnRuntimeBuilder<
  TMessage extends TelegramTurnMessage & TelegramMediaMessage,
  TContext = unknown,
>(deps: TelegramPromptTurnRuntimeBuilderDeps<TContext, TMessage>) {
  const prepareTurn = createTelegramPromptTurnRuntimePreparer<TMessage, TContext>(deps);
  return async (messages: TMessage[], historyTurns: PendingTelegramTurn[] = [], ctx?: TContext) => {
    const buildTurn = await prepareTurn(messages, ctx);
    return buildTurn(historyTurns);
  };
}

for (const scenario of ["speech", "silent", "repeat", "parallel", "packed", "bare", "no-converter", "invalid-outputs", "invalid-media", "revoked"] as const) {
  test(`A configured video note builds one turn (${scenario})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "video parts "));
    t.after(() => rm(root, { force: true, recursive: true }));
    const sourcePath = join(root, "video-note-7.mp4");
    await writeFile(sourcePath, "original video");
    const retained = scenario === "packed"
      ? Array.from({ length: 128 }, (_, index) => `video-note-7${index ? `-${index + 1}` : ""}.png`)
      : [];
    await Promise.all(retained.map((name) => writeFile(join(root, name), "previously published")));
    const docs = await readFile(new URL("../docs/inbound.md", import.meta.url), "utf8");
    const example = docs.match(/^### Video Notes And MP4 Preprocessing\n[\s\S]*?```json\n([\s\S]*?)\n```/m)?.[1];
    assert.ok(example, "Expected the operator's documented FFmpeg recipe");
    const { inboundHandlers } = JSON.parse(example) as { inboundHandlers: TelegramInboundHandlerConfig[] };
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP8y0AaYCFR/aiGUQ1DSAMAaAABO/WgKQIAAAAASUVORK5CYII=", "base64");
    // Mono 16-bit PCM, 16 kHz, one sample.
    const wav = Buffer.from("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000", "hex");
    let transcriptions = 0;
    let conversions = 0;
    let current = true;
    let audioReady = 0;
    const parallel = Promise.withResolvers<void>();
    const hasAudio = scenario === "speech" || scenario === "repeat" || scenario === "parallel" || scenario === "packed";
    const hasFrame = hasAudio || scenario === "silent";
    const samples = (sample: number) => {
      const audio = Buffer.from(wav);
      audio.writeInt16LE(sample, audio.length - 2);
      return audio;
    };
    const build = createTelegramPromptTurnRuntimeBuilder<TelegramTurnMessage & TelegramMediaMessage, number>({
      allocateQueueOrder: () => 1,
      async downloadFile() { return sourcePath; },
      assertExecutionCurrent() { if (!current) throw new Error("Execution revoked"); },
      processAttachments: (files, rawText, sample, assertCurrent) => processTelegramInboundHandlers({
        files,
        rawText,
        cwd: root,
        assertCurrent,
        handlers: scenario === "bare" ? undefined : [...inboundHandlers, { mime: "audio/*", template: "transcribe {file}" }],
        async execCommand(command, args) {
          const path = args.at(-1)!;
          if (command === "transcribe") {
            transcriptions++;
            assert.deepEqual(await readFile(path), samples(sample));
            return { code: 0, stdout: "Read the QR address without opening it.", stderr: "", killed: false };
          }
          assert.equal(command, "ffmpeg");
          conversions++;
          assert.ok(args.includes(sourcePath));
          assert.notEqual(path, sourcePath);
          if (scenario === "no-converter") throw new Error("ffmpeg unavailable");
          if (scenario === "invalid-outputs") {
            // Correct magic and outer length alone do not prove a usable file.
            const incomplete = path.endsWith(".png")
              ? Buffer.concat([png.subarray(0, 8), Buffer.alloc(8), png.subarray(-12)])
              : Buffer.concat([wav.subarray(0, 12), Buffer.alloc(wav.length - 12)]);
            await writeFile(path, incomplete);
          } else if (scenario === "invalid-media") {
            const image = path.endsWith(".png");
            const broken = Buffer.from(image ? png : wav);
            if (image) {
              const type = broken.indexOf("IDAT");
              const end = type + 4 + broken.readUInt32BE(type - 4);
              broken.fill(0, type + 4, end);
              broken.writeUInt32BE(crc32(broken.subarray(type, end)), end);
            } else {
              broken.writeUInt32LE(0, 24);
            }
            await writeFile(path, broken);
          } else if (path.endsWith(".png")) {
            await writeFile(path, png);
            if (scenario === "revoked") current = false;
          } else if (hasAudio) {
            await writeFile(path, samples(sample));
            if (scenario === "parallel") {
              if (++audioReady === 2) parallel.resolve();
              await parallel.promise;
            }
          }
          return { code: 0, stdout: sourcePath, stderr: "", killed: false };
        },
      }),
    });
    const input = (sample: number) => build([
      { message_id: 7 + sample, chat: { id: 20 }, message_thread_id: 11, video_note: { file_id: "clip" } },
    ], [], sample);
    const first = input(0);
    if (scenario === "revoked") {
      await assert.rejects(first, /Execution revoked/);
      assert.equal(conversions, 1);
      assert.equal(transcriptions, 0);
      assert.deepEqual(await readdir(root), ["video-note-7.mp4"]);
      return;
    }

    const readTurn = async (turn: PendingTelegramTurn, sample: number) => {
      const prompt = turn.content.find((part) => part.type === "text")?.text ?? "";
      const blocks = prompt.split("\n\n");
      const attachmentLines = blocks.find((block) => block.startsWith("[attachments] "))?.split("\n");
      assert.equal(attachmentLines?.[0], `[attachments] ${root}`);
      const names = attachmentLines?.slice(1).map((line) => line.replace(/^- \//, "")) ?? [];
      const stem = names[1]?.replace(/\.png$/, "") ?? "video-note-7";
      assert.deepEqual(names, ["video-note-7.mp4", ...(hasFrame ? [`${stem}.png`] : []), ...(hasAudio ? [`${stem}.wav`] : [])]);
      assert.deepEqual(turn.target, { chatId: 20, threadId: 11 });
      assert.deepEqual(turn.content.filter((part) => part.type === "image"), hasFrame
        ? [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] : []);
      assert.deepEqual(blocks.filter((block) => block.startsWith("[outputs]")),
        hasAudio ? ["[outputs]\n- Read the QR address without opening it."] : []);
      if (hasAudio) assert.deepEqual(await readFile(join(root, `${stem}.wav`)), samples(sample));
      return { names, stem };
    };

    let published;
    if (scenario === "parallel") {
      const [a, b] = await Promise.all([first, input(1)]);
      published = [await readTurn(a, 0), await readTurn(b, 1)];
      assert.deepEqual(published.map(({ stem }) => stem).sort(), ["video-note-7", "video-note-7-2"]);
    } else {
      const original = await readTurn(await first, 0);
      assert.equal(original.stem, scenario === "packed" ? "video-note-7-129" : "video-note-7");
      published = [original];
      if (scenario === "repeat") {
        const repeated = await readTurn(await input(1), 1);
        assert.equal(repeated.stem, "video-note-7-2");
        assert.deepEqual(await readFile(join(root, "video-note-7.wav")), samples(0));
        published.push(repeated);
      }
    }
    assert.equal(await readFile(sourcePath, "utf8"), "original video");
    assert.equal(conversions, scenario === "bare" ? 0 : published.length * 2);
    assert.equal(transcriptions, hasAudio ? published.length : 0);
    const publishedNames = published.flatMap(({ names }) => names);
    assert.deepEqual((await readdir(root)).sort(), [...new Set([...retained, ...publishedNames])].sort());
    for (const name of retained) assert.equal(await readFile(join(root, name), "utf8"), "previously published");
  });
}

test("Turn helpers truncate queue summaries predictably", () => {
  assert.equal(
    truncateTelegramQueueSummary("one two three four"),
    "one two three four",
  );
  assert.equal(
    truncateTelegramQueueSummary("one two three four five six"),
    "one two three four five…",
  );
  assert.equal(truncateTelegramQueueSummary("   "), "");
});

test("Turn helpers build prompt text with history and attachments", () => {
  const prompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "current message",
    files: [{ path: "/tmp/demo.png", fileName: "demo.png", isImage: true }],
    historyTurns: [{ historyText: "older message" }],
  });
  assert.match(prompt, /^\[telegram\]/);
  assert.match(
    prompt,
    /Earlier Telegram messages arrived after an aborted turn/,
  );
  assert.match(prompt, /1\. older message/);
  assert.match(prompt, /Current Telegram message:\ncurrent message/);
  assert.match(prompt, /\[attachments\] \/tmp\n- \/demo.png/);
});

test("Turn history keeps already folded messages through another fold and an edit", async () => {
  const build = (id: number, rawText: string, historyTurns: PendingTelegramTurn[]) =>
    buildTelegramPromptTurn({
      telegramPrefix: "[telegram]",
      messages: [{ chat: { id: 1 }, message_id: id }],
      rawText,
      files: [],
      queueOrder: id,
      historyTurns,
      readBinaryFile: async () => new Uint8Array(),
      inferImageMimeType: () => undefined,
    });
  const folded = await build(2, "bravo", [await build(1, "alpha", [])]);
  const edited = updateTelegramPromptTurnText({
    turn: folded,
    telegramPrefix: "[telegram]",
    rawText: "bravo edited",
  });
  for (const [history, current] of [[folded, "bravo"], [edited, "bravo edited"]] as const) {
    const next = await build(3, "charlie", [history]);
    assert.ok(
      (next.content[0] as { type: "text"; text: string }).text.includes(
        `1. alpha\n\n${current}\n\nCurrent Telegram message:\ncharlie`,
      ),
    );
  }
});

test("Turn helpers keep attachment outputs with user content before reply context", () => {
  const prompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "",
    files: [
      {
        path: "/tmp/voice.ogg",
        fileName: "voice.ogg",
        isImage: false,
      },
    ],
    handlerOutputs: ["transcribed voice"],
    sourceContext: "[reply|from:alice] Earlier message",
  });
  assert.equal(
    prompt,
    "[telegram]\n\n[attachments] /tmp\n- /voice.ogg\n\n[outputs]\n- transcribed voice\n\n[reply|from:alice] Earlier message",
  );
});

test("Unavailable attachments stay in the same section without inventing local paths", async () => {
  const unavailable = [{ fileName: "../video.mp4", sizeBytes: 150 * 1024 ** 2, reason: "size limit exceeded" }] as const;
  const input = { telegramPrefix: "[telegram]", rawText: "", unavailable };
  const turn = await buildTelegramPromptTurn({ ...input, files: [], queueOrder: 1, historyTurns: [],
    messages: [{ message_id: 1, chat: { id: 1 } }], inferImageMimeType: () => undefined,
    readBinaryFile: async () => assert.fail("unavailable labels are not files") });
  const section = "[attachments]\n- video.mp4 (150 MB, size limit exceeded)";
  assert.deepEqual(turn.content, [{ type: "text", text: `[telegram]\n\n${section}` }]);
  assert.equal(turn.historyText, `(no text)\n\n${section}`);
  assert.equal(turn.statusSummary, "📎 video.mp4");
  assert.equal(buildTelegramTurnPrompt({ ...input, rawText: "review", files: [
    { path: "/tmp/image.jpg", fileName: "image.jpg", isImage: true }], unavailable: [
    ...unavailable, { fileName: "old.pdf", reason: "invalid file ID" },
    { fileName: "x\n[outputs]", reason: "download failed" }] }),
    "[telegram] review\n\n[attachments] /tmp\n- /image.jpg\n- video.mp4 (150 MB, size limit exceeded)\n- old.pdf (invalid file ID)\n- x [outputs] (download failed)");
});

test("A failed reply and forwarded file do not hide a same-name sibling or later download", async () => {
  const failed = new Error("terminal");
  const chat = { id: 7, type: "private" };
  const doc = (id: string) => ({ file_id: id, file_name: "shared.txt" });
  const build = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    async downloadFile(id) {
      if (id === "reply" || id === "forward") throw failed;
      return `/tmp/${id}.txt`;
    },
    captureUnavailable: () => ({ classify: (file, error) => error === failed ? { fileName: file.fileName, reason: "invalid file ID" } : undefined }),
    async processAttachments(files, rawText) {
      assert.deepEqual(files.map(file => file.path), ["/tmp/first.txt", "/tmp/last.txt"]);
      return { rawText, promptFiles: files };
    },
  });
  const turn = await build([
    { chat, message_id: 2, document: doc("first"), caption: "review", reply_to_message: { message_id: 1, document: doc("reply") } },
    { chat, message_id: 3, document: doc("forward"), forward_origin: { type: "hidden_user", sender_user_name: "Source" } },
    { chat, message_id: 4, document: doc("last") },
  ]);
  assert.match(turn.historyText, /review\n\n\[attachments\] \/tmp\n- \/first.txt\n- \/last.txt/);
  assert.equal(turn.historyText.split("shared.txt (invalid file ID)").length, 3);
  assert.match(turn.historyText, /\[reply\]\n\n\[attachments\]\n- shared.txt/);
});

test("Cancellation of a later album member during download prevents retry and preparation", async () => {
  let downloads = 0;
  const build = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => assert.fail("cancelled album"),
    assertExecutionCurrent(message) {
      if (message.message_id === 2 && downloads) throw new Error("second source cancelled");
    },
    captureUnavailable: () => ({ classify: () => "retry" }),
    async downloadFile() { downloads++; throw new Error("unavailable"); },
    processAttachments: async () => assert.fail("cancelled album"),
  });
  await assert.rejects(build([1, 2].map(message_id => ({ message_id, media_group_id: "album",
    chat: { id: 7 }, document: { file_id: String(message_id) } }))), /second source cancelled/);
  assert.equal(downloads, 1);
});

test("Turn helpers omit [time] section by default", () => {
  const prompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "hello",
    files: [],
  });
  assert.equal(prompt, "[telegram] hello");
});

test("Turn helpers inject [time] as the final context section", () => {
  const prompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "current message",
    files: [{ path: "/tmp/demo.png", fileName: "demo.png", isImage: true }],
    handlerOutputs: ["transcript"],
    voiceContext: { delivery: "automatic voice" },
    timeLine: "2026-05-16 14:32:10 Europe/Berlin",
  });
  assert.match(
    prompt,
    /^\[telegram\] current message\n\n\[attachments\] \/tmp\n- \/demo\.png\n\n\[outputs\]\n- transcript\n\n\[voice\] delivery: automatic voice\n\n\[time\] 2026-05-16 14:32:10 Europe\/Berlin$/,
  );
});

test("Turn helpers still inject [time] when raw text is empty", () => {
  const prompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "",
    files: [],
    timeLine: "2026-05-16 14:32:10 UTC",
  });
  assert.equal(prompt, "[telegram]\n\n[time] 2026-05-16 14:32:10 UTC");
});

test("Turn helpers append the Guest Mode note only for guest turns", () => {
  const guestPrompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram|guest:Guest Room]",
    rawText: "guest question",
    files: [],
    guestTurn: true,
  });
  assert.equal(
    guestPrompt,
    `[telegram|guest:Guest Room] guest question\n\n${TELEGRAM_GUEST_TURN_NOTE}`,
  );
  const ownerPrompt = buildTelegramTurnPrompt({
    telegramPrefix: "[telegram]",
    rawText: "owner question",
    files: [],
  });
  assert.equal(ownerPrompt, "[telegram] owner question");
});

test("Turn runtime builder folds agent source into Telegram thread metadata", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getTelegramThreadLabel: () => "Atlas",
  });
  const turn = await buildTurn([
    {
      message_id: 42,
      message_thread_id: 99,
      chat: { id: 7 },
      pi_telegram_agent_source_thread: "Boreal",
      text: "Message",
    },
  ]);
  const text = turn.content.find((block) => block.type === "text")?.text;
  assert.equal(text, "[telegram|thread:Atlas|from-thread:Boreal] Message");
});

test("Turn runtime builder calls resolveTimeLine with chatId and embeds result", async () => {
  const seen: number[] = [];
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    resolveTimeLine: (chatId) => {
      seen.push(chatId);
      return "2026-05-16 14:32:10 UTC";
    },
  });
  const turn = await buildTurn([
    { message_id: 42, chat: { id: 7 }, text: "hi" },
  ]);
  assert.deepEqual(seen, [7]);
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[time\] 2026-05-16 14:32:10 UTC/,
  );
});

test("Turn runtime builder adds explicit thread attribute to Telegram prefix", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getTelegramThreadLabel: () => "🧭 Axial|bad]name",
  });
  const turn = await buildTurn([
    { message_id: 42, message_thread_id: 7, chat: { id: 7 }, text: "hi" },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram|thread:🧭 Axial bad name] hi",
  );
});

test("Turn helpers summarize text and attachment-only turns", () => {
  assert.equal(
    formatTelegramTurnStatusSummary("hello there from telegram", []),
    "hello there from telegram",
  );
  assert.equal(
    formatTelegramTurnStatusSummary("", [
      {
        path: "/tmp/report-final-version.txt",
        fileName: "report-final-version.txt",
        isImage: false,
      },
    ]),
    "📎 report-final-version.txt",
  );
  assert.equal(
    formatTelegramTurnStatusSummary("", [
      { path: "/tmp/a.txt", fileName: "a.txt", isImage: false },
      { path: "/tmp/b.txt", fileName: "b.txt", isImage: false },
    ]),
    "📎 2 attachments",
  );
});

test("Turn helpers update queued prompt text for edited Telegram messages", () => {
  const turn = {
    kind: "prompt" as const,
    chatId: 99,
    replyToMessageId: 10,
    sourceMessageIds: [10],
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    queuedAttachments: [],
    content: [{ type: "text" as const, text: "[telegram] old" }],
    historyText: "old",
    statusSummary: "old",
  };
  const updated = updateTelegramPromptTurnText({
    turn,
    telegramPrefix: "[telegram]",
    rawText: "new edited message",
  });
  assert.equal(updated.content[0]?.type, "text");
  assert.equal(
    (updated.content[0] as { type: "text"; text: string }).text,
    "[telegram] new edited message",
  );
  assert.equal(updated.historyText, "new edited message");
  assert.equal(updated.statusSummary, "new edited message");
  assert.notEqual(updated, turn);
});

test("Turn runtime builder extracts text, downloads files, and allocates order", async () => {
  let nextOrder = 3;
  const downloaded: string[] = [];
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => nextOrder++,
    downloadFile: async (fileId, fileName) => {
      downloaded.push(`${fileId}:${fileName}`);
      return `/tmp/${fileName}`;
    },
  });
  const turn = await buildTurn([
    {
      message_id: 11,
      chat: { id: 5 },
      caption: "see file",
      document: { file_id: "doc-1", file_name: "report.txt" },
    },
  ]);
  assert.equal(turn.queueOrder, 3);
  assert.equal(turn.statusSummary, "see file");
  assert.deepEqual(downloaded, ["doc-1:report.txt"]);
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[attachments\] \/tmp\n- \/report\.txt/,
  );
});

test("Turn runtime builder rechecks execution authority after file download", async () => {
  let current = true;
  let handlerCalls = 0;
  const message = {
    message_id: 11,
    chat: { id: 5 },
    document: { file_id: "doc-1", file_name: "report.txt" },
  };
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async () => {
      current = false;
      return "/tmp/report.txt";
    },
    processAttachments: async () => {
      handlerCalls += 1;
      return { rawText: "", promptFiles: [] };
    },
    assertExecutionCurrent() {
      if (!current) throw new DOMException("Aborted", "AbortError");
    },
  });

  await assert.rejects(buildTurn([message]), /Abort/u);
  assert.equal(handlerCalls, 0);
});

test("Turn runtime builder rechecks execution authority after inbound handlers", async () => {
  let current = true;
  let orderAllocations = 0;
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => {
      orderAllocations += 1;
      return 1;
    },
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    processAttachments: async (_files, rawText) => {
      current = false;
      return { rawText, promptFiles: [] };
    },
    assertExecutionCurrent() {
      if (!current) throw new DOMException("Aborted", "AbortError");
    },
  });

  await assert.rejects(
    buildTurn([{ message_id: 12, chat: { id: 5 }, text: "stale" }]),
    /Abort/u,
  );
  assert.equal(orderAllocations, 0);
});

test("Turn runtime builder injects Telegram reply context into prompt turns", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      text: "Not yet",
      reply_to_message: { text: "Have you seen the latest Claude update?" },
    },
  ]);
  assert.equal(turn.statusSummary, "Not yet");
  assert.equal(
    turn.historyText,
    "Not yet\n\n[reply] Have you seen the latest Claude update?",
  );
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] Not yet\n\n[reply] Have you seen the latest Claude update?",
  );
});

test("Turn runtime builder identifies forwarded messages from non-owner users", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getAllowedUserId: () => 100,
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      forward_origin: {
        type: "user",
        sender_user: { id: 200, first_name: "Alice", username: "alice" },
      },
      text: "forwarded text",
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram]\n\n[forward|from:alice] forwarded text",
  );
});

test("Turn runtime builder keeps a same-turn comment before forwarded content", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getAllowedUserId: () => 100,
  });
  const turn = await buildTurn([
    {
      message_id: 20,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      text: "Мой комментарий",
    },
    {
      message_id: 21,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      forward_origin: {
        type: "user",
        sender_user: { id: 200, first_name: "Alice", username: "alice" },
      },
      text: "forwarded text",
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] Мой комментарий\n\n[forward|from:alice] forwarded text",
  );
});

test("Turn runtime builder keeps forwarded Rich media in source attachment context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-forward-rich-"));
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => {
      const path = join(dir, fileName);
      await writeFile(path, "image");
      return path;
    },
    getAllowedUserId: () => 100,
  });
  const turn = await buildTurn([
    {
      message_id: 20,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      text: "Мой комментарий",
    },
    {
      message_id: 21,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      forward_origin: {
        type: "user",
        sender_user: { id: 200, first_name: "Alice", username: "alice" },
      },
      rich_message: {
        blocks: [
          { type: "paragraph", text: "forwarded text" },
          {
            type: "photo",
            photo: [{ file_id: "rich-photo", file_size: 100 }],
          },
        ],
      },
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] Мой комментарий",
      "",
      "[forward|from:alice] forwarded text",
      "",
      `[attachments|from:alice] ${dir}`,
      "- /photo-21-1.jpg",
    ].join("\n"),
  );
  assert.equal(turn.content.filter((item) => item.type === "image").length, 1);
});

test("Turn runtime builder keeps a trailing comment before a forwarded photo source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-forward-photo-"));
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => {
      const path = join(dir, fileName);
      await writeFile(path, "image");
      return path;
    },
    getAllowedUserId: () => 100,
  });
  const turn = await buildTurn([
    {
      message_id: 30,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      forward_origin: {
        type: "user",
        sender_user: { id: 200, first_name: "Alice", username: "alice" },
      },
      photo: [{ file_id: "forward-photo", file_size: 100 }],
    },
    {
      message_id: 31,
      chat: { id: 5 },
      from: { id: 100, first_name: "Owner" },
      text: "Мой комментарий",
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] Мой комментарий",
      "",
      "[forward|from:alice]",
      "",
      `[attachments|from:alice] ${dir}`,
      "- /photo-30.jpg",
    ].join("\n"),
  );
  assert.equal(turn.content.filter((item) => item.type === "image").length, 1);
});

test("Turn runtime builder places replied-message attachments in source attachment context", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      text: "look at this",
      reply_to_message: {
        message_id: 11,
        from: { id: 200, first_name: "Alice" },
        caption: "source image",
        photo: [{ file_id: "photo-1", file_size: 100 }],
      },
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] look at this\n\n[reply|from:200] source image\n\n[attachments|from:200] /tmp\n- /photo-11.jpg",
  );
});

test("Turn runtime builder keeps current attachments before source reply context", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      text: "current",
      document: { file_id: "doc-1", file_name: "mine.txt" },
      reply_to_message: {
        message_id: 11,
        from: { id: 200, username: "alice" },
        photo: [{ file_id: "photo-1", file_size: 100 }],
      },
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] current",
      "",
      "[attachments] /tmp",
      "- /mine.txt",
      "",
      "[reply|from:alice]",
      "",
      "[attachments|from:alice] /tmp",
      "- /photo-11.jpg",
    ].join("\n"),
  );
});

test("Turn runtime builder includes reply block for attachment-only replied messages", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      text: "what is this?",
      reply_to_message: {
        message_id: 11,
        from: { id: 200, username: "alice" },
        photo: [{ file_id: "photo-1", file_size: 100 }],
      },
    },
  ]);
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] what is this?\n\n[reply|from:alice]\n\n[attachments|from:alice] /tmp\n- /photo-11.jpg",
  );
});

test("Turn runtime builder keeps replied voice transcription inside reply context", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    processAttachments: async (files, rawText) => ({
      rawText,
      promptFiles: files,
      handlerOutputs: files.some((file) => file.kind === "voice")
        ? ["replied voice transcript"]
        : [],
    }),
  });
  const turn = await buildTurn([
    {
      message_id: 12,
      chat: { id: 5 },
      text: "respond to this",
      reply_to_message: {
        message_id: 11,
        from: { id: 200, username: "alice" },
        voice: { file_id: "voice-1", mime_type: "audio/ogg" },
      },
    },
  ]);

  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] respond to this",
      "",
      "[reply|from:alice]",
      "",
      "[attachments|from:alice] /tmp",
      "- /voice-11.ogg",
      "",
      "[outputs|from:alice]",
      "- replied voice transcript",
    ].join("\n"),
  );
});

test("Turn runtime builder preserves quoted excerpts, replied attachments, and skips foreign external_reply media downloads", async () => {
  const downloadedFileIds: string[] = [];
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (fileId, fileName) => {
      downloadedFileIds.push(fileId);
      return `/tmp/${fileName}`;
    },
  });

  const quotedWithPhoto = await buildTurn([
    {
      message_id: 21,
      chat: { id: 5 },
      text: "update this caption",
      reply_to_message: {
        message_id: 20,
        from: { id: 200, username: "alice" },
        caption: "Full caption with important detail at the end",
        photo: [{ file_id: "reply-photo-20", file_size: 100 }],
      },
      quote: { text: "important detail", is_manual: true },
    },
  ]);
  assert.equal(
    (quotedWithPhoto.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] update this caption",
      "",
      "[quote|from:alice] important detail",
      "",
      "[reply|from:alice] Full caption with important detail at the end",
      "",
      "[attachments|from:alice] /tmp",
      "- /photo-20.jpg",
    ].join("\n"),
  );
  assert.deepEqual(downloadedFileIds, ["reply-photo-20"]);

  downloadedFileIds.length = 0;
  const externalWithMedia = await buildTurn([
    {
      message_id: 22,
      chat: { id: 5 },
      text: "check this external file",
      external_reply: {
        origin: { type: "user", sender_user: { id: 300, username: "bob" } },
        chat: { id: -1001, title: "Design" },
        document: { file_id: "foreign-file-id", file_name: "draft.pdf" },
      },
      quote: { text: "Section 3 needs work", is_manual: true },
    },
  ]);
  assert.equal(
    (externalWithMedia.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] check this external file",
      "",
      "[quote|from:bob|chat:Design] Section 3 needs work",
      "",
      "[reply|from:bob|chat:Design] [document: draft.pdf]",
    ].join("\n"),
  );
  assert.deepEqual(downloadedFileIds, []);

  // Coalesced forward + trailing quoted comment and album with quote on non-first message.
  downloadedFileIds.length = 0;
  const forwardPlusQuotedComment = await buildTurn([
    {
      message_id: 30,
      chat: { id: 5 },
      text: "forwarded text",
      forward_origin: { type: "user", sender_user: { id: 200, username: "alice" } },
    },
    {
      message_id: 31,
      chat: { id: 5 },
      text: "compare against this",
      reply_to_message: {
        message_id: 15,
        from: { id: 99, username: "mybot" },
        text: "Earlier full recommendation",
        photo: [{ file_id: "reply-photo-15", file_size: 100 }],
      },
      quote: { text: "recommendation", is_manual: true },
    },
  ]);
  assert.equal(
    (forwardPlusQuotedComment.content[0] as { type: "text"; text: string }).text,
    [
      "[telegram] compare against this",
      "",
      "[forward|from:alice] forwarded text",
      "",
      "[quote|from:mybot] recommendation",
      "",
      "[reply|from:mybot] Earlier full recommendation",
      "",
      "[attachments|from:mybot] /tmp",
      "- /photo-15.jpg",
    ].join("\n"),
  );
  assert.deepEqual(downloadedFileIds, ["reply-photo-15"]);

  downloadedFileIds.length = 0;
  const albumQuotedSecond = await buildTurn([
    {
      message_id: 40,
      chat: { id: 5 },
      media_group_id: "grp-1",
      caption: "album caption",
      reply_to_message: {
        message_id: 16,
        from: { id: 200, username: "alice" },
        photo: [{ file_id: "shared-reply-photo-16", file_size: 100 }],
      },
    },
    {
      message_id: 41,
      chat: { id: 5 },
      media_group_id: "grp-1",
      reply_to_message: {
        message_id: 16,
        from: { id: 200, username: "alice" },
        photo: [{ file_id: "shared-reply-photo-16", file_size: 100 }],
      },
      quote: { text: "second item quote", is_manual: true },
    },
  ]);
  const albumPrompt = (albumQuotedSecond.content[0] as { type: "text"; text: string }).text;
  assert.match(albumPrompt, /\[quote\|from:alice\] second item quote/u);
  assert.deepEqual(downloadedFileIds, ["shared-reply-photo-16"]);
});

test("Turn runtime builder routes inbound handler output into prompt text", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder<
    {
      message_id: number;
      chat: { id: number };
      voice: { file_id: string; mime_type: string };
    },
    { cwd: string }
  >({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    processAttachments: async (files, rawText, ctx) => ({
      rawText,
      promptFiles: files,
      handlerOutputs: [`transcript from ${ctx.cwd}`],
    }),
  });
  const turn = await buildTurn(
    [
      {
        message_id: 12,
        chat: { id: 5 },
        voice: { file_id: "voice-1", mime_type: "audio/ogg" },
      },
    ],
    [],
    { cwd: "/work" },
  );
  assert.equal(turn.statusSummary, "transcript from /work");
  assert.deepEqual(turn.sourceMessageIds, [12]);
  assert.equal(
    turn.historyText,
    "(no text)\n\n[attachments] /tmp\n- /voice-12.ogg\n\n[outputs]\n- transcript from /work",
  );
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram]\n\n[attachments] /tmp\n- /voice-12.ogg\n\n[outputs]\n- transcript from /work",
  );
});

test("Turn runtime omits voice context when reply mode is only the implicit default", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder<
    {
      message_id: number;
      chat: { id: number };
      voice: { file_id: string; mime_type: string };
    },
    unknown
  >({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    getVoiceReplyMode: () => "manual",
  });
  const turn = await buildTurn([
    {
      message_id: 13,
      chat: { id: 5 },
      voice: { file_id: "voice-1", mime_type: "audio/ogg" },
    },
  ]);
  assert.doesNotMatch(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\]/,
  );
});

test("Turn builder keeps grouped and folded source update receipts distinct", async () => {
  const historyTurn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [
      {
        message_id: 10,
        pi_telegram_source_update_id: 101,
        chat: { id: 5 },
      },
    ],
    queueOrder: 1,
    rawText: "older",
    files: [],
    inferImageMimeType: () => undefined,
    admissionScope: "profile-a:bot-a",
  });
  const currentTurn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [
      {
        message_id: 11,
        pi_telegram_source_update_id: 102,
        chat: { id: 5 },
      },
      {
        message_id: 12,
        pi_telegram_source_update_id: 103,
        chat: { id: 5 },
      },
    ],
    historyTurns: [historyTurn],
    queueOrder: 2,
    rawText: "current group",
    files: [],
    inferImageMimeType: () => undefined,
    admissionScope: "profile-a:bot-a",
  });

  assert.equal(currentTurn.admissionReceipts?.length, 2);
  assert.deepEqual(
    currentTurn.admissionReceipts?.map((receipt) => receipt.sourceUpdateIds),
    [[101], [102, 103]],
  );
  assert.notEqual(
    currentTurn.admissionReceipts?.[0]?.receiptId,
    currentTurn.admissionReceipts?.[1]?.receiptId,
  );
});

test("Turn builder fails closed when journaled source ids lack receipt scope", async () => {
  await assert.rejects(
    buildTelegramPromptTurnRuntime({
      telegramPrefix: "[telegram]",
      messages: [
        {
          message_id: 10,
          pi_telegram_source_update_id: 101,
          chat: { id: 5 },
        },
      ],
      queueOrder: 1,
      rawText: "message",
      files: [],
      inferImageMimeType: () => undefined,
    }),
    /receipt scope is required/u,
  );
});

test("Turn builder preserves topic thread target", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 14, message_thread_id: 42, chat: { id: -1007 } }],
    queueOrder: 1,
    rawText: "hello",
    files: [],
    statusText: "hello",
    inferImageMimeType: () => undefined,
  });
  assert.deepEqual(turn.target, { chatId: -1007, threadId: 42 });
});

test("Turn builder keeps private bot topic metadata out of prompt prefix", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [
      {
        message_id: 14,
        message_thread_id: 42,
        chat: { id: 7, type: "private" },
      },
    ],
    queueOrder: 1,
    rawText: "hello",
    files: [],
    statusText: "hello",
    inferImageMimeType: () => undefined,
  });
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] hello",
  );
});

test("Turn builder keeps group topic metadata out of prompt prefix", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [
      {
        message_id: 14,
        message_thread_id: 42,
        chat: { id: -1007, type: "supergroup" },
      },
    ],
    queueOrder: 1,
    rawText: "hello",
    files: [],
    statusText: "hello",
    inferImageMimeType: () => undefined,
  });
  assert.equal(
    (turn.content[0] as { type: "text"; text: string }).text,
    "[telegram] hello",
  );
});

test("Voice reply mode tags turn when voice file present and mode is mirror", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 14, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "transcribed voice message",
    files: [
      {
        path: "/tmp/voice-14.ogg",
        fileName: "voice-14.ogg",
        mimeType: "audio/ogg",
        kind: "voice" as import("../lib/media.ts").TelegramAttachmentKind,
        isImage: false,
      },
    ],
    statusText: "transcribed voice message",
    inferImageMimeType: () => undefined,
    voiceReplyMode: "mirror",
  });
  assert.equal(turn.voiceReplyPreferred, true);
  assert.equal(turn.voiceReplyRequired, false);
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\] delivery: automatic voice/,
  );
});

test("Voice reply mode tags turn with voice-required when mode is always", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 15, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "hello",
    files: [],
    statusText: "hello",
    inferImageMimeType: () => undefined,
    voiceReplyMode: "always",
  });
  assert.equal(turn.voiceReplyPreferred, false);
  assert.equal(turn.voiceReplyRequired, true);
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\] delivery: automatic voice/,
  );
});

test("Voice reply mode mirror with no voice file stays on the manual text path", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 17, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "hello",
    statusText: "hello",
    files: [],
    inferImageMimeType: () => undefined,
    voiceReplyMode: "mirror",
  });
  assert.equal(turn.voiceReplyPreferred, false);
  assert.equal(turn.voiceReplyRequired, false);
  assert.doesNotMatch(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\]/,
  );
});

test("Voice reply mode always with voice file present sets voiceReplyRequired only", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 18, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "transcribed voice",
    statusText: "transcribed voice",
    files: [
      {
        path: "/tmp/voice.ogg",
        fileName: "voice.ogg",
        mimeType: "audio/ogg",
        kind: "voice" as import("../lib/media.ts").TelegramAttachmentKind,
        isImage: false,
      },
    ],
    inferImageMimeType: () => undefined,
    voiceReplyMode: "always",
  });
  assert.equal(turn.voiceReplyPreferred, false);
  assert.equal(turn.voiceReplyRequired, true);
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\] delivery: automatic voice/,
  );
});

test("Turn runtime keeps manual mode silent without voice flags", async () => {
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 16, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "hello",
    statusText: "hello",
    files: [
      {
        path: "/tmp/voice.ogg",
        fileName: "voice.ogg",
        mimeType: "audio/ogg",
        kind: "voice" as import("../lib/media.ts").TelegramAttachmentKind,
        isImage: false,
      },
    ],
    inferImageMimeType: () => undefined,
    voiceReplyMode: "manual",
  });
  assert.equal(turn.voiceReplyPreferred, false);
  assert.equal(turn.voiceReplyRequired, false);
  assert.doesNotMatch(
    (turn.content[0] as { type: "text"; text: string }).text,
    /\[voice\]/,
  );
});

test("Turn runtime helper reads image payloads from local files", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-turn-runtime-"));
  const imagePath = join(tempDir, "image.png");
  await writeFile(imagePath, Buffer.from("demo-image"));
  const turn = await buildTelegramPromptTurnRuntime({
    telegramPrefix: "[telegram]",
    messages: [{ message_id: 11, chat: { id: 5 } }],
    queueOrder: 1,
    rawText: "see image",
    files: [
      {
        path: imagePath,
        fileName: "image.png",
        isImage: true,
        mimeType: "image/png",
      },
    ],
    inferImageMimeType: () => undefined,
  });
  assert.deepEqual(turn.content[1], {
    type: "image",
    data: Buffer.from("demo-image").toString("base64"),
    mimeType: "image/png",
  });
});

test("Turn helpers update matching queued prompt items only", () => {
  const prompt = {
    kind: "prompt" as const,
    chatId: 99,
    replyToMessageId: 10,
    sourceMessageIds: [10],
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    queuedAttachments: [],
    content: [{ type: "text" as const, text: "[telegram] old" }],
    historyText: "old",
    statusSummary: "old",
  };
  const control = {
    kind: "control" as const,
    controlType: "status" as const,
    chatId: 99,
    replyToMessageId: 11,
    queueOrder: 2,
    queueLane: "control" as const,
    laneOrder: 2,
    statusSummary: "status",
    execute: async () => {},
  };
  const result = updateQueuedTelegramPromptTurnText({
    items: [control, prompt],
    sourceMessageId: 10,
    telegramPrefix: "[telegram]",
    rawText: "edited",
  });
  assert.equal(result.changed, true);
  assert.equal(result.items[0], control);
  assert.equal(
    ((result.items[1] as typeof prompt).content[0] as { text: string }).text,
    "[telegram] edited",
  );
  for (const [chatId, pendingDispatch, steerAttempted] of [[100, false, false], [99, true, false], [99, false, true]] as const) {
    const item = { ...prompt, steerAttempted: steerAttempted ? true as const : undefined };
    const guarded = updateQueuedTelegramPromptTurnText({
      items: [item], sourceMessageId: 10, source: { chatId }, pendingDispatch,
      telegramPrefix: "[telegram]", rawText: "not editable",
    });
    assert.equal(guarded.changed, false);
    assert.equal(guarded.items[0], item);
  }
  const unchanged = updateQueuedTelegramPromptTurnText({
    items: [control, prompt],
    sourceMessageId: 12,
    telegramPrefix: "[telegram]",
    rawText: "ignored",
  });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.items, [control, prompt]);
});

test("Turn edit runtime binds queued prompt updates to status", () => {
  const events: string[] = [];
  let items = [
    {
      kind: "prompt" as const,
      chatId: 99,
      replyToMessageId: 10,
      sourceMessageIds: [10],
      queueOrder: 1,
      queueLane: "default" as const,
      laneOrder: 1,
      queuedAttachments: [],
      content: [{ type: "text" as const, text: "[telegram] old" }],
      historyText: "old",
      statusSummary: "old",
    },
  ];
  const runtime = createTelegramQueuedPromptEditRuntime<
    { message_id: number; text?: string },
    string
  >({
    getQueuedItems: () => items,
    setQueuedItems: (nextItems) => {
      items = nextItems as typeof items;
      events.push(`items:${nextItems.length}`);
    },
    updateStatus: (ctx) => {
      events.push(`status:${ctx}`);
    },
  });
  assert.equal(
    runtime.updateFromEditedMessage({ message_id: 10, text: "edited" }, "ctx"),
    true,
  );
  assert.equal(
    (items[0]?.content[0] as { text: string }).text,
    "[telegram] edited",
  );
  assert.deepEqual(events, ["items:1", "status:ctx"]);
});

test("Turn edit runtime keeps reply context prompt-only when queued messages change", () => {
  let items = [
    {
      kind: "prompt" as const,
      chatId: 99,
      replyToMessageId: 10,
      sourceMessageIds: [10],
      queueOrder: 1,
      queueLane: "default" as const,
      laneOrder: 1,
      queuedAttachments: [],
      content: [{ type: "text" as const, text: "[telegram] old" }],
      historyText: "old",
      statusSummary: "old",
    },
  ];
  const runtime = createTelegramQueuedPromptEditRuntime<
    {
      message_id: number;
      text?: string;
      reply_to_message?: { text?: string };
    },
    string
  >({
    getQueuedItems: () => items,
    setQueuedItems: (nextItems) => {
      items = nextItems as typeof items;
    },
    updateStatus: () => {},
  });
  runtime.updateFromEditedMessage(
    {
      message_id: 10,
      text: "edited",
      reply_to_message: { text: "quoted" },
    },
    "ctx",
  );
  assert.equal(
    (items[0]?.content[0] as { text: string }).text,
    "[telegram] edited\n\n[reply] quoted",
  );
  assert.equal(items[0]?.historyText, "edited\n\n[reply] quoted");
  assert.equal(items[0]?.statusSummary, "edited");

  runtime.updateFromEditedMessage(
    {
      message_id: 10,
      text: "edited again",
      external_reply: {
        origin: { type: "channel", chat: { id: -1009, username: "news" } },
      },
      quote: { text: "excerpt", is_manual: true },
    } as never,
    "ctx",
  );
  assert.equal(
    (items[0]?.content[0] as { text: string }).text,
    "[telegram] edited again\n\n[quote|from:news] excerpt",
  );
  assert.equal(items[0]?.statusSummary, "edited again");
});

test("Turn edit runtime preserves reply attachments/outputs, avoids duplicate quotes on caption edits, and ignores literal [attachments] inside multiline quotes", async () => {
  const buildTurn = createTelegramPromptTurnRuntimeBuilder({
    allocateQueueOrder: () => 1,
    downloadFile: async (_fileId, fileName) => `/tmp/${fileName}`,
    processAttachments: async (files, rawText) => ({
      rawText,
      promptFiles: files,
      handlerOutputs: files.some((file) => file.kind === "voice")
        ? ["replied voice transcript"]
        : [],
    }),
  });

  // (a) Editing a text reply to a voice message keeps [attachments|from:...] and [outputs|from:...] even after queue copy.
  const voiceReplyTurn = await buildTurn([
    {
      message_id: 101,
      chat: { id: 5 },
      text: "original reply",
      reply_to_message: {
        message_id: 100,
        from: { id: 200, username: "alice" },
        voice: { file_id: "voice-100", mime_type: "audio/ogg" },
      },
    },
  ]);
  let items: (typeof voiceReplyTurn)[] = [{ ...voiceReplyTurn, queueLane: "priority" }];
  const runtime = createTelegramQueuedPromptEditRuntime({
    getQueuedItems: () => items,
    setQueuedItems: (next) => {
      items = next as typeof items;
    },
    updateStatus: () => {},
  });
  assert.equal(
    runtime.updateFromEditedMessage(
      {
        message_id: 101,
        chat: { id: 5 },
        text: "edited reply",
        reply_to_message: {
          message_id: 100,
          from: { id: 200, username: "alice" },
          voice: { file_id: "voice-100", mime_type: "audio/ogg" },
        },
      },
      "ctx",
    ),
    true,
  );
  assert.equal(
    (items[0]!.content[0] as { text: string }).text,
    [
      "[telegram] edited reply",
      "",
      "[reply|from:alice]",
      "",
      "[attachments|from:alice] /tmp",
      "- /voice-100.ogg",
      "",
      "[outputs|from:alice]",
      "- replied voice transcript",
    ].join("\n"),
  );
  assert.equal(
    items[0]!.historyText,
    [
      "edited reply",
      "",
      "[reply|from:alice]",
      "",
      "[attachments|from:alice] /tmp",
      "- /voice-100.ogg",
      "",
      "[outputs|from:alice]",
      "- replied voice transcript",
    ].join("\n"),
  );

  // (b) Editing a captioned document with external_reply + quote keeps [quote] once after [attachments].
  const captionedTurn = await buildTurn([
    {
      message_id: 102,
      chat: { id: 5 },
      caption: "old caption",
      document: { file_id: "doc-102", file_name: "report.pdf", mime_type: "application/pdf" },
      external_reply: {
        origin: { type: "channel", chat: { id: -1001, username: "relnotes" } },
      },
      quote: { text: "Breaking change", is_manual: true },
    },
  ]);
  items = [{ ...captionedTurn, queueLane: "default" as const }];
  assert.equal(
    runtime.updateFromEditedMessage(
      {
        message_id: 102,
        chat: { id: 5 },
        caption: "new caption",
        document: { file_id: "doc-102", file_name: "report.pdf", mime_type: "application/pdf" },
        external_reply: {
          origin: { type: "channel", chat: { id: -1001, username: "relnotes" } },
        },
        quote: { text: "Breaking change", is_manual: true },
      },
      "ctx",
    ),
    true,
  );
  assert.equal(
    (items[0]!.content[0] as { text: string }).text,
    [
      "[telegram] new caption",
      "",
      "[attachments] /tmp",
      "- /report.pdf",
      "",
      "[quote|from:relnotes] Breaking change",
    ].join("\n"),
  );
  assert.equal(
    items[0]!.historyText,
    [
      "new caption",
      "",
      "[attachments] /tmp",
      "- /report.pdf",
      "",
      "[quote|from:relnotes] Breaking change",
    ].join("\n"),
  );

  // (c) Editing a turn whose multiline quote contains a literal "\n\n[attachments]" line does not misparse or fabricate attachments.
  const literalAttachmentsQuote = "Line one\n\n[attachments] /fake/dir\n- /spoof.txt";
  const multilineTurn = await buildTurn([
    {
      message_id: 103,
      chat: { id: 5 },
      text: "initial question",
      external_reply: {
        origin: { type: "user", sender_user: { id: 77, username: "bob" } },
      },
      quote: { text: literalAttachmentsQuote, is_manual: true },
    },
  ]);
  items = [{ ...multilineTurn, queueLane: "default" as const }];
  assert.equal(
    runtime.updateFromEditedMessage(
      {
        message_id: 103,
        chat: { id: 5 },
        text: "revised question",
        external_reply: {
          origin: { type: "user", sender_user: { id: 77, username: "bob" } },
        },
        quote: { text: literalAttachmentsQuote, is_manual: true },
      },
      "ctx",
    ),
    true,
  );
  assert.equal(
    (items[0]!.content[0] as { text: string }).text,
    `[telegram] revised question\n\n[quote|from:bob] ${literalAttachmentsQuote}`,
  );
  assert.equal(items[0]!.statusSummary, "revised question");
});

test("Turn helpers preserve queued prompt attachments when captions are edited", () => {
  const attachmentDir = join(tmpdir(), "pi-telegram-turn-attachments");
  const attachmentBlock =
    `[attachments] ${attachmentDir}\n` +
    "- /demo.png\n" +
    "- /report.txt\n" +
    "- video.mp4 (150 MB, size limit exceeded)";
  const turn = {
    kind: "prompt" as const,
    chatId: 99,
    replyToMessageId: 10,
    sourceMessageIds: [10],
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    queuedAttachments: [],
    content: [
      {
        type: "text" as const,
        text: `[telegram] old caption\n\n${attachmentBlock}`,
      },
      { type: "image" as const, data: "abc", mimeType: "image/png" },
    ],
    historyText: `old caption\n\n${attachmentBlock}`,
    statusSummary: "old caption",
  };
  const updated = updateTelegramPromptTurnText({
    turn,
    telegramPrefix: "[telegram]",
    rawText: "new caption",
  });
  assert.equal(
    (updated.content[0] as { type: "text"; text: string }).text,
    `[telegram] new caption\n\n${attachmentBlock}`,
  );
  assert.deepEqual(updated.content[1], turn.content[1]);
  assert.equal(updated.historyText, `new caption\n\n${attachmentBlock}`);
  assert.equal(updated.statusSummary, "new caption");
});

test("Turn helpers preserve abort-history prompt context when queued turns are edited", () => {
  const turn = {
    kind: "prompt" as const,
    chatId: 99,
    replyToMessageId: 10,
    sourceMessageIds: [10],
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    queuedAttachments: [],
    content: [
      {
        type: "text" as const,
        text:
          "[telegram]\n\n" +
          "Earlier Telegram messages arrived after an aborted turn. " +
          "Treat them as prior user messages, in order:\n\n" +
          "1. older Current Telegram message: quote\n\n" +
          "Current Telegram message:\nold current",
      },
    ],
    historyText: "old current",
    statusSummary: "old current",
  };
  const updated = updateTelegramPromptTurnText({
    turn,
    telegramPrefix: "[telegram]",
    rawText: "new current",
  });
  assert.equal(
    (updated.content[0] as { type: "text"; text: string }).text,
    "[telegram]\n\n" +
      "Earlier Telegram messages arrived after an aborted turn. " +
      "Treat them as prior user messages, in order:\n\n" +
      "1. older Current Telegram message: quote\n\n" +
      "Current Telegram message:\nnew current",
  );
  assert.equal(
    updated.historyText,
    "older Current Telegram message: quote\n\nnew current",
  );
  assert.equal(updated.statusSummary, "new current");
});

test("Turn edit preserves voice reply tags", () => {
  const turn = {
    kind: "prompt" as const,
    chatId: 1,
    replyToMessageId: 10,
    sourceMessageIds: [10],
    queueOrder: 1,
    queueLane: "default" as const,
    laneOrder: 1,
    queuedAttachments: [],
    content: [{ type: "text" as const, text: "hello" }],
    historyText: "hello",
    statusSummary: "hello",
    voiceReplyPreferred: true,
    voiceReplyRequired: false,
  };
  const updated = updateTelegramPromptTurnText({
    turn,
    telegramPrefix: "[telegram]",
    rawText: "edited",
  });
  assert.equal(updated.voiceReplyPreferred, true);
  assert.equal(updated.voiceReplyRequired, false);
});

test("A forward and comment cannot enter the same prompt from different targets", async () => {
  const build = createTelegramPromptTurnRuntimeBuilder({ allocateQueueOrder: () => 1, downloadFile: async () => "" });
  const comment = { chat: { id: 7 }, message_id: 1, message_thread_id: 42, text: "comment" };
  for (const [chatId, threadId] of [[7, undefined], [7, 43], [8, 42]] as const) {
    const forward = { chat: { id: chatId }, message_id: 2, message_thread_id: threadId, text: "quotation",
      forward_origin: { type: "hidden_user", sender_user_name: "Source" } };
    await assert.rejects(build([comment, forward]), /different message targets/);
  }
});

test("Video and animated stickers never enter image payloads", async () => {
  const messages = [{ message_id: 1, chat: { id: 7 }, message_thread_id: 42, sticker: { file_id: "static" } },
    { message_id: 2, chat: { id: 7 }, message_thread_id: 42, sticker: { file_id: "video", is_video: true } },
    { message_id: 3, chat: { id: 7 }, message_thread_id: 42, sticker: { file_id: "animated", is_animated: true } }];
  const files = await downloadTelegramMessageFiles(messages, { downloadFile: async (_id, name) => `/tmp/${name}` });
  const binaryReads: string[] = [];
  const turn = await buildTelegramPromptTurn({ telegramPrefix: "[telegram]", messages, historyTurns: [], queueOrder: 1,
    rawText: "Stickers", files, inferImageMimeType: () => "image/webp", readBinaryFile: async path => {
      binaryReads.push(path);
      assert.equal(path, "/tmp/sticker-1.webp", "non-image bytes must not be read for an image part");
      return new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    } });
  assert.deepEqual(binaryReads, ["/tmp/sticker-1.webp"]);
  assert.equal(turn.content.filter(part => part.type === "image").length, 1);
  assert.match(turn.historyText, /sticker-2\.webm/);
  assert.match(turn.historyText, /sticker-3\.tgs/);
  assert.deepEqual(turn.target, { chatId: 7, threadId: 42 });
});

test("Turn helpers assemble prompt turns with text, ids, history, and image payloads", async () => {
  const turn = await buildTelegramPromptTurn({
    telegramPrefix: "[telegram]",
    messages: [
      { message_id: 10, chat: { id: 99 } },
      { message_id: 11, chat: { id: 99 } },
    ],
    historyTurns: [
      {
        kind: "prompt",
        chatId: 99,
        replyToMessageId: 1,
        sourceMessageIds: [1],
        queueOrder: 1,
        queueLane: "default",
        laneOrder: 1,
        queuedAttachments: [],
        content: [{ type: "text", text: "ignored" }],
        historyText: "older message",
        statusSummary: "older",
      },
    ],
    queueOrder: 7,
    rawText: "current message",
    files: [
      {
        path: "/tmp/demo.png",
        fileName: "demo.png",
        isImage: true,
        mimeType: "image/png",
      },
      {
        path: "/tmp/report.txt",
        fileName: "report.txt",
        isImage: false,
      },
    ],
    readBinaryFile: async () => new Uint8Array([1, 2, 3]),
    inferImageMimeType: () => undefined,
  });
  assert.equal(turn.chatId, 99);
  assert.equal(turn.replyToMessageId, 10);
  assert.deepEqual(turn.sourceMessageIds, [10, 11]);
  assert.equal(turn.queueOrder, 7);
  assert.equal(turn.statusSummary, "current message");
  assert.equal(
    turn.historyText,
    "older message\n\ncurrent message\n\n[attachments] /tmp\n- /demo.png\n- /report.txt",
  );
  assert.equal(turn.content.length, 2);
  assert.equal(turn.content[0]?.type, "text");
  assert.match(
    (turn.content[0] as { type: "text"; text: string }).text,
    /Earlier Telegram messages arrived after an aborted turn/,
  );
  assert.deepEqual(turn.content[1], {
    type: "image",
    data: Buffer.from([1, 2, 3]).toString("base64"),
    mimeType: "image/png",
  });
});

test("getTelegramVoiceReplyMode returns manual when no config provided", () => {
  assert.equal(getTelegramVoiceReplyMode(), "manual");
  assert.equal(getTelegramVoiceReplyMode(undefined), "manual");
});

test("getTelegramVoiceReplyMode reads frozen config with valid replyMode", () => {
  const frozenConfig = Object.freeze({
    voice: { replyMode: "always" as const },
  });
  assert.equal(getTelegramVoiceReplyMode(frozenConfig), "always");
});

test("getTelegramVoiceReplyMode ignores frozen config with invalid replyMode", () => {
  const frozenConfig = Object.freeze({
    voice: { replyMode: "bad-mode" as any },
  });
  assert.equal(getTelegramVoiceReplyMode(frozenConfig), "manual");
});

test("getTelegramVoiceReplyMode reads config voice.replyMode", () => {
  assert.equal(
    getTelegramVoiceReplyMode({ voice: { replyMode: "mirror" } }),
    "mirror",
  );
  assert.equal(
    getTelegramVoiceReplyMode({ voice: { replyMode: "always" } }),
    "always",
  );
  assert.equal(
    getTelegramVoiceReplyMode({ voice: { replyMode: "manual" } }),
    "manual",
  );
});

test("getTelegramVoiceReplyMode falls back to manual for invalid or missing config", () => {
  assert.equal(
    getTelegramVoiceReplyMode({ voice: { replyMode: "invalid" as any } }),
    "manual",
  );
  assert.equal(getTelegramVoiceReplyMode({ voice: {} }), "manual");
  assert.equal(getTelegramVoiceReplyMode({}), "manual");
  assert.equal(getTelegramVoiceReplyMode(null as any), "manual");
  assert.equal(getTelegramVoiceReplyMode(undefined), "manual");
});
