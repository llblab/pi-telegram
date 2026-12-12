# Choose scope and delivery

Choose depth, representation, surface and persistence independently. Use the context of a follow-up. If a reader says “now as an atlas” after discussing an incident, keep the same incident, dates, unresolved causes and source boundaries.

## Depth

| Need | Include | Stop when |
| --- | --- | --- |
| Snapshot | Result, decisive mechanism and one material qualification | The reader can report what happened. |
| Explanation | Mechanism, one concrete case and a boundary | The reader can predict the next case. |
| Study | Competing explanations, tradeoffs, evidence and a discriminating example | The reader can choose or test an option. |
| Reference | Coverage of the agreed scope, canonical terms, provenance and an update path | The reader can locate and maintain the answer. |

A deadline limits scope. Keep material uncertainty. Ask only when different plausible interpretations would change the result substantially.

## Examples

| Request in context | Appropriate response |
| --- | --- |
| “Покажи, что поменялось” in a terminal | Inspect the actual patch. State impact, show a small diff and separate local checks from deployment. |
| “Explain that in depth in this chat” | Cover mechanisms and alternatives inline. Use supported diagrams or tables where useful. |
| “Покажи HTML” after discussing one formula | Build an offline page with a labeled input, default scenario, equation and interpretation. |
| “Быстро сделай семантический атлас по этому протоколу” | Build a short full Atlas and editable project. Give the reader an immediate takeaway as well. |
| “Покажи семантический атлас, но только Markdown” | Provide a structured Markdown explanation with a reading path, labels and definitions. |
| “Что умеет semantic-atlas?” | Explain the available routes. Supply the working guide only if asked for an example. |
| “Обнови второй раздел” | Edit the original source, preserve existing anchors and other content, rebuild and verify links. |
| “Send a Markdown file” | Produce a real `.md` attachment through the authorized surface. |

## Adapt to the surface

- **Terminal.** Keep text narrow. Use shallow trees, pseudocode and compact diffs. State which commands ran and which are suggestions. Avoid reliance on ANSI colors or unsupported Mermaid.
- **Chat.** Use the actual host's Markdown and components. Never emit private component syntax as if it were functional. For a file, give the answer and an accessible path or attachment.
- **Telegram.** Follow [Telegram delivery](telegram-surfaces.md). The message and the browser opened from it can have different capabilities.
- **Browser.** Use one focused HTML view for a single task. Choose the [full Atlas](html-atlas.md) for a named subject atlas or interactive documentation. A browser file can still be delivered through another surface.

When a requested form cannot be delivered, explain the specific limitation and offer the most useful available output. Preserve the reader's constraints on external actions and persistence.
