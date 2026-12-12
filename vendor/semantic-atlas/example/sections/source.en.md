---
type: Section
title: Where to edit
x-atlas-blocks:
  One source for both reading modes:
    category: principle
    tone: rail
---

This guide is a working example. Open the skill's `example/` directory. The [OKF project](../concepts/okf.en.md) holds the content. The [shell](../concepts/shell.en.md) provides the interface.

| What to change | Where to edit it |
| --- | --- |
| Title, section order and [legend](../concepts/legend.en.md) | `example/sections/index.en.md` |
| This paragraph and table | `example/sections/source.en.md` |
| A term's definition and relations | `example/concepts/shell.en.md` |
| Request choices in the first section | `example/sections/format/route.en.html` |
| Russian text and widget labels | The matching `.ru.md` and `.ru.html` files beside the English ones |
| Shared page structure | `assets/shell.html` |
| Typography and layout for all projects | `assets/theme.css` |
| Style for just one project | Create `theme.css` in its root |
| Menu, slides and search behavior | `assets/runtime.js` |

### One source for both reading modes

The [compiler](../concepts/compiler.en.md) reads Markdown, inserts the sections and glossary into `{{body}}`, builds the menu and embeds styles and scripts. Linear and Slides modes use the same elements. Change the request in the [first section](format/index.en.md) and switch modes. Your choice stays selected.

### Keep related files together

A simple section can be a single file. Give it a folder once it owns a diagram, a definition or an interaction. For example, the first section keeps its model and local concept beside the page:

```text
format/
  index.en.md   index.ru.md
  depth.en.md   depth.ru.md
  route.en.html route.ru.html
  route.css     route.js
```

Link a local image as `![Diagram](flow.svg)`. If two chapters use it, move it to their common `assets/` directory and update both paths. Only referenced resources are embedded. Shared definitions can stay in `concepts/`.

### Try a single model

Use `node scripts/atlas.mjs help widget` to see a complete example. Turn `time.en.html` and its companion `time.js` into a page with `node scripts/atlas.mjs focus time.en.html --title "Wait time"`. To embed it instead, write `[Try](time.en.html)` in its own paragraph beside the model. Both demos in this guide use `atlas.bind` to react to inputs.

### How to add a section

Start `sections/cache.en.md` with `# Caching` and a paragraph. For a section with metadata use YAML `type: Section` and `title: Caching` instead. In this guide, add `- [Caching](cache.en.md)` to `sections/index.en.md`. Links are relative to the index. You can also use a root `index.en.md` with `cache.en.md` or `topics/data/cache.en.md`. The `sections/` folder is optional. In a bilingual project, add the same section ID to both editions. Rebuild the project. Rearranging sections changes the menu order but leaves the address `#cache` intact.
