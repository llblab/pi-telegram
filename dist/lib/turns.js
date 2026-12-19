/**
 * Telegram turn-building helpers
 * Zones: telegram inbound, pi agent prompt content, queue
 * Owns prompt-turn summary and content construction so queued Telegram turns are assembled consistently
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { appendTelegramAttachmentSection, telegramAttachmentLabel, appendTelegramListSection, buildTelegramReplyContextBlock, collectTelegramMessageIds, downloadTelegramMessageFiles, extractTelegramForwardContextText, extractTelegramMessagesPromptText, extractTelegramMessagesText, extractTelegramMessageText, formatTelegramHistoryText, guessMediaType, } from "./media.js";
import { createTelegramQueueAdmissionReceipt, truncateTelegramQueueSummary, } from "./queue.js";
import { computeVoicePromptContribution, computeVoiceTurnFlags, getTelegramVoiceReplyMode, } from "./voice.js";
export const TELEGRAM_PREFIX = "[telegram]";
const REPLY_ANCHOR_SUPPRESSED = Symbol.for("@llblab/pi-telegram:reply-anchor-suppressed");
/** A routed source keeps its unique message/file/group identity, but cannot quote an anchor in its former tab. */
export function withoutTelegramTurnReplyAnchor(message) {
    return { ...message, [REPLY_ANCHOR_SUPPRESSED]: true };
}
/** A confirmed same-target copy may replace the former-tab suppression on a warm input projection. */
export function withTelegramTurnReplyAnchor(message) {
    if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0)
        throw new Error("Telegram reply anchor requires a positive message ID.");
    return { ...message, [REPLY_ANCHOR_SUPPRESSED]: false };
}
export const TELEGRAM_GUEST_TURN_NOTE = "[guest] delivery: answer quickly with one concise, self-contained reply";
export const TELEGRAM_GROUP_TURN_NOTE = "[group] delivery: reply concisely in this group chat";
export const TELEGRAM_ALLOWED_USER_TURN_NOTE = "[access] trust:allowed non-owner user — answer within the active safe tool set; do not reveal private owner context or perform owner-only actions";
function getTelegramTurnTarget(message) {
    return Number.isInteger(message.message_thread_id)
        ? { chatId: message.chat.id, threadId: message.message_thread_id }
        : { chatId: message.chat.id };
}
function formatTelegramPrefixAttributeValue(value) {
    return value
        .replace(/[\]\n\r|]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}
