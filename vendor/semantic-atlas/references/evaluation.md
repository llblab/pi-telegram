# Semantic Atlas 0.6 · evaluation protocol

Baseline frozen before compiler changes: 0.5.0, Git 221ce2e (skill tree b9abf8f6). No earlier implementation history in this repository. The English/Russian guide already passes 36 structural and 18 browser cases. Preserve ID-based navigation, explicit concept identity, per-language backlink counts, static/print reading, isolated widgets, safe builds, offline execution and licensed parsers. No inference telemetry. Count Unicode characters, edited files and requested CLI actions, not tokens or provider cost.

## Priority at baseline

1. Remove mandatory long reading and the redundant check/build pair. The existing skill sends every atlas author through 19,824 characters. Preserve inline delivery, explicit format overrides and evidence boundaries.
2. Keep the existing Markdown pipeline. Remove mechanical color pairs, verbose block mappings and boilerplate for simple pages. Give agents a cheap way to locate a change and diagnose it. Never guess a link or relation.
3. Reuse one native widget for a focused page or the full document. Eliminate input plumbing while retaining the no-script result and unrestricted local domain logic.
4. Exercise first-use and migration on independent tasks. Check the real bilingual artifact and package, not just the source.

## Frozen witnesses

Run `node scripts/measure.mjs PATH_TO_SKILL` against both directories. Use `git archive 221ce2e:semantic-atlas` to obtain the old directory. The script builds equivalent queue graphs (two or forty sections, one concept each and a cross-reference chain), edits the first rule, adds a risk category and a wait-time model, then injects a bad category and missing link. It counts full source for new items, replacement file size for the edit, category metadata only for the new role and incremental source for the widget. Focus compares a hand-authored responsive page and the same controls compiled from a widget. Commands, output bytes and unchanged inputs are excluded from authored text. Baseline: 686/10,662 characters and 5/81 files, 149 for a section rewrite, 133 for the role, 416 for widget + mount, 710 for the standalone model. Both errors named the file and cause but lacked a code, line or fix.

Inline witnesses: explain an illustrative cache diff, trace a read hit/miss in a terminal, summarize the same result on a phone. Preserve the “no write tested” boundary. No build or HTML for these. Reader task, not code length, determines answer depth.

## Results

Counts are comparative fixtures, not optimal encodings, tokens or wall-clock savings. Reading is the recommended cold path with the indicated help, not an upper bound. Source edits count files, not tool calls (a tool can batch). Builds include validation in both versions. The old instructions separately asked for check and build; the new path needs build only. Smoke is a separate optional observation, not a substitute for checking the domain.

| Scenario | Reading, characters: before → after | Authored characters: before → after | Files touched: before → after | What changed or stayed |
| --- | ---: | ---: | ---: | --- |
| 1. Code change, inline | 5,956 → 2,978 | Same diff and caveat | 0 → 0 | No project or tool required for supplied evidence |
| 2. Terminal architecture | 5,956 → 2,978 | Same call tree | 0 → 0 | No HTML; optional visual reference unchanged |
| 3. Telegram summary | 8,392 → 5,414 | Same message | 0 → 0 | Includes surface reference on both sides; no transport assumed |
| 4. One interactive model | 5,956 → 4,081 | 710 → 239 | 1 → 2 | One extra compile buys reusable HTML + JS, no handwritten page frame |
| 5. Two-section Atlas | 19,824 → 4,193 | 686 → 545 | 5 → 5 | 2 concepts, 3 links, one generated glossary |
| 6. Forty-section Atlas | 19,824 → 4,193 | 10,662 → 8,507 | 81 → 81 | 40 concepts, 79 links. Add 595 characters for optional typed-relation help |
| 7. Revise one section | 19,824 → 2,978 | 149 → 123 | 1 → 1 | Replacement size. The actual change of “one” to “two” is identical. Optional inspect for discovery |
| 8. New category | 19,824 → 4,193 | 133 → 72 | 2 → 2 | Meaning still authored. Zero color literals instead of two |
| 9. Add a widget | 19,824 → 5,296 | 416 → 274 | 3 → 3 | One callback replaces initialization, input plumbing and enabling controls |
| 10. Repair two errors | 19,824 → 2,978 | Same two fixes | 1 → 1 | Two failing checks → one to see both, then a rebuild. Codes BLOCK_CATEGORY and MISSING_FILE, file, lines 9/11 and repair hints |

