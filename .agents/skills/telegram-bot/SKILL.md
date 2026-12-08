---
name: telegram-bot
description: Local Telegram Bot API lookup for bot settings, transport, updates, private Threads, Rich and Ephemeral Messages, HTML widgets, Communities, media, callbacks, and method compatibility.
metadata:
  version: 1.3.0
---

# Telegram Bot API Reference Skill

Use this skill when implementation or review depends on Telegram Bot API update shapes, method parameters, response objects, and documented capability limits.

The local reference is [`api.md`](./api.md), a Markdown mirror of the official [Bot API reference](https://core.telegram.org/bots/api) through Bot API 10.5. The official [changelog](https://core.telegram.org/bots/api-changelog) also includes releases no longer shown in the reference's recent changes. Preserve the mirror's upstream order and technical content. Never load the full file into context; combine the line, symbol, anchor, and task indexes below.

## Lookup Protocol

1. Start with the narrowest task or line band. Search for the exact method, object, or error under `api.md` and read only its relevant table and notes.
2. Verify both sides when needed: the incoming `Update` or callback shape, then the outgoing method, parameters, and result. A type's existence does not make the feature available in every chat or client.
3. Cite the exact anchor or symbol used. Treat documented restrictions and unverified client behavior separately.
4. Check the newest matching changelog entry before applying prior knowledge. An older introduction describes what was added then, not necessarily what is still required today.
5. Keep detailed API tables in the mirror rather than copying them into product documentation.

For exact section starts, search `rg -n '^#### (Message|CallbackQuery|setMySettings)$' .agents/skills/telegram-bot/api.md`, substituting the names needed. For fields, search the unescaped symbol and its Markdown form (e.g. `rg -nF -e 'message_thread_id' -e 'message\_thread\_id' .agents/skills/telegram-bot/api.md`). For an at-a-glance range, `L436-L564` means read from line 436 with a limit of 129.

## Reading By Line Range

| Range | Reference region |
| --- | --- |
| `L1-L152` | Recent changes: Bot API 10.5, 10.4, 10.3, and 10.2 |
| `L154-L309` | Authorization, requests, local server limits, `Update`, polling, and webhooks |
| `L311-L434` | `BotFullInfo`, `User`, `Chat`, and `ChatFullInfo` |
| `L436-L679` | `Message`, replies, quotes, and `EphemeralMessageParameters` |
| `L846-L882` | `VideoNote`, adjacent media types, and `Widget` |
| `L1198-L1463` | Subscription, generation-stop, Community/Thread-related service objects, and `WriteAccessAllowed` |
| `L1558-L1571` | `PaidMessagesWaived` and `TonWalletTransfer` |
| `L1694-L1886` | File metadata, keyboards, disabled buttons, and callbacks |
| `L1888-L1963` | Widget query variants, wallet card payloads, and shared widget queries |
| `L1982-L2043` | Communities and chat administrator rights |
| `L2264-L2389` | `AreaPosition`, TON wallet/NFT objects, and chat share themes |
| `L2522-L2557` | Message reactions and `ForumTopic` |
| `L3074-L3309` | Business objects, `SentGuestMessage`, `InputMedia*`, and `InputFile` |
| `L3479-L4286` | `getMe`, ordinary send methods, widget sends, drafts, typing, and reaction writes |
| `L4288-L4752` | File downloads, moderation, chat management, themes, and forum methods |
| `L4754-L4857` | Callback, widget, and guest answers, bot metadata, and `setMySettings` |
| `L4859-L5331` | Command/name/profile management, verification, gifts, and prepared inline messages |
| `L5333-L5603` | Message/widget/ephemeral editing and message/reaction deletion |
| `L5605-L5826` | Stickers |
| `L5828-L6256` | Rich formatting, limits, media, send, and draft methods |
| `L6258-L7151` | Rich Text, Rich Blocks, and input unions |
| `L7153-L7730` | Inline mode, `InputMessageContent`, and inline widget payloads |
| `L7732-L8122` | Payments and Telegram Stars |
| `L8124-L8298` | Telegram Passport |
| `L8300-L8383` | Games |

## Freshness-First Index

| Release | Where | Follow the changed symbols |
| --- | --- | --- |
| 10.5 | `L1-L20` | `setMySettings`, `BotFullInfo` from `getMe`, `callback_query_mode`, `has_topic_sidebar`, `WriteAccessAllowed.inviter`, `blocks` in expandable Rich quotations |
| 10.4 | `L22-L76` | HTML widgets and their query/update routes; callback-only ephemeral replies; Rich quotes; TON wallet cards, chat share themes, `AreaPosition`, gift/verification methods, private topic links, and paid-message waiver |
| 10.3 | `L78-L113` | Rich buttons/documents/expandable quotes, consolidated ephemeral parameters, disabled and forced reply controls, generation-stop updates, and Community joins |
| 10.2 | `L115-L152` | Outgoing Rich media, initial Ephemeral Messages/Communities, subscriptions, and Mini App origin hardening |
| 10.1 and earlier | [Complete changelog](https://core.telegram.org/bots/api-changelog) | Look up the original release there; use local current tables for today's wire contract |

To qualify a new feature, read its changelog entry, exact field/type/method, and whichever update or result carries it. Record any documented production restriction. Do not equate older SDK types, generated client support, or UI appearance with the present API contract.

## Task-Oriented Lookup Recipes

### Preserve private and forum topic routing

1. Search `message_thread_id` or `is_topic_message`; read `#message` and `#forumtopic`, plus relevant service messages and send methods.
2. Check `#setmysettings` for the private topic and sidebar settings, and `#botfullinfo` for the fields `getMe` returns. The private chat topic-link form in 10.4 opens only for the user who owns that topic.
3. If a secondary update omits thread metadata, use stored ownership only when independently established; do not guess a thread from the chat ID.

### Route callbacks and settings

1. Read `#callbackquery`, `#inlinekeyboardmarkup`, and `#answercallbackquery`. `#setmysettings` documents how to set `callback_query_mode`; `getMe` does not report it. Use the actual `CallbackQuery` fields to route the event.
2. Since 10.5, a setting can cause `inline_message_id` to arrive instead of `message` even when the bot originally sent the message. Do not infer inline-mode origin from that field alone. Cross-check target ownership before edit, delete, or resume.
3. Rich Message buttons also produce callbacks; do not require `reply_markup` to establish source. Use `#inputrichblockbuttons` for Rich block row/button limits. Verification of client presentation is separate.

### Handle widgets without confusing them with callbacks

1. Read `#widget`, `#message`, `#externalreplyinfo`, and `#update`. Distinguish `#widgetquery` from `#sharedwidgetquery`; their identity and routing fields are not interchangeable with `CallbackQuery`.
2. Compare `#sendwidget`, `#sendsharedwidget`, `#answerwidgetquery`, `#editmessagewidgetdata`, and `#editsharedwidgetdata`. Private message data and shared public data have different update paths.
3. Check `#widgetquerytype` and its data/signature/transaction variants, plus `#widgetquerywallet` for the wallet payload. Treat wallet fields as data, not as permission to act on a wallet.
4. Keep production restrictions explicit: `sendWidget` is documented for private chats, protected from forwarding; inline input classes are defined, but production sending via an inline answer is not enabled by that definition. Confirm current documentation per method rather than assuming these boundaries extend to another method.

### Handle reactions safely

1. Read `#messagereactionupdated`, `#messagereactioncountupdated`, and `#getupdates` for `allowed_updates`.
2. Compare `#setmessagereaction` and `#deletemessagereaction`. Confirm rights, explicit subscription, update delay, and bot-origin behavior independently.

### Send or download files and media

1. Read `#inputfile`, `#file`, `#getfile`, and `#using-a-local-bot-api-server`. Cloud and local server limits differ; upload and download limits are separate.
2. For an incoming round video, use `#message` → `#videonote` → `#getfile`. Check `#sendvideonote` separately from ordinary video and albums.
3. Cross-check `#sendphoto`, `#senddocument`, `#sendvoice`, `#sendmediagroup`, or the particular method. Lookup `InputMedia*` for the method's own accepted variants.

### Use Rich Messages, quotes, and drafts

1. Start at `#rich-messages`, then the Markdown or HTML examples and limits. Read `#richmessage`, `#inputrichmessagemedia`, `#sendrichmessage`, and `#sendrichmessagedraft` as appropriate.
2. Choose the exact incoming `RichText`/`RichBlock` or outgoing `InputRichBlock*` variant; the namespaces differ. For expandable quotations use the 10.5 `blocks` field, not the retired `text` field.
3. Check `#textquote` and `#replyparameters` for `rich_texts` and `quote_rich_texts`. If the question is about client presentation, treat live rendering as unverified unless observed.

### Use Ephemeral Messages safely

1. Read 10.4 and 10.3, then `#ephemeralmessageparameters`, `#message`, and `#replyparameters`.
2. 10.4 made callback-only ephemeral replies possible outside channel direct messages. Verify when `receiver_user_id` or `chat_id` may be omitted on the exact sending method instead of assuming they are always optional.
3. Treat `message_id: 0` plus `ephemeral_message_id` as distinct from ordinary message ownership. Verify editing and deletion only against `editEphemeralMessage*` and `#deleteephemeralmessage`.

### Handle generation-stop and reply-markup controls

1. For stopping, read `#update`, `#messagegenerationstopped`, `#sendmessagedraft`, and `#sendrichmessagedraft`. Verify `can_stop` and `keep_on_stop` independently. Bind a stop update to the original generation, not all work in the chat.
2. For buttons, read `#replykeyboardmarkup`, `#inlinekeyboardmarkup`, `#inlinekeyboardbutton`, and `#disabledbutton`. Check where `force_reply` or `disabled` is documented. Treat actual client behavior as a live check.

### Observe Communities, wallet cards, and chat share themes

1. For Communities, read `#chatfullinfo`, `#community`, `#communitychatadded`, `#communitychatremoved`, and `#communitychatjoined`. A Community update does not establish a forum target or tracked transport owner.
2. For themes and TON, use `#chatfullinfo`, `#tonwalletcard`, `#chatsharetheme`, `#getchatsharethemebackdrops`, and `#tonwallettransfer`. Use `#areaposition` for the renamed position object. Check the exact context (message or full chat), not just the type.
3. For paid-message waiver or owner invitations, inspect `#paidmessageswaived`, `#writeaccessallowed`, and `#message`. These service updates are observations of specific events, not generalized sending or approval authority.

### Answer guest or inline queries

1. Search `guest_query_id` in `#message`, then use `#sentguestmessage` and `#answerguestquery` for the result/answer pair.
2. For inline mode, inspect `#inline-mode`, `#inputmessagecontent`, and the selected `Input*MessageContent` variant. Widget input types exist even when their production inline transport is unavailable.

## Cross-Cutting Field Matrix

| Field or capability | Establish first | Then verify |
| --- | --- | --- |
| `message_thread_id`, `has_topic_sidebar` | `Message`, `ForumTopic`, `setMySettings`, `BotFullInfo` | Threaded support on send, edit, draft, media, and typing methods |
| `callback_query_mode`, `inline_message_id` | `setMySettings` for configuration; `CallbackQuery` for the observed shape | Route with proven message ownership and `answerCallbackQuery` |
| `reply_parameters`, `quote_rich_texts` | `ReplyParameters`, `TextQuote` | Quoting, reply anchors, send and copy methods |
| `widget_query`, `shared_widget_query` | `Update`, `WidgetQuery`, `SharedWidgetQuery` | Widget answer and the corresponding private/shared edit |
| `rich_message`, `blocks` | `Message`, `RichMessage`, the concrete Rich block | Send, edit, draft, and incoming versus input representation |
| `ephemeral_message_id`, `receiver_user_id`, `callback_query_id` | `EphemeralMessageParameters`, `ReplyParameters`, `Message` | Exact send and `editEphemeralMessage*` methods, `deleteEphemeralMessage` |
| `stopped_message_generation` | `Update`, `MessageGenerationStopped` | Draft methods and exact generation correlation |
| `community_*`, `share_theme`, `ton_wallet_card` | `ChatFullInfo`, message service fields | Appropriate object and fetch/update availability |
| `guest_query_id` | `Message`, `SentGuestMessage` | `answerGuestQuery` |
| `allowed_updates` | `Update`, `getUpdates`, `setWebhook` | Explicit opt-in and rights per update type |
| `file_id`, `file_path` | `File`, `InputFile`, relevant media object | `getFile`, send method, and server limits |

## Risk And Live-Verification Index

- Polling/webhook exclusivity: a configured webhook blocks `getUpdates`; transport and update subscription are different checks.
- Reactions and membership: some fields require explicit `allowed_updates` and rights. Verify undelivered updates before blaming runtime routing.
- Threaded chats: `message_thread_id`, private bot topics, and forum operations do not share identical support on every method or update.
- Settings and callbacks: the bot can request `inline_message_id` without ordinary message shape even for its own sends. Bind by the observed fields, not by a guessed sender mode.
- Widgets: distinguish private from shared query/edit routes, and documented types from production send/forward/inline support.
- Rich drafts, Ephemeral Messages, and markup: a documented field does not prove client rendering, delivery, or old-client support. Keep the ephemeral namespace separate.
- Media: local server and cloud limits differ, and a `file_id` does not prove the bot can download all bytes.

## Search Synonym Index

- Bot settings / privacy / topics / callback mode: `setMySettings`, `BotFullInfo`, `callback_query_mode`, `has_topic_sidebar`, `inline_query_placeholder`.
- Topic / forum / thread: `ForumTopic`, `message_thread_id`, `is_topic_message`, `createForumTopic`.
- Buttons / menus / callback: `InlineKeyboardMarkup`, `CallbackQuery`, `DisabledButton`, `InputRichBlockButtons`.
- Widget / embedded HTML / shared widget: `Widget`, `WidgetQuery`, `SharedWidgetQuery`, `answerWidgetQuery`, `editMessageWidgetData`, `editSharedWidgetData`.
- File / media / round video: `InputFile`, `File`, `getFile`, `VideoNote`, `sendVideoNote`.
- Streaming / drafts / stop: `sendMessageDraft`, `sendRichMessageDraft`, `can_stop`, `MessageGenerationStopped`.
- Rich content / expandable quote: `RichMessage`, `InputRichMessageMedia`, `RichBlockExpandableBlockQuotation`, `InputRichBlockExpandableBlockQuotation`, `quote_rich_texts`.
- Ephemeral reply / private reply / callback-only: `receiver_user_id`, `callback_query_id`, `ephemeral_message_parameters`, `ephemeral_message_id`, `deleteEphemeralMessage`.
- Wallet / NFT / theme / share: `TonWalletCard`, `TonWalletTransfer`, `TonNft`, `AreaPosition`, `ChatShareTheme`, `getChatShareThemeBackdrops`.
- Private invitation / waived Stars: `WriteAccessAllowed`, `inviter`, `PaidMessagesWaived`.
- Community / service update: `Community`, `CommunityChatAdded`, `CommunityChatRemoved`, `CommunityChatJoined`.
- Subscription / reactions / inline: `BotSubscriptionUpdated`, `MessageReactionUpdated`, `deleteMessageReaction`, `answerGuestQuery`, `InputMessageContent`.

## Anchor Index

- Transport: `#authorizing-your-bot`, `#making-requests`, `#using-a-local-bot-api-server`, `#getting-updates`, `#update`, `#getupdates`, `#setwebhook`, `#deletewebhook`.
- Chat and bot identity: `#botfullinfo`, `#user`, `#chat`, `#chatfullinfo`, `#getme`, `#setmysettings`, `#message`, `#forumtopic`, `#createforumtopic`.
- Media and files: `#videonote`, `#file`, `#inputfile`, `#getfile`, `#senddocument`, `#sendvoice`, `#sendvideonote`, `#sendmediagroup`.
- Rich: `#rich-messages`, `#rich-markdown-style`, `#rich-html-style`, `#richmessage`, `#inputrichmessage`, `#inputrichmessagemedia`, `#sendrichmessage`, `#sendrichmessagedraft`, `#richblockexpandableblockquotation`, `#inputrichblockexpandableblockquotation`.
- Widget: `#widget`, `#widgetquery`, `#sharedwidgetquery`, `#widgetquerytype`, `#widgetquerywallet`, `#sendwidget`, `#sendsharedwidget`, `#answerwidgetquery`, `#editmessagewidgetdata`, `#editsharedwidgetdata`, `#inputwidgetmessagecontent`, `#inputsharedwidgetmessagecontent`.
- Replies, edits, and action status: `#replyparameters`, `#textquote`, `#ephemeralmessageparameters`, `#editephemeralmessagetext`, `#editephemeralmessagemedia`, `#deleteephemeralmessage`, `#sendchataction`, `#messagegenerationstopped`.
- Callbacks and inline: `#callbackquery`, `#answercallbackquery`, `#inlinekeyboardmarkup`, `#replykeyboardmarkup`, `#disabledbutton`, `#inlinequery`, `#answerguestquery`.
- Communities, wallets, and themes: `#community`, `#communitychatadded`, `#communitychatremoved`, `#communitychatjoined`, `#tonwalletcard`, `#tonwallettransfer`, `#areaposition`, `#chatsharetheme`, `#getchatsharethemebackdrops`.
- Errors: `#responseparameters` for migration and retry details; search for the exact error text before generalizing.

## Reference Maintenance

Refresh from the official reference page's documentation body, not the navigation or changelog alone. Retain the recent entries and full API order, all field/method tables, notes, anchors, and literal examples. Omit page chrome, the promotional intro/footer, and decorative images; keep emoji as characters. Cross-check the newest entries with the official changelog. Recompute the line bands from the finished Markdown, ignoring headings inside fenced examples, and verify that the local anchors still resolve.

## Output Expectations

When this skill informs a change, state the key Bot API evidence and name the anchor or symbol. Distinguish documentation from live Telegram verification.