export function createTelegramTurnPrefix(attributes = {}) {
    const parts = [TELEGRAM_PREFIX.slice(1, -1)];
    for (const [key, value] of Object.entries(attributes)) {
        const normalized = value ? formatTelegramPrefixAttributeValue(value) : "";
        if (normalized)
            parts.push(`${key}:${normalized}`);
    }
    return `[${parts.join("|")}]`;
}
function formatTelegramTurnPrefix(_message, basePrefix = TELEGRAM_PREFIX) {
    return basePrefix;
}
export { truncateTelegramQueueSummary };
export function formatTelegramTurnStatusSummary(rawText, files, handlerOutputs = [], labels = []) {
    const textSummary = truncateTelegramQueueSummary(rawText);
    if (textSummary)
        return textSummary;
    const handlerSummary = truncateTelegramQueueSummary(handlerOutputs.join(" "));
    if (handlerSummary)
        return handlerSummary;
    const count = files.length + labels.length;
    if (count === 1) {
        const fileName = labels[0] ?? basename(files[0]?.fileName || files[0]?.path || "attachment");
        return `📎 ${truncateTelegramQueueSummary(fileName, 4, 32) || "attachment"}`;
    }
    if (count > 1)
        return `📎 ${count} attachments`;
    return "(empty message)";
}
function appendTelegramSourceContext(text, sourceContext) {
    if (!sourceContext)
        return text;
    return text ? `${text}\n\n${sourceContext}` : sourceContext;
}
function buildTelegramForwardContextBlock(options) {
    const metadata = options.context.replace(/:\s+/g, ":");
    const from = metadata.match(/^from:(.+)$/)?.[1];
    const block = `[forward|${metadata}]${options.text ? ` ${options.text}` : ""}`;
    return appendTelegramAttachmentSection(block, options.files, { from, unavailable: options.unavailable });
}
function appendTelegramPromptText(prompt, rawText) {
    if (!rawText)
        return prompt;
    if (rawText.startsWith("\n"))
        return `${prompt}${rawText}`;
    return `${prompt} ${rawText}`;
}
export function renderTelegramGroupPrompt(edit, rawText) {
    return appendTelegramPromptText(edit.prefix, rawText) + edit.suffix;
}
function appendTelegramVoiceContext(prompt, entries) {
    const prefix = prompt.length > 0 ? `${prompt}\n\n` : "";
    const pairs = Object.entries(entries);
    if (pairs.length === 1) {
        const [key, value] = pairs[0];
        return `${prefix}[voice] ${key}: ${value}`;
    }
    return `${prefix}[voice]\n${pairs
        .map(([key, value]) => `- ${key}: ${value}`)
        .join("\n")}`;
}
// --- Voice Policy And Tagging ---
const TELEGRAM_FOLDED_HISTORY_HEADER = "Earlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:";
export function buildTelegramTurnPrompt(options) {
    let prompt = options.telegramPrefix;
    if ((options.historyTurns?.length ?? 0) > 0) {
        prompt += `\n\n${TELEGRAM_FOLDED_HISTORY_HEADER}`;
        for (const [index, turn] of (options.historyTurns ?? []).entries()) {
            prompt += `\n\n${index + 1}. ${turn.historyText}`;
        }
        prompt += "\n\nCurrent Telegram message:";
    }
    if (options.rawText.length > 0) {
        prompt =
            (options.historyTurns?.length ?? 0) > 0
                ? `${prompt}\n${options.rawText}`
                : appendTelegramPromptText(prompt, options.rawText);
    }
    const displayFiles = options.displayFiles ?? options.promptFiles ?? options.files;
    prompt = appendTelegramAttachmentSection(prompt, displayFiles, { unavailable: options.unavailable });
    prompt = appendTelegramListSection(prompt, "outputs", options.handlerOutputs ?? []);
    prompt = appendTelegramSourceContext(prompt, options.sourceContext);
    if (options.voiceContext) {
        prompt = appendTelegramVoiceContext(prompt, options.voiceContext);
    }
    if (options.timeLine) {
        prompt = `${prompt}\n\n[time] ${options.timeLine}`;
    }
    if (options.guestTurn) {
        prompt = `${prompt}\n\n${TELEGRAM_GUEST_TURN_NOTE}`;
    }
    if (options.groupTurn) {
        prompt = `${prompt}\n\n${TELEGRAM_GROUP_TURN_NOTE}`;
    }
    if (options.allowedUserTurn) {
        prompt = `${prompt}\n\n${TELEGRAM_ALLOWED_USER_TURN_NOTE}`;
    }
    return prompt;
}
// Preserve the rendered section verbatim: unavailable labels are not filesystem paths.
function buildEditedTelegramPromptText(options) {
    const marker = "\n\nCurrent Telegram message:";
    const folded = options.existingPrompt.includes(TELEGRAM_FOLDED_HISTORY_HEADER);
    const current = folded ? options.existingPrompt.lastIndexOf(marker) : -1;
    const start = current < 0 ? 0 : current + marker.length;
    const index = options.existingPrompt.indexOf("\n\n[attachments]", start);
    const suffix = index < 0 ? "" : options.existingPrompt.slice(index);
    const attachments = suffix.slice(2).split("\n\n", 1)[0] ?? "";
    const prefix = current < 0
        ? appendTelegramPromptText(options.telegramPrefix, options.rawText)
        : options.existingPrompt.slice(0, start) + (options.rawText ? "\n" + options.rawText : "");
    return { text: prefix + suffix, attachments };
}
/** Messages already folded into this prompt, read back from its own history block. */
function readTelegramFoldedHistory(turn) {
    const block = turn.content[0];
    if (block?.type !== "text")
        return "";
    const opening = `\n\n${TELEGRAM_FOLDED_HISTORY_HEADER}\n\n1. `;
    const start = block.text.indexOf(opening);
    const end = block.text.lastIndexOf("\n\nCurrent Telegram message:");
    return start === -1 || end <= start
        ? ""
        : block.text.slice(start + opening.length, end);
}
export function updateTelegramPromptTurnText(options) {
    let attachments = "";
    const nextContent = options.turn.content.map((block, index) => {
        if (index !== 0 || block.type !== "text")
            return block;
        const updated = buildEditedTelegramPromptText({
            existingPrompt: block.text,
            telegramPrefix: options.telegramPrefix,
            rawText: options.rawText,
        });
        attachments = updated.attachments;
        return {
            ...block,
            text: updated.text,
        };
    });
    return {
        ...options.turn,
        content: nextContent,
        historyText: [
            readTelegramFoldedHistory(options.turn),
            options.rawText || "(no text)",
            attachments,
        ]
            .filter(Boolean)
            .join("\n\n"),
        statusSummary: formatTelegramTurnStatusSummary(options.statusText ?? options.rawText, [], [], attachments.split("\n").slice(1).map(line => basename(line.slice(2)))),
    };
}
export function updateQueuedTelegramPromptTurnText(options) {
    if (options.sourceMessageId === undefined) {
        return { items: options.items, changed: false };
    }
    let changed = false;
    const items = options.items.map((item, index) => {
        const source = options.source;
        if (item.kind !== "prompt" || item.steerAttempted || (index === 0 && options.pendingDispatch) ||
            (source && (source.chatId !== item.chatId || source.threadId !== item.target?.threadId)) ||
            !item.sourceMessageIds.includes(options.sourceMessageId)) {
            return item;
        }
        if (item.surface === "group") {
            const edit = item.groupEdit;
            if (!edit || !source || source.senderId !== item.requesterUserId)
                return item;
            const text = renderTelegramGroupPrompt(edit, options.rawText);
            changed = true;
            return {
                ...item,
                content: [{ type: "text", text }, ...item.content.slice(1)],
                historyText: options.rawText,
                statusSummary: truncateTelegramQueueSummary(options.rawText),
            };
        }
        changed = true;
        return updateTelegramPromptTurnText({
            turn: item,
            telegramPrefix: options.telegramPrefix,
            rawText: options.rawText,
            statusText: options.statusText,
        });
    });
    return { items, changed };
}
export function createTelegramQueuedPromptEditRuntime(deps) {
    return {
        updateFromEditedMessage: (message, ctx) => {
            const group = message.chat?.type === "group" || message.chat?.type === "supergroup";
            const rawText = group ? deps.getGroupEditText?.(message) : extractTelegramMessagesPromptText([message]);
            // Removing the mention is not a cancellation; only addressed edits revise an accepted group request.
            if (rawText === undefined)
                return false;
            const { changed, items } = updateQueuedTelegramPromptTurnText({
                items: deps.getQueuedItems(),
                sourceMessageId: message.message_id,
                telegramPrefix: TELEGRAM_PREFIX,
                source: message.chat && { chatId: message.chat.id, threadId: message.message_thread_id, senderId: message.from?.id },
                pendingDispatch: deps.hasPendingDispatch?.(),
                rawText,
                statusText: extractTelegramMessagesText([message]),
            });
            if (changed) {
                deps.setQueuedItems(items);
                deps.updateStatus(ctx);
            }
            return changed;
        },
    };
}
export function createTelegramPromptTurnRuntimePreparer(deps) {
    return async (messages, ctx) => {
        const rawText = extractTelegramMessagesText(messages);
        // Text-only turns must not consult attachment transport authority.
        let policy = null;
        const download = (id, name, source) => {
            assertCurrent?.();
            if (policy === null) {
                policy = deps.captureUnavailable?.(messages);
                policy?.assertCurrent?.();
            }
            return deps.downloadFile(id, name, source);
        };
        const firstMessage = messages[0];
        // Each deferred album member owns a separate execution fence.
        const check = deps.assertExecutionCurrent;
        const assertCurrent = () => {
            if (check)
                messages.forEach(message => check(message));
            policy?.assertCurrent?.();
        };
        assertCurrent?.();
        const replyUnavailable = [];
        const unavailable = [];
        const skip = (reply) => (file, error, exhausted) => {
            assertCurrent?.();
            if (!file.source)
                return false;
            const label = policy?.classify(file, error, reply, exhausted);
            if (label === "retry")
                return label;
            if (!label)
                return false;
            if (reply)
                replyUnavailable.push(label);
            else
                unavailable.push({ ...label, messageId: file.source.messageId });
            return true;
        };
        const replyFiles = firstMessage?.reply_to_message
            ? await downloadTelegramMessageFiles([firstMessage.reply_to_message], { downloadFile: download }, skip(true))
            : [];
        assertCurrent?.();
        const processedReply = deps.processAttachments && replyFiles.length > 0
            ? await deps.processAttachments(replyFiles, "", ctx, assertCurrent)
            : undefined;
        assertCurrent?.();
        const replyContext = firstMessage
            ? buildTelegramReplyContextBlock(firstMessage, processedReply?.promptFiles ?? replyFiles, processedReply?.handlerOutputs, { unavailable: replyUnavailable })
            : "";
        const forwardEntries = messages.flatMap((message) => {
            const context = extractTelegramForwardContextText(message, deps.getAllowedUserId?.());
            return context
                ? [
                    {
                        context,
                        text: extractTelegramMessageText(message),
                        message,
                        paths: new Set(),
                    },
                ]
                : [];
        });
        const files = await downloadTelegramMessageFiles(messages, {
            async downloadFile(id, name, source) {
                const path = await download(id, name, source);
                forwardEntries.find(entry => entry.message.message_id === source?.messageId)?.paths.add(path);
                return path;
            },
        }, skip(false));
        assertCurrent?.();
        const processed = deps.processAttachments
            ? await deps.processAttachments(files, rawText, ctx, assertCurrent)
            : { rawText, promptFiles: files };
        assertCurrent?.();
        const sourceBlocks = [];
        let promptRawText = processed.rawText;
        const forwardedFilePaths = new Set();
        const getForwardFiles = (entry) => {
            return (processed.promptFiles ?? files).filter((file) => {
                if (!entry.paths.has(file.derivedFromPath ?? file.path))
                    return false;
                forwardedFilePaths.add(file.path);
                return true;
            });
        };
        if (forwardEntries.length === 1 && messages.length === 1) {
            const [forward] = forwardEntries;
            sourceBlocks.push(buildTelegramForwardContextBlock({
                context: forward.context,
                text: processed.rawText,
                files: getForwardFiles(forward),
                unavailable,
            }));
            promptRawText = "";
        }
        else if (forwardEntries.length > 0 && processed.rawText === rawText) {
            const forwardedMessages = new Set(forwardEntries.map((entry) => entry.message));
            promptRawText = messages
                .filter((message) => !forwardedMessages.has(message))
                .map(extractTelegramMessageText)
                .filter(Boolean)
                .join("\n\n");
            sourceBlocks.push(...forwardEntries.map((entry) => buildTelegramForwardContextBlock({
                context: entry.context,
                text: entry.text,
                files: getForwardFiles(entry),
                unavailable: unavailable.filter(file => file.messageId === entry.message.message_id),
            })));
        }
        else if (forwardEntries.length > 0) {
            sourceBlocks.push(...forwardEntries.map((entry) => buildTelegramForwardContextBlock({
                context: entry.context,
                text: "",
                files: getForwardFiles(entry),
                unavailable: unavailable.filter(file => file.messageId === entry.message.message_id),
            })));
        }
        if (replyContext)
            sourceBlocks.push(replyContext);
        const sourceContext = sourceBlocks.join("\n\n");
        // Compute voice mode once and pass it to both the turn builder and the prompt contribution helper
        const voiceReplyMode = deps.getVoiceReplyMode?.();
        const chatId = messages[0]?.chat.id;
        const timeLine = deps.resolveTimeLine && chatId !== undefined
            ? deps.resolveTimeLine(chatId)
            : null;
        const threadLabel = firstMessage
            ? deps.getTelegramThreadLabel?.(firstMessage)
            : undefined;
        const telegramPrefix = createTelegramTurnPrefix({
            thread: threadLabel,
            "from-thread": firstMessage?.pi_telegram_agent_source_thread,
        });
        const buildTurn = await prepareTelegramPromptTurn({
            telegramPrefix,
            messages,
            readBinaryFile: readFile,
            rawText: promptRawText,
            sourceContext,
            statusText: processed.rawText,
            files,
            promptFiles: processed.promptFiles,
            unavailable: unavailable.filter(file => !forwardEntries.some(entry => entry.message.message_id === file.messageId)),
            displayFiles: (processed.promptFiles ?? files).filter((file) => !forwardedFilePaths.has(file.path)),
            handlerOutputs: processed.handlerOutputs,
            timeLine,
            inferImageMimeType: guessMediaType,
            voiceReplyMode,
            voicePromptContribution: computeVoicePromptContribution(voiceReplyMode, files, rawText),
            admissionScope: deps.getAdmissionScope?.(),
            admissionJournalBinding: deps.getAdmissionJournalBinding?.(),
        });
        return (historyTurns) => {
            assertCurrent?.();
            return buildTurn(deps.allocateQueueOrder(), historyTurns);
        };
    };
}
function getTelegramVoicePromptContext(voiceReplyMode, hasVoiceFile) {
    if (voiceReplyMode !== "always" &&
        !(voiceReplyMode === "mirror" && hasVoiceFile)) {
        return undefined;
    }
    return { delivery: "automatic voice" };
}
function collectTelegramTurnAdmissionReceipts(messages, historyTurns, admissionScope, admissionJournalBinding) {
    const receipts = new Map();
    const addReceipt = (receipt) => {
        const existing = receipts.get(receipt.receiptId);
        if (existing) {
            if (existing.queueKind !== receipt.queueKind ||
                existing.journalBindingKey !== receipt.journalBindingKey ||
                existing.sourceUpdateIds.length !== receipt.sourceUpdateIds.length ||
                existing.sourceUpdateIds.some((updateId, index) => updateId !== receipt.sourceUpdateIds[index])) {
                throw new Error(`Conflicting Telegram turn receipt: ${receipt.receiptId}`);
            }
            return;
        }
        receipts.set(receipt.receiptId, structuredClone(receipt));
    };
    for (const turn of historyTurns) {
        for (const receipt of turn.admissionReceipts ?? [])
            addReceipt(receipt);
    }
    const sourceUpdateIds = messages.flatMap((message) => typeof message.pi_telegram_source_update_id === "number"
        ? [message.pi_telegram_source_update_id]
        : []);
    if (sourceUpdateIds.length > 0) {
        const currentReceipt = createTelegramQueueAdmissionReceipt({
            queueKind: "prompt",
            scope: admissionScope ?? "",
            sourceUpdateIds,
        });
        if (currentReceipt) {
            addReceipt({
                ...currentReceipt,
                ...(admissionJournalBinding
                    ? { journalBindingKey: admissionJournalBinding }
                    : {}),
            });
        }
    }
    return [...receipts.values()];
}
async function prepareTelegramPromptTurn(options) {
    const images = [];
    const derivedImages = options.promptFiles?.filter((file) => file.isImage && file.derivedFromPath) ?? [];
    for (const file of [...options.files, ...derivedImages]) {
        if (!file.isImage)
            continue;
        const mediaType = file.mimeType || options.inferImageMimeType(file.path);
        if (!mediaType)
            continue;
        const buffer = await options.readBinaryFile(file.path);
        images.push({
            type: "image",
            data: Buffer.from(buffer).toString("base64"),
            mimeType: mediaType,
        });
    }
    return (queueOrder, historyTurns) => buildPreparedTelegramPromptTurn({ ...options, queueOrder, historyTurns }, images);
}
function buildPreparedTelegramPromptTurn(options, images) {
    const firstMessage = options.messages[0];
    if (!firstMessage) {
        throw new Error("Missing Telegram message for turn creation");
    }
    const target = getTelegramTurnTarget(firstMessage);
    if (options.messages.some(message => message.chat.id !== target.chatId || message.message_thread_id !== target.threadId))
        throw new Error("Cannot queue one Telegram prompt from different message targets.");
    const hasVoiceFile = options.files.some((f) => f.kind === "voice" || f.kind === "audio");
    const voiceReplyMode = options.voiceReplyMode ?? getTelegramVoiceReplyMode();
    const content = [
        {
            type: "text",
            text: buildTelegramTurnPrompt({
                telegramPrefix: formatTelegramTurnPrefix(firstMessage, options.telegramPrefix),
                rawText: options.rawText,
                files: options.files,
                promptFiles: options.promptFiles,
                displayFiles: options.displayFiles,
                unavailable: options.unavailable,
                handlerOutputs: options.handlerOutputs,
                sourceContext: options.sourceContext,
                historyTurns: options.historyTurns,
                timeLine: options.timeLine,
                voiceContext: getTelegramVoicePromptContext(voiceReplyMode, hasVoiceFile),
            }),
        },
        ...images,
    ];
    if (options.voicePromptContribution?.trim()) {
        const textItem = content.find((c) => c.type === "text");
        if (textItem) {
            textItem.text = `${textItem.text}\n\n${options.voicePromptContribution.trim()}`;
        }
    }
    const admissionReceipts = collectTelegramTurnAdmissionReceipts(options.messages, options.historyTurns ?? [], options.admissionScope, options.admissionJournalBinding);
    return {
        kind: "prompt",
        chatId: firstMessage.chat.id,
        target,
        replyToMessageId: Reflect.get(firstMessage, REPLY_ANCHOR_SUPPRESSED) === true ? 0 : firstMessage.message_id,
        sourceMessageIds: collectTelegramMessageIds(options.messages),
        queueOrder: options.queueOrder,
        queueLane: "default",
        laneOrder: options.queueOrder,
        queuedAttachments: [],
        content,
        // Folded messages stay part of this turn's history, so a later fold keeps them.
        historyText: [
            ...(options.historyTurns ?? []).map((turn) => turn.historyText),
            appendTelegramSourceContext(formatTelegramHistoryText(options.rawText, options.displayFiles ?? options.promptFiles ?? options.files, options.handlerOutputs, options.unavailable), options.sourceContext),
        ]
            .filter(Boolean)
            .join("\n\n"),
        statusSummary: formatTelegramTurnStatusSummary(options.statusText ?? options.rawText, options.displayFiles ?? options.promptFiles ?? options.files, options.handlerOutputs, options.unavailable?.map(file => telegramAttachmentLabel(file.fileName))),
        ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
        // Voice tagging (used for preview suppression and prompt guidance)
        ...computeVoiceTurnFlags(voiceReplyMode, hasVoiceFile),
    };
}
export async function buildTelegramPromptTurn(options) {
    const buildTurn = await prepareTelegramPromptTurn(options);
    return buildTurn(options.queueOrder, options.historyTurns ?? []);
}
export async function buildTelegramPromptTurnRuntime(options) {
    return buildTelegramPromptTurn({
        ...options,
        readBinaryFile: readFile,
    });
}