For 7 and 10 add the affected source and diagnostic output on either side. For 5–9 the baseline uses expanded mappings including the optional default tone. Removing that redundant 12-character field from the old sample would narrow the difference; these are not guaranteed savings for every author. Automatic colors eliminate color decisions, not the need to choose the roles. The graph and HTML are derived, never author inputs.

For 1–3 the fixed illustrative evidence is a guard returning a present cache entry before a store call and one observed store call on two reads with no intervening write. Accept an inline before/after, a terminal tree with hit and miss branches, or a phone-sized conclusion respectively. Reject any claim about writes, deployment or other inputs. These are routing checks by inspection, not measurements of model behavior.

## Independent first-use trials

Separate fresh sessions used local skill snapshots, read/write/edit/shell tools, no installation and no network for the tasks. The same model and natural request were used for each library run: explain holds vs loans, a three-day pickup window and both outcomes on expiry to a volunteer. No implementation hints. Calls below are tool-call records, not estimates reported by the agents. Source totals exclude optional README, output files and testing harnesses.

| Snapshot | Calls (shell / read / write / edit) | Source characters | Sections / concepts / mentions / relations |
| --- | --- | ---: | --- |
| 0.5 bilingual baseline | 47 (30 / 8 / 9 / 0) | 17,475 | 4 / 8 / 38 / 11 |
| First 0.6 candidate | 56 (33 / 5 / 16 / 2) | 11,585 | 4 / 6 / 19 / 6 |
| After smoke and help revisions | 41 (18 / 3 / 15 / 5) | 12,642 | 4 / 6 / 25 / 7 |

These are different authored guides, one trial per snapshot. Do not infer a general reduction in inference cost. The replay still read advanced docs and a demo widget, but not compiler internals. Read-tool text alone was 19,986 / 16,791 / 20,278 characters respectively, excluding shell output. The first candidate lost an index paragraph and tried project-only colors in a standalone model. Added index notices, specific focus guidance and separate authored section counts. Chrome smoke replaced bespoke layout probes. Replaying the same finished sources after suppressing already-linked terms lowered candidate hints from 25 to 10. Verified all eight day/queue combinations and reset offline.

A separate repair agent received the replay guide with a bad category and missing link. It corrected both and clarified the first section, changing only that source and the generated file. It used the CLI without reading the compiler. Its first run needed separate diagnoses; the final implementation returns both issues together, including the relative destination as written. The benchmark still runs both broken variants for comparison. Issues that prevent reading the model, such as malformed YAML, remain fail-fast.

A different model built a camping battery calculator in 10 calls using the bootstrap and CLI help. The initial result was 9.6 h; keyboard extremes gave 3 h and 30 h. Verified reset, offline layout and no-script reading at 320px. The first render crowded labels and results, so the shared native control defaults now separate them. The agent added an unsourced numerical loss range: the tool cannot verify it. The bootstrap now explicitly warns against invented quantities.

## Compatibility and boundaries

The Node ESM move in 0.4.2 and vendoring in 0.5 are retained. The older water-supply example (5 terms, 17 mentions) and Russian 0.5 guide (10 terms, 29 mentions) passed strict compilation and offline smoke. The bilingual guide retains its original HTML IDs, term targets, directed relations and legend keys in both editions. The optional smoke command requires a local Chromium family browser and trusted code. It does not check other engines or prove widget math. The browser suite uses Playwright only for maintainers.

A read-only review caught a brittle test that parsed prose after the last help example. It now checks every generated starter file against the help output and compiles the result. No new Markdown dialect, parallel graph registry, global install, service or UI framework. Automatic linking and unattended rewriting were rejected: homonyms and evidence boundaries need an author. Further work should start with real failing samples: precision of review hints in inflected languages, the cost of very large indexes, and whether authors need more help testing domain-specific transitions.
