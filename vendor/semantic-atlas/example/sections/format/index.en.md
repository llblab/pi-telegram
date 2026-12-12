# Choosing a format

Semantic Atlas helps an agent choose how to explain something. Try four requests about caching and see how the answer changes.

[Compare response formats](route.en.html)

### What the reader gets

Suppose a test reads the same key twice. Before the change, both reads called the data store. After the change, only one did. A short chat reply can explain the result:

> The second read uses the cached value. In this test, two reads made one call to the data store. The test doesn't tell us what happens if someone writes a new value between reads.

An interactive model lets the reader change the number of requests. A full guide can also explain what counts as a fresh entry and when to invalidate it. The test supports the same conclusion in all three formats.

### How to ask

Name the reader and what they need to understand or decide. Specify the [depth](depth.en.md) if the level of detail matters. “Show me a semantic atlas” requests a [full atlas](../../concepts/atlas.en.md) even for a short overview. “Markdown only” keeps the answer in text.
