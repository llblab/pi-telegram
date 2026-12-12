---
type: Section
title: Checking the result
x-atlas-blocks:
  What the evidence shows:
    category: test
    tone: fill
  What to check in the browser:
    category: test
    tone: rail
---

### What the evidence shows

A test reads one key twice and records one call to the data store. That tells us how a repeated read behaves in this scenario. To check whether the value updates after a write, add a test with a write. To describe a running service, collect evidence from that service.

### What to check in the browser

Run `node scripts/atlas.mjs smoke ./example/index.html` on this trusted build with local Chrome or Chromium. It checks offline layout, static reading, modes and return links. It cannot tell whether the examples teach the right lesson. Try them yourself:

1. Open the HTML offline and use the menu to reach the [first section](format/index.en.md). Change the request.
2. Switch to Slides. Check that the answer stays selected and the arrow keys change sections. Switch languages and check the same choice.
3. Open a [concept](../concepts/concept.en.md), then return to this phrase through Mentions.
4. On a phone, open the menu, scroll to the last category and close it. Check that a wide table doesn't push the whole page sideways.
5. Turn off JavaScript and reload. All sections, definitions and initial examples should still be available in the default language in Linear mode.

### What automated checks can't tell you

The [compiler](../concepts/compiler.en.md) catches missing sections, broken internal links and unknown categories. The author still needs to check whether the conclusions follow from the sources, the glossary covers the key terms and the document is easy to read. Trace the reader's path from their first question to an action they can now take.
