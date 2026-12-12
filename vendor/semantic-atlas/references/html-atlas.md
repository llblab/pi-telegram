# Advanced authoring and verification

For a new project start with `node scripts/atlas.mjs help author`. Use this reference for detailed contracts and review. The skill includes a guide in English and Russian that describes itself. Read its Markdown files selectively. The generated HTML is for readers.

[Design](#1-design-the-reading-path) · [Project](#2-start-or-revise-a-project) · [Source format](#3-use-the-source-profile) · [Legend](#4-make-the-legend-useful) · [Widgets](#5-add-useful-interaction) · [Delivery](#6-verify-before-delivery) · [Maintenance](#maintenance)

## 1. Design the reading path

Identify one audience, an outcome and the evidence available. For each section write the reader's question, the answer, and any important condition or uncertainty. Put the first useful answer near the top. Use the smallest complete sequence. A useful path often goes from a concrete situation through the mechanism to a choice or test. Do not force chapters, metrics, comparisons, interactions or history that the subject cannot support.

Build three complementary views of those same facts.

| View | Reader question | Source of truth |
| --- | --- | --- |
| Ordered navigation | Where am I, and what comes next? | Links in the edition index in reading order. One section per link. |
| Semantic legend | What role does this passage play? | One classification axis, defined in `x-atlas.legend` and applied to coherent passages. |
| Metawiki | What does this term mean here, and what relates to it? | Concept files, explicit mentions, typed relations and generated backlinks. |

Carry provenance, lifecycle and evidence across all views. A proposal can have a validated prototype and an unknown deployment status. Name the scope of each claim near it. Preserve citations as readable Markdown links, existing OKF fields and unknown extensions during edits. The compiler does not display arbitrary metadata. Repeat material qualifications in the visible text.

## 2. Start or revise a project

Use Node.js 22+ and paths relative to the installed skill directory in these examples. Choose a separate writable project directory. Always skip `init` for an existing project.

```sh
node scripts/atlas.mjs init ./guide --lang en --title "Cache behavior"
node scripts/atlas.mjs build ./guide -o ./guide.html --strict
```

`init` writes three minimal files into a new or empty directory. Replace the starter text, keys, links and legend together. Select `ru` or `en` for starter copy. The document language can use a longer tag. Russian interface labels are selected for `ru` and its variants, with English as the fallback.

`check` compiles in memory. `build` includes those checks and atomically replaces generated HTML, not unrelated files. Use a fresh `-o` if a previous output is not recognized. Treat generated files as disposable. Never make source edits there. Without `-o` it writes `index.html` inside the project. Either accepts `--json`. Strict mode turns warnings for unused categories and unreferenced concepts into failures. Use strict mode for finished documents. For an intentionally isolated concept, review and explain the warning before building without it. The older `node scripts/build.mjs PROJECT -o FILE.html` command also works.

### Find and revise

Use `inspect DIR` to locate source files, categories, widgets and mention counts. `--find ID --json` narrows the graph to one key and includes its aliases, directed relations, mention paths and return anchors, by edition. Keep IDs stable. Add standard Markdown links only where meaning warrants them. Neither inspect nor build rewrites sources.

Add `--suggest` when reviewing a draft. It flags shared normalized titles or aliases, possible unlinked mentions in Markdown text (one candidate per concept per file, skipping concepts already linked there), and different outgoing relation types or targets across translations. Review these as questions, including whether two uses of the same word really refer to the same thing. It skips linked words, code and widget internals. It can miss inflections, phrases split across formatting and phrases without word boundaries. These hints do not change output or strict status.

A failed CLI command exits nonzero. `--json` preserves the old `ok` and `error` fields and adds `diagnostic` with `code`, `message`, `hint` and, when known, `file` and one-based `line` (start of the relevant block). Independent block and missing-link errors are returned together in `diagnostics` when there is more than one. Invalid source structure can still stop the pass early. Fix reported errors, then rebuild. For example, `BLOCK_CATEGORY` lists valid legend IDs and `SECTION_NOT_INDEXED` gives the missing Markdown line.

### Organize by ownership

Use one tree, not separate trees by file type. A simple page is `read.en.md`. When it owns resources, promote it to `read/index.en.md` and update incoming and outgoing links. Both resolve to `#read`. Do not create empty support folders.

```text
index.md                 ← source and reading order
index.html               ← generated site
read/
  index.en.md
  entry.en.md            ← type: Concept
  flow.svg               ← only this node uses it
  demo.en.html
  demo.css
  demo.js
write.en.md              ← a leaf with no owned resources
assets/                  ← only when two or more nodes share files
  common.svg
```

Link files explicitly: `![Flow](flow.svg)`, `[entry](entry.en.md)`, `[Try](demo.en.html)`. Use the nearest common `assets/` for reused resources, e.g. `../assets/common.svg` from read and `assets/common.svg` from write. Paths resolve from the importing file, including images and downloads inside fragments. `inspect DIR --suggest` flags images and downloads used by multiple files in an edition outside `assets/` (`SHARED_ASSET`). No files are moved or copied into the source tree by the compiler.

Local definitions require YAML `type: Concept` and `title`. The compiler follows explicit Markdown mentions, widget links and typed relation targets. It does not recursively import every file in the repository. A shared `concepts/` glossary remains optional and supports the short heading form. Keep explicit concept lists complete when present.

### Bilingual projects

The [worked example](../example/index.html) opens in English. Its [root index](../example/index.md) is an OKF index without `x-atlas`. It links the [English](../example/sections/index.en.md) and [Russian](../example/sections/index.ru.md) edition indexes in default-first order. Each carries its own legend, metadata and reading order. Place them anywhere in the project, including directly beside `index.md`. Run `node scripts/atlas.mjs help layout` for the minimal layout.

- A single-language `index.md` can still contain the full configuration and section list. A full `index.md` with `translation: ru` expects a sibling `index.ru.md`. If there is no `index.md`, the CLI also recognizes a single root `index.<lang>.md` or the root EN/RU pair (English first). The file suffix sets the default language; explicit `lang` must agree.
- Every section and concept requires `<id>.<lang>.md`, even for one language. Link the actual filename, including in `x-atlas-relations.to`. A section can sit next to its index or at any depth inside the bundle. Links resolve relative to the file containing them, or from the project root with `/`. The `sections/` directory is optional. When present, it is checked recursively for unlisted sections. The compiler discovers `concepts/` recursively. Both folders may be at the project root or beside the edition index. Folders organize files; the index still determines linear reading order.
- A file's stem determines its anchor, not its folder or language. For a chapter page named `topic/index.en.md` the folder name supplies the ID. Set `x-atlas-id` in YAML to disambiguate repeated stems or preserve an old ID. Keep IDs unique within each kind and edition. Do not mix languages in links.
- Author both editions. Translate the index, sections, definitions, aliases, relation labels and widget HTML. Resolve local links within each edition. Keep section IDs and order, concept IDs, legend keys and order, and widget IDs and order aligned. The primary palette applies to both. Leave color pairs out of both editions or use matching overrides.
- Put translated fragments beside the node as `demo.en.html` and `demo.ru.html`, or share `demo.html`. Keep one adjacent `demo.js` and `demo.css` for both. Scripts run again after each switch. Use `document.documentElement.lang` for dynamic copy, and give corresponding widget controls stable IDs, types and option values so they retain reader input.
- Check and build the main directory once. The compiler validates both editions and embeds the alternate layout in an inert template. The active edition owns the navigation, glossary and backlinks. The switch preserves reading mode, section, visible anchors when present, and highlighted category. Search resets for the new vocabulary. Without JavaScript the primary edition remains readable.

### Migrate a 0.6 project

Work on a copy. Keep the primary index for a single edition. For two, move edition indexes to `index.en.md` and `index.ru.md`, remove the old `translation` field, then link both from a new root `index.md`. Move translated chapters and concepts next to their originals, adding the language suffix to **both**. Update links relative to the new paths, including widget links and relation targets. Rebuild with `--strict`, compare IDs with the old guide and switch both ways. The default output is now `index.html`; use `-o` for a different filename. The CLI never moves old files.

### Know what to edit

| Change | Edit |
| --- | --- |
| Title, description, order, legend, language, initial mode | The edition index (`index.md` for a single-language project) |
| Narrative and classifications | `<id>.<lang>.md` anywhere linked by the edition index |
| Glossary and relations | A linked `<id>.<lang>.md` beside the node, or under `concepts/` |
| Topic-specific controls | `<id>.<lang>.html` with optional adjacent `<id>.css` and `<id>.js` |
| Visual changes for this project only | Optional project-root `theme.css` |
| Shared layout, style, behavior across projects | `assets/shell.html`, `assets/theme.css`, `assets/runtime.js` in the skill |
| Worked example | `example/index.md` and neighboring sources. Regenerate `example/index.html` using `node scripts/atlas.mjs build example`. |

Keep topics out of the shared shell. The compiler fills `{{body}}` with sections and the glossary, `{{navigation}}` and `{{legend}}` with their views, and `{{styles}}` and `{{scripts}}` with local resources. The optional language controls occupy `{{languages}}`. Leave all six markup slots in place exactly once. Other slots contain escaped metadata and translated UI text. Slot expansion runs once. Literal slot examples in prose survive. Do not splice rendered HTML or maintain a parallel JSON registry.

## 3. Use the source profile

Use standard Markdown links and YAML frontmatter. Keep the index in OKF. Plain sections and files under `concepts/` may begin with a single plain `# Title` line and a body instead of YAML. Declare other concepts explicitly. For strict interchange with other OKF readers or 0.5, restore explicit `type` and `title`, expand short block mappings and set color pairs. This is a narrow authoring profile of [OKF 0.3](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) with `x-atlas` extensions. Use CommonMark plus tables. Raw HTML in Markdown is escaped. Footnotes and automatic alias linking are outside this profile.

Example `index.md` for a small project with one authored section and a generated glossary.

```yaml
---
okf_version: "0.3"
title: Cache behavior
description: When can a read reuse an earlier result?
x-atlas:
  lang: en
  brand: Guide
  defaultMode: linear
  legend:
    - id: rule
      label: Rule
      definition: Conditions for reuse.
      color: "#b7d9ff"
      soft: "#e5f1ff"
---

- [Reading a key](sections/read.en.md)
```

Keep the index body for ordering. Body prose outside the link list is not displayed; check the nonblocking notices and move important text into a section. JSON reports `authoredSections` separately from `sections` (which includes the glossary). List every section exactly once. The compiler discovers concepts automatically. An optional concept list must be complete if used. Do not add a glossary file. Use stable ASCII kebab-case IDs followed by the edition language: `cache.en.md` or `cache.ru.md`. Keep section IDs clear of `top`, `main`, `sidebar`, `glossary` and prefixes `term-`, `ref-` and `widget-`. Preserve old IDs across revisions. Check any external links when changing paths.

Example `sections/read.en.md`.

```markdown
---
type: Section
title: Reading a key
x-atlas-blocks:
  Reuse:
    category: rule
    tone: soft
---

### Reuse

In this example, a fresh [cache entry](../concepts/cache-entry.en.md) can serve the next read of the same key.
```

A short mapping such as `Reuse: rule` means `{ category: rule, tone: fill }`. Use the exact source text of a unique top-level `###` heading as its classification key. Keep it short. A block runs up to the next top-level `###` or end of file. Unmapped headings remain neutral. Code samples and quoted headings do not delimit blocks. Use relative or bundle-root paths such as `/concepts/cache-entry.en.md`. Link directly to files without queries or path fragments. Use `#glossary` for the generated glossary. Include local images with alt text and use regular local links for downloads. External citations may point to HTTPS pages. No network should be required for reading.

Example `concepts/cache-entry.en.md`.

```markdown
---
type: Concept
title: Cache entry
x-atlas-aliases: [Cached record]
---

A saved result associated with one lookup key.
```

### Link meaning explicitly

- Give each concept one canonical file, useful definition and distinct meaning. Register inflections, synonyms or acronyms where helpful. Distinguish homonyms in visible labels. Alias search helps a reader find entries. It never rewrites occurrences.
- Link meaningful mentions in prose, headings, tables, diagrams, examples, widgets and other definitions. Keep the visible word form. Avoid nested links, self-links, code mutation and blind string matching. Use an adjacent explanatory link for a control or diagram that cannot contain one.
- Use `x-atlas-relations` for directed assertions. For example, when `concepts/cache.en.md` exists, the entry can declare `- { type: part-of, to: cache.en.md, label: Part of }` in that list. A matching ordinary list item `- Part of: [Cache](cache.en.md)` receives the relation type. Otherwise the compiler adds a labeled link. A plain mention never asserts a relation.
- Concept anchors are `#term-<id>`. Each linked occurrence receives a unique return target, generally `#ref-<id>-<context>-<n>`. Reordering occurrences can change their ordinals. Prefer canonical concept or section anchors for durable outside references. Verify exact backlinks after revisions.

## 4. Make the legend useful

Choose a single axis with distinct roles, often three to five. Architecture might distinguish baseline, candidate and open question. A learning guide might distinguish principle, action and check. Choose fresh categories from the subject. Label each with a concise definition. Remove unused categories. Keep mixed prose neutral or split it into smaller units.

Only `id`, `label` and `definition` are required for each entry. The compiler reserves explicit colors, then assigns unused pairs from eight contrasting hues in legend order. Give additional roles explicit quoted hex colors. Supply `color` alone to derive a tint; give both `color` and `soft` to lock the pair across reordering. `inspect` shows the resolved palette. The compiler chooses black or white ink separately on each background.

Use `fill` for coherent surfaces, `soft` for a quieter tint or `rail` for an internal accent. Preserve closed uniform borders and flush dashed emphasis. Keep a text label with every meaningful color. Use the same keys in diagrams, comparisons and widget states. Neutral navigation, selection, links, focus and connectors keep their own visual language. Verify contrast in context, especially in project overrides.

## 5. Add useful interaction

Prefer a question the reader can test by changing one input. Try a scenario, state transition, decision tree, timeline or calculator. Use clear units and sensible defaults, expose assumptions and handle boundaries. Include reset for complex state. Where appropriate, create several independent examples. Static explanations must still work without JavaScript.

For one model, run `node scripts/atlas.mjs help widget`. Save `time.en.html` and `time.js` together. Build a standalone page with `node scripts/atlas.mjs focus time.en.html --title "Wait time" -o model.html`. This uses the shared theme and the same checks on trusted local code and resources, without a project index, semantic classes, sidebar or glossary. Keep standalone inputs within the fragment's folder.

To mount that model in a section, add `[Try it](time.en.html)` as its own paragraph. The filename supplies the widget ID. The compiler loads adjacent `time.js` and `time.css` if present. Only link trusted fragments: the browser executes their companion scripts. Use a disabled fieldset with labeled controls and a visible initial result. Scope CSS to `[data-widget="time"]`. Omit inline handlers, scripts, styles, external resources and global mutations.

Mount a local ID once. A shared model under `assets/` may be linked once per section. Each mount gets its own wrapper and state; use root-relative selectors and avoid fixed DOM IDs or document-wide radio groups in repeated markup. The browser has no isolation between scripts. The compiler checks syntax without executing scripts. Each receives `root` for its wrapper and `atlas` for shared helpers.

Older `widgets/time/index.html` and `index.<lang>.html` with `widget.js` and `style.css` still work. The directory form of `focus` accepts this original layout. To migrate, rename each fragment and companion to the same stem, move them beside the importing section, then update its link and the fragment's relative paths.

- For simple reactive state, use `atlas.bind(render)` as in `help widget`. It returns an update function for programmatic changes. Reserve disabled fieldsets for controls that should become active after the first successful render. Use native handlers instead for complex state or multiple-select controls. Keep the initial result understandable without JavaScript.
- In a full Atlas, build dynamic text with `textContent`. Use `atlas.termLink(key,label)` for a temporary projection of an existing concept. It creates a DOM link only. Static mentions feed the backlink index.
- For finite states, pre-render actual links and listen for `atlas:reveal` on `root`. Reveal the state containing `event.detail.target` synchronously. Check direct URLs and the return trip. When a semantic key changes, call `atlas.emphasize()` to reapply the active highlight.
- Scope all IDs and radio names to the widget. Test arrows inside inputs, focus, selected states, narrow views, invalid values and independent controls. Keep the rest of the document usable if an interaction is disabled.

## 6. Verify before delivery

For a trusted generated file, `node scripts/atlas.mjs smoke FILE.html --json` uses installed Chrome/Chromium in a fresh temporary profile, with the tested page offline. Use `CHROMIUM_PATH` for a nonstandard executable. The page's JavaScript runs; this is not a sandbox for untrusted code. The optional smoke test observes static layout at 320px, document overflow at six viewport sizes, runtime exceptions and external HTTP(S) requests during the probe. It reports enabled widget inputs and notes text differences between static and initial live `output`, `.result` and `[aria-live]` regions. These are review prompts, not failures. For a full atlas it also toggles modes and checks the active edition's backlink targets. It does not evaluate facts, visual quality, every interaction or other browser engines. If the browser is unavailable, the build still works; report the missing check.

1. Review the rendered claims against their sources. Check glossary coverage, aliases and relation direction by meaning. Find unsupported precision, missing qualifications and copied sample text.
2. Build from the edited directory. Verify output exists and opens offline. Test every category, control, link type, and at least one exact backlink in both linear and slide modes. Verify direct URLs, browser history and retained widget state. Check search by alias and a missing query. Confirm navigation still works with JavaScript off.
3. Test 1440×900, 1024×600, 390×844, 320×568, 1280×300 and a tall viewport. Check no horizontal page overflow. Allow local table scrolling. On desktop keep one independently scrolling sidebar with its first rule aligned to the measured header, its legend pushed down when space permits, and its last item reachable. Main scroll direction controls header visibility. Keep anchors clear of the header.
4. On mobile check menu entry while scrolling, focus, Escape, closing on selection or resize and background scroll lock. Test reduced motion and keyboard navigation. Print should include the complete document even from slides or filtered search.
5. Return the HTML and editable project with required local resources, a short interpretation and any material limits. Distinguish automated structural checks from observed browser behavior. Never imply deployment or transport from a local render.

## Maintenance

For the optional browser suite, make Playwright and a Chromium browser available, then run `node --test scripts/browser.test.mjs`. Set `CHROMIUM_PATH` to an existing browser executable if needed. These tests cover the example. Test each new project's interactions separately.

For measurements, see [evaluation](evaluation.md). For compiler and Pages maintenance, run `npm test` (the local branch simulation needs Bash and Git). The checked-in parsers support normal offline use. Only to regenerate those dependencies, run `npm ci --ignore-scripts` and `npm run vendor`. Retain the lockfile and generated third-party notices. Rebuild the example after changes to the shell, theme or runtime.

For a repository Wiki, source attribution and branch-based static hosting, see [GitHub Pages](github-pages.md).

For a reproducible local ZIP in the skills repository, commit the validated directory, then run `TZ=UTC git archive --format=zip -o ../semantic-atlas-v0.9.0.zip HEAD semantic-atlas/` from the repository root. Pin the commit and Git version for byte comparisons. The archive includes the CLI, vendored code, licenses, lockfile, examples and tests. Extract it and compare a strict rebuild to `example/index.html`; do not include local dependencies or browser profiles.
