# Choose a visual by the relationship

State the point first. Put the visual next to the claim it supports. Prefer one primary view. Add another only when it reveals a different relationship needed for a decision.

| Question | Useful form | Preserve |
| --- | --- | --- |
| What changed? | Narrow diff | Owner, ordering and the decisive before/after lines |
| Which branch runs? | Pseudocode or state diagram | Guards, failures and the stopping condition |
| Who calls whom? | Call tree or sequence | Direction, boundaries and asynchronous returns |
| Where does logic live? | File or component tree | Ownership, data flow and state |
| How do options differ? | Comparison table | Common criteria, units and unknown values |
| What happens if an input changes? | Worked example or focused interactive HTML | Defaults, allowed range, formula and uncertainty |

## Examples of useful compression

Label a schematic diff as illustrative. Use actual changed lines when presenting a real patch.

```diff
 read(key)
+  if cache.has(key)
+    return cache.get(key)
-  return store.read(key)
+  value = store.read(key)
+  cache.set(key, value)
+  return value
```

This change explains repeated reads. It says nothing about invalidation on writes. Show the write path if freshness is the real question.

Use indentation for execution. Mark conditional calls explicitly to avoid implying every child always runs.

```text
read(key)
  cache.has(key)
  hit → cache.get(key)
  miss
    store.read(key)
    cache.set(key, value)
```

For ownership, keep file paths and exported symbols only where the reader needs them. Preserve literal code when a copyable result matters.

```text
src/
├─ cache.ts
│  └─ Lookup and invalidation
└─ store.ts
   └─ Persistent reads and writes
```

Use supported Mermaid for a branching or multi-party process when the layout helps. On narrow or text-only surfaces use the short sequence above. Avoid diagrams that merely restate a two-step sentence.

For UI work, show the smallest component boundary carrying the state. If the question is visual or spatial, render the actual view with real labels and verify at phone and desktop widths. Keep screenshots, mockups and observed behavior distinguishable.
