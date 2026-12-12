---
name: agent-experience
description: Design or review Agent Experience (AX) for tool results, operator status, diagnostics, receipts and agent-facing notices. Use for YAML metadata, authored content boundaries, omission and truthful outcomes, not machine schema migrations or ordinary prose.
---

# Agent Experience

Read [the presentation standard](references/standard.md). Identify the producer, recipient, actual renderer and source of each fact before selecting a layout.

1. Separate structured input, runtime metadata and authored content. Select the corresponding envelope. A status made entirely of facts needs no artificial body.
2. Project only admitted fields. Distinguish pending, observed, failed and unknown outcomes. Keep warnings visible in the short view. Add detail from the same facts, not a dump of internal objects.
3. Exercise the real emitter and consumer. Round-trip ambiguous keys and values, timestamps, false, zero, null and empty collections. Compare authored bytes separately, including apparent delimiters. Check narrow displays, omission and secret exclusion.
4. Report which surfaces were observed versus simulated. A display change must not mutate evidence, trigger new work or change a machine contract.

Host-specific rendering, lifecycle and routing remain local. Transfer this directory together with its reference; compare variants using identical input fixtures.
