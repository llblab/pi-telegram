# Telegram delivery

Write for the phone and verify what the active transport actually supports. Only send to another conversation or account with explicit authorization.

## Choose a payload

- Answer ordinary “show me” requests in the current message. Lead with the change or conclusion. Give one compact visual when useful.
- “Show me Markdown” asks for a rendered reply unless the reader asks for a file. Let the adapter handle escaping and parse mode. Fall back to plain text if necessary.
- For “show me HTML”, prepare one self-contained browser file with a short summary in the message. For an explicit subject atlas, include editable OKF sources too, unless the user limits the delivery.
- A file on the build machine may be inaccessible to the recipient. Use an actual approved attachment channel or accessible link. If unavailable, give the useful summary and state that delivery is incomplete.

## Fit the reader's screen

Keep one governing question per message. Put the result and its evidence status first. Prefer a short semantic diff, timeline, call sequence or state transition over a repository dump. Use shallow indentation, short labels and natural wrapping. Avoid wide tables and Mermaid if only source text will render.

For a patch, identify the mechanism affected and the scope of the check. For example, “Два чтения одного ключа вызвали хранилище один раз в локальном тесте. Поведение после записи и на рабочем сервисе не проверяли.” Do not infer the status of a release from missing deployment evidence.

Use explicit links. Keep intended bot-command tokens plain when appropriate for the adapter. Format shell and TUI commands as code. Split long messages at complete thoughts according to the active adapter's limits and keep fences intact.

## Verify the last step

Treat native keyboards, callbacks, pagination, polls and edits as optional. Before offering a control, confirm the adapter can perform the action, route the callback and maintain its state. Keep a textual path available. A visible button or slash command alone proves no client behavior.

Check HTML at narrow and wide sizes. Keep meaningful content accessible offline, with no hover-only information or remote resources. A successful attachment proves transport only. Report in-client rendering or Mini App operation only when actually verified. Do not create a bot, publish a site or request an account connection just to explain a topic.
