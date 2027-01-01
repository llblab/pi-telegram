/**
 * Telegram queue menu UI helpers
 * Zones: telegram ui, queue controls, menu composition
 * Owns queue-menu rendering, queue item callbacks, and queue-menu runtime adapters while core queue mechanics stay in queue
 */
import { createTelegramMenuDelivery, } from "./menu-model.js";
import * as Queue from "./queue.js";
const QUEUE_ITEM_PROMPT_HTML_LIMIT = 3600;
const QUEUE_ITEM_PROMPT_TRUNCATION_SUFFIX = "\n… [truncated]";
const EMPTY_QUEUE_REFRESH_TITLES = [
    "<b>⌛ Queue is still empty</b>",
    "<b>🫙 Still nothing in queue</b>",
    "<b>🍃 Queue remains empty</b>",
    "<b>🕳 Nothing queued yet</b>",
    "<b>🦗 Queue crickets continue</b>",
    "<b>🌙 Queue is peacefully idle</b>",
    "<b>🧘 Nothing waiting. Very zen</b>",
    "<b>🪐 Queue orbit is clear</b>",
    "<b>🧺 Basket is empty</b>",
    "<b>🔭 No prompts on the horizon</b>",
    "<b>🫧 Queue bubbles: none</b>",
    "<b>🛸 No queued signals detected</b>",
];
function getTelegramQueueItemPromptText(item) {
    if (item.kind !== "prompt")
        return item.statusSummary;
    return (item.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim() || item.statusSummary);
}
function toTelegramQueueMenuItems(items, pendingDispatch = false) {
    const head = items[0];
    return items.map((item, index) => {
        const dispatchProtected = pendingDispatch && (item === head ||
            (head?.kind === "prompt" && head.steerPacketTail?.includes(item) === true));
        const attemptFrozen = item.kind === "prompt" && item.steerAttempted === true && !dispatchProtected;
        const editable = item.kind === "prompt" && item.guestQueryId === undefined && item.guestInlineMessageId === undefined && !dispatchProtected && !attemptFrozen;
        return {
            chatId: item.chatId,
            replyToMessageId: item.replyToMessageId,
            queueOrder: item.queueOrder,
            isGuest: item.kind === "prompt" && item.guestQueryId !== undefined,
            queuePosition: index + 1,
            queueLane: item.queueLane,
            canSelectLane: editable && item.queueLane !== "control",
            canSelectDisposition: editable && (item.queueLane !== "control" || item.sourceMessageIds.includes(item.replyToMessageId)),
            dispatchProtected, attemptFrozen,
            exceedsIdleCapacity: item.kind === "prompt" && item.queueLane === "steer" && !item.steerAttempted &&
                !Queue.isTelegramSteerItemWithinIdleCapacity(item),
            priorityEmoji: item.kind === "prompt" ? item.priorityEmoji : undefined,
            reactionSuppressionEmoji: item.kind === "prompt" ? item.reactionSuppressionEmoji : undefined,
            hasAttachments: item.kind === "prompt" && item.queuedAttachments.length > 0,
            statusSummary: item.statusSummary,
            promptText: getTelegramQueueItemPromptText(item),
        };
    });
}
function formatSkippedTelegramQueuePosition(position) {
    return Array.from(String(position), (char) => `${char}\u0335`).join("");
}
function buildTelegramQueueMenuReplyMarkup(items, emptyRefreshIndex = 0) {
    const backRow = [{ text: "⬆️ Main menu", callback_data: "menu:back" }];
    const nextEmptyRefreshIndex = (emptyRefreshIndex + 1) % EMPTY_QUEUE_REFRESH_TITLES.length;
    const refreshData = items.length === 0
        ? `queue:refresh:${nextEmptyRefreshIndex}`
        : "queue:refresh";
    const refreshRow = [{ text: "🔄 Refresh", callback_data: refreshData }];
    if (items.length === 0)
        return { inline_keyboard: [backRow, refreshRow] };
    const rows = items.map((item) => {
        const badge = getTelegramQueueMenuLaneBadge(item);
        const prefix = item.reactionSuppressionEmoji ? "👎 " :
            badge ? `${badge} ` : item.hasAttachments ? "📎 " : "";
        const position = item.reactionSuppressionEmoji
            ? formatSkippedTelegramQueuePosition(item.queuePosition)
            : String(item.queuePosition);
        const ordinalSeparator = item.reactionSuppressionEmoji ? "\u200A" : "";
        const state = item.attemptFrozen ? " · frozen" : item.dispatchProtected ? " · dispatch protected" :
            item.exceedsIdleCapacity ? " · idle capacity" : "";
        const label = `${position}${ordinalSeparator}. ${prefix}${item.statusSummary}${state}`;
        return [
            {
                text: label,
                callback_data: item.isGuest
                    ? `queue:guest-pick:${item.queueOrder}`
                    : `queue:pick:${item.chatId}:${item.replyToMessageId}`,
            },
        ];
    });
    return { inline_keyboard: [backRow, refreshRow, ...rows] };
}
function findTelegramQueueItem(items, chatId, replyToMessageId) {
    return items.find((item) => {
        return item.chatId === chatId && item.replyToMessageId === replyToMessageId;
    });
}
function escapeTelegramQueueMenuHtmlChar(char) {
    if (char === "&")
        return "&amp;";
    if (char === "<")
        return "&lt;";
    if (char === ">")
        return "&gt;";
    return char;
}
function escapeTelegramQueueMenuHtml(text) {
    return Array.from(text).map(escapeTelegramQueueMenuHtmlChar).join("");
}
function escapeTelegramQueueMenuHtmlPreview(text) {
    const suffix = escapeTelegramQueueMenuHtml(QUEUE_ITEM_PROMPT_TRUNCATION_SUFFIX);
    let escaped = "";
    let truncated = false;
    for (const char of text) {
        const next = escapeTelegramQueueMenuHtmlChar(char);
        if (escaped.length + next.length + suffix.length >
            QUEUE_ITEM_PROMPT_HTML_LIMIT) {
            truncated = true;
            break;
        }
        escaped += next;
    }
    return truncated ? escaped + suffix : escaped;
}
function getTelegramQueueMenuLaneBadge(item) {
    if (item.queueLane === "control")
        return "⚡";
    if (item.queueLane === "steer")
        return "🔥";
    if (item.queueLane !== "priority")
        return "";
    return "👍";
}
function getTelegramQueueMenuItemText(item) {
    const marker = item.reactionSuppressionEmoji ? "👎" : getTelegramQueueMenuLaneBadge(item);
    const badge = marker ? ` ${marker}` : "";
    const position = item.reactionSuppressionEmoji
        ? `<s>${item.queuePosition}</s>.`
        : `<b>${item.queuePosition}.</b>`;
    const heading = `${position}${badge}`;
    const preview = `<pre>${escapeTelegramQueueMenuHtmlPreview(item.promptText)}</pre>`;
    const note = item.attemptFrozen ? "\n<b>⚠️ Attempt frozen.</b>\nSDK/model use is unconfirmed; not editable or automatically retried." :
        item.dispatchProtected ? "\n<b>⏳ Dispatch protected.</b>\nWaiting for agent_start; SDK/model use is unconfirmed." :
            item.exceedsIdleCapacity ? "\n<b>⚠️ Idle Steer capacity exceeded.</b>\nEdit the source or choose Priority/Normal; source groups are never split." :
                item.queueLane === "control" ? "\nControl lane is producer-owned." : "";
    return `${heading}\n${preview}${note}`;
}
function buildTelegramGuestQueueItemSubmenuReplyMarkup(queueOrder) {
    return {
        inline_keyboard: [
            [{ text: "⬆️ Back", callback_data: "queue:list" }],
            [
                {
                    text: "🔴 Skip",
                    callback_data: `queue:guest-skip:${queueOrder}`,
                },
            ],
        ],
    };
}
function buildTelegramQueueItemSubmenuReplyMarkup(item) {
    const rows = [[{ text: "⬆️ Back", callback_data: "queue:list" }]];
    if (item.canSelectLane)
        rows.push([
            { text: item.queueLane === "default" ? "🔵 Normal" : "⚫️ Normal", callback_data: `queue:lane-set:${item.chatId}:${item.replyToMessageId}:normal` },
            { text: item.queueLane === "priority" ? "🟣 Priority" : "⚫️ Priority", callback_data: `queue:lane-set:${item.chatId}:${item.replyToMessageId}:priority` },
            { text: item.queueLane === "steer" ? "🟡 Steer" : "⚫️ Steer", callback_data: `queue:lane-set:${item.chatId}:${item.replyToMessageId}:steer` },
        ]);
    if (item.canSelectDisposition)
        rows.push([
            { text: item.reactionSuppressionEmoji ? "⚫️ Keep" : "🟢 Keep", callback_data: `queue:skip-set:${item.chatId}:${item.replyToMessageId}:keep` },
            { text: item.reactionSuppressionEmoji ? "🔴 Skip" : "⚫️ Skip", callback_data: `queue:skip-set:${item.chatId}:${item.replyToMessageId}:skip` },
        ]);
    return { inline_keyboard: rows };
}
async function handleTelegramQueueMenuCallback(callbackQueryId, data, replyChatId, replyMessageId, ctx, deps) {
    if (!data.startsWith("queue:"))
        return false;
    if (data === "queue:noop") {
        await deps.answerCallbackQuery(callbackQueryId);
        return true;
    }
    if (data === "queue:list") {
        await updateTelegramQueueMenuList(callbackQueryId, replyChatId, replyMessageId, deps);
        return true;
    }
    const refreshMatch = data.match(/^queue:refresh(?::(\d+))?$/);
    if (refreshMatch) {
        await updateTelegramQueueMenuList(callbackQueryId, replyChatId, replyMessageId, deps, undefined, refreshMatch[1] === undefined ? 0 : Number(refreshMatch[1]));
        return true;
    }
    const guestPickMatch = data.match(/^queue:guest-pick:(\d+)$/);
    if (guestPickMatch) {
        const queueOrder = Number(guestPickMatch[1]);
        await showTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps.findGuestItem(queueOrder), deps, { guestOrder: queueOrder });
        return true;
    }
    const guestSkipMatch = data.match(/^queue:guest-skip:(\d+)$/);
    if (guestSkipMatch) {
        const queueOrder = Number(guestSkipMatch[1]);
        const item = deps.findGuestItem(queueOrder);
        if (item?.dispatchProtected || item?.attemptFrozen) {
            await deps.answerCallbackQuery(callbackQueryId, "Queue item is protected");
            return true;
        }
        const skipped = await deps.skipGuest(queueOrder, ctx);
        if (!skipped) {
            await refreshStaleTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps);
            return true;
        }
        await updateTelegramQueueMenuList(callbackQueryId, replyChatId, replyMessageId, deps, "Guest prompt skipped");
        return true;
    }
    const pickMatch = data.match(/^queue:pick:(-?\d+):(\d+)$/);
    if (pickMatch) {
        await showTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps.findItem(Number(pickMatch[1]), Number(pickMatch[2])), deps);
        return true;
    }
    const prioSetMatch = data.match(/^queue:(?:lane-set|prio-set):(-?\d+):(\d+):(steer|priority|normal)$/);
    if (prioSetMatch) {
        await changeTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, Number(prioSetMatch[1]), Number(prioSetMatch[2]), { lane: prioSetMatch[3] === "normal" ? "default" : prioSetMatch[3] }, ctx, deps);
        return true;
    }
    const prioMatch = data.match(/^queue:prio:(-?\d+):(\d+)$/);
    if (prioMatch) {
        await changeTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, Number(prioMatch[1]), Number(prioMatch[2]), "toggle-priority", ctx, deps);
        return true;
    }
    const skipSetMatch = data.match(/^queue:skip-set:(-?\d+):(\d+):(skip|keep)$/);
    if (skipSetMatch) {
        await changeTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, Number(skipSetMatch[1]), Number(skipSetMatch[2]), { skipped: skipSetMatch[3] === "skip" }, ctx, deps);
        return true;
    }
    return false;
}
function getTelegramQueueMenuListText(items, emptyRefreshIndex) {
    if (items.length > 0)
        return "<b>⏳ Queue:</b>";
    if (emptyRefreshIndex === undefined)
        return "<b>⌛ Queue is empty</b>";
    return EMPTY_QUEUE_REFRESH_TITLES[emptyRefreshIndex % EMPTY_QUEUE_REFRESH_TITLES.length];
}
async function updateTelegramQueueMenuList(callbackQueryId, replyChatId, replyMessageId, deps, notice, emptyRefreshIndex) {
    const items = deps.getQueuedItems();
    await deps.updateQueueMessage(replyChatId, replyMessageId, getTelegramQueueMenuListText(items, emptyRefreshIndex), buildTelegramQueueMenuReplyMarkup(items, emptyRefreshIndex));
    await deps.answerCallbackQuery(callbackQueryId, notice);
}
async function refreshStaleTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps) {
    await updateTelegramQueueMenuList(callbackQueryId, replyChatId, replyMessageId, deps, "Item no longer in queue");
}
async function showTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, item, deps, presentation = "silent") {
    if (!item) {
        return refreshStaleTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps);
    }
    await deps.updateQueueMessage(replyChatId, replyMessageId, getTelegramQueueMenuItemText(item), typeof presentation === "object" && !item.dispatchProtected && !item.attemptFrozen
        ? buildTelegramGuestQueueItemSubmenuReplyMarkup(presentation.guestOrder)
        : buildTelegramQueueItemSubmenuReplyMarkup(item));
    if (presentation === "lane") {
        await deps.answerCallbackQuery(callbackQueryId, item.queueLane === "steer" ? "Steer selected" : item.queueLane === "priority" ? "Prioritized" : "Normal priority");
    }
    else {
        await deps.answerCallbackQuery(callbackQueryId);
    }
}
async function changeTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, chatId, msgId, selection, ctx, deps) {
    const item = deps.findItem(chatId, msgId);
    if (!item) {
        return refreshStaleTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps);
    }
    const flags = selection === "toggle-priority"
        ? { lane: item.queueLane === "priority" ? "default" : "priority" }
        : selection;
    if (!deps.setFlags(chatId, msgId, flags)) {
        await deps.answerCallbackQuery(callbackQueryId, "Queue item is protected");
        return;
    }
    deps.updateStatus(ctx);
    await showTelegramQueueMenuItem(callbackQueryId, replyChatId, replyMessageId, deps.findItem(chatId, msgId), deps, flags.lane === undefined ? "silent" : "lane");
}
export function createTelegramQueueMenuRuntime(deps) {
    const editQueueMenuMessage = createQueueMenuEditMessageAdapter(deps.editInteractiveMessage);
    return {
        async openQueueMenu(chatId, _replyToMessageId, ctx, threadId, options) {
            const delivery = createTelegramMenuDelivery({ chatId, threadId }, options, deps);
            const state = await deps.getModelMenuState(chatId, ctx, threadId);
            const items = toTelegramQueueMenuItems(deps.telegramQueueStore.getQueuedItems(), deps.hasPendingDispatch?.());
            const messageId = await delivery.sendInteractiveMessage(chatId, getTelegramQueueMenuListText(items), "html", buildTelegramQueueMenuReplyMarkup(items));
            if (messageId === undefined)
                return;
            state.messageId = messageId;
            state.mode = "queue";
            await delivery.storeModelMenuState(state);
        },
        handleCallbackQuery: createQueueMenuCallbackHandler({
            hasPendingDispatch: deps.hasPendingDispatch,
            telegramQueueStore: deps.telegramQueueStore,
            queueMutationRuntime: deps.queueMutationRuntime,
            editInteractiveMessage: editQueueMenuMessage,
            getStoredModelMenuState: deps.getStoredModelMenuState,
            updateStatusMessage: deps.updateStatusMessage,
            answerCallbackQuery: deps.answerCallbackQuery,
            updateStatus: deps.updateStatus,
            dismissGuestPlaceholder: deps.dismissGuestPlaceholder,
        }),
    };
}
function createQueueMenuCallbackHandler(deps) {
    return async (query, ctx) => {
        const data = query.data;
        const chatId = query.message?.chat?.id;
        const messageId = query.message?.message_id;
        if (!data || typeof chatId !== "number" || typeof messageId !== "number")
            return false;
        if (data === "menu:queue") {
            const state = deps.getStoredModelMenuState(messageId, chatId);
            if (!state) {
                await deps.answerCallbackQuery(query.id, "Interactive message expired");
                return true;
            }
            const menuItems = toTelegramQueueMenuItems(deps.telegramQueueStore.getQueuedItems(), deps.hasPendingDispatch?.());
            await deps.editInteractiveMessage(chatId, messageId, getTelegramQueueMenuListText(menuItems), buildTelegramQueueMenuReplyMarkup(menuItems));
            state.mode = "queue";
            await deps.answerCallbackQuery(query.id);
            return true;
        }
        if (!data.startsWith("queue:"))
            return false;
        const getQueueSnapshot = () => {
            return deps.telegramQueueStore.getQueuedItems();
        };
        const toMenuItems = () => {
            return toTelegramQueueMenuItems(getQueueSnapshot(), deps.hasPendingDispatch?.());
        };
        const findItem = (cId, rId) => {
            return findTelegramQueueItem(toMenuItems(), cId, rId);
        };
        const findGuestItem = (queueOrder) => {
            return toMenuItems().find((item) => {
                return item.isGuest && item.queueOrder === queueOrder;
            });
        };
        const flagDeps = {
            getQueueSnapshot,
            queueMutationRuntime: deps.queueMutationRuntime,
            hasPendingDispatch: deps.hasPendingDispatch,
        };
        return handleTelegramQueueMenuCallback(query.id, data, chatId, messageId, ctx, {
            getQueuedItems: toMenuItems,
            findItem,
            findGuestItem,
            skipGuest: (queueOrder, callbackContext) => {
                return skipQueuedTelegramGuestPrompt(queueOrder, callbackContext, {
                    getQueueSnapshot,
                    queueMutationRuntime: deps.queueMutationRuntime,
                    dismissGuestPlaceholder: deps.dismissGuestPlaceholder,
                });
            },
            setFlags: (cId, rId, flags) => applyQueuedTelegramPromptMenuFlags(cId, rId, ctx, flagDeps, flags),
            updateQueueMessage: deps.editInteractiveMessage,
            answerCallbackQuery: deps.answerCallbackQuery,
            updateStatus: deps.updateStatus,
        });
    };
}
async function skipQueuedTelegramGuestPrompt(queueOrder, ctx, deps) {
    const item = deps.getQueueSnapshot().find((candidate) => {
        return (candidate.kind === "prompt" &&
            candidate.guestQueryId !== undefined &&
            candidate.queueOrder === queueOrder);
    });
    if (!item || !deps.queueMutationRuntime.removeGuestPromptByQueueOrder) {
        return false;
    }
    const removed = deps.queueMutationRuntime.removeGuestPromptByQueueOrder(queueOrder, ctx);
    if (!removed)
        return false;
    if (item.guestInlineMessageId && deps.dismissGuestPlaceholder) {
        await deps.dismissGuestPlaceholder(item.guestInlineMessageId);
    }
    return true;
}
/** Each menu selection changes one dimension through the existing Queue owner. */
function applyQueuedTelegramPromptMenuFlags(chatId, replyToMessageId, ctx, deps, flags) {
    const item = findTelegramQueueItem(deps.getQueueSnapshot(), chatId, replyToMessageId);
    if (!item || item.kind !== "prompt")
        return false;
    const view = findTelegramQueueItem(toTelegramQueueMenuItems(deps.getQueueSnapshot(), deps.hasPendingDispatch?.()), chatId, replyToMessageId);
    if (!view || (flags.lane !== undefined && !view.canSelectLane) || (flags.skipped !== undefined && !view.canSelectDisposition))
        return false;
    const disposition = { kind: "reaction-transition" };
    if (flags.lane !== undefined) {
        disposition.promptLane = flags.lane;
        disposition.priorityEmoji = flags.lane === "steer" ? "🔥" : flags.lane === "priority" ? "👍" : null;
    }
    if (flags.skipped !== undefined)
        disposition.suppressionEmoji = flags.skipped ? "👎" : null;
    return deps.queueMutationRuntime.applyReactionByMessageId(replyToMessageId, disposition, ctx, { chatId }) ||
        ((flags.lane === undefined || flags.lane === item.queueLane) &&
            (flags.skipped === undefined || flags.skipped === (item.reactionSuppressionEmoji !== undefined)));
}
function createQueueMenuEditMessageAdapter(editInteractiveMessage) {
    return (chatId, messageId, text, replyMarkup) => {
        return editInteractiveMessage(chatId, messageId, text, "html", replyMarkup).then(() => {
            return undefined;
        });
    };
}
