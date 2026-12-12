---
name: telegram-ui
description: Design, implement or review Telegram inline controls, menus, notices, cards, confirmations and JSON/CML button grammar. For UI engineering and parser conformance, not ordinary chat delivery or Bot API lookup.
---

# Telegram UI

Start with the user's decision and the observable state. Identify who owns the action and what happens after a tap. Use only the reference needed for the change:

- [Interaction style](references/interaction-style.md) for action versus value controls, navigation, copy and feedback.
- [Adaptive Button Literal](references/compact-matrix-literal.md) for parsing, serialization, normalization and conformance. Native keyboards need not pass through this grammar.

Check the adopting project's emoji registry, reserved callbacks and special flows before assigning meanings. Examples illustrate a host profile, not availability or authorization.

1. Sketch the initial, selected, disabled and failed views as applicable. Keep the parent route clear; distinguish a fleeting callback answer from a persistent notice.
2. For generated matrices, compare equivalent named and positional inputs at the normalized row boundary. Exercise mixed rows, escapes, disabled cells and invalid trailing input. A rejected group must register no actions.
3. Verify on a narrow layout. Check that the visible action matches the actual callback, a disabled cell has none, and confirmation does not perform the effect before approval. Report simulated checks separately from observed client rendering.

Copy this directory as one project capability. Local routing, emoji assignments and API support remain with the adopter.
