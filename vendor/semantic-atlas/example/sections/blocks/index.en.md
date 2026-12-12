---
type: Section
title: Color and meaning
x-atlas-blocks:
  Where a block ends:
    category: principle
    tone: soft
---

A passage about caching can explain a rule, suggest an action or show how to check the result. Choose a role in this [widget](../../concepts/widget.en.md) to see the Markdown and a preview in the current theme.

[Configure a block](block.en.html)

### Let the compiler choose colors

Give each legend entry an ID, a label and a definition. This guide leaves the colors to the compiler. To mark a heading with a solid fill, the short form `x-atlas-blocks: { Reuse: principle }` is enough. Choose a tint or a side rail in the editor to see the expanded form.

### Where a block ends

Each key in `x-atlas-blocks` matches the text of a `###` heading. The [semantic block](../../concepts/block.en.md) ends before the next top-level `###` heading or at the end of the file. If the role changes halfway through, add a heading. You can leave ordinary prose uncolored.
