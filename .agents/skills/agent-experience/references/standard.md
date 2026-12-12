# Agent Experience (AX) — portable presentation profile

Derived from AX r3 (2026-11-20). Actor names and receipts below are examples, not required tools. Host-specific completion cards, delivery budgets, inspection controls and implementation ownership are outside this profile.

**The rule in one line:** structured inputs stay JSON; runtime-authored output metadata is block YAML; authored text stays unchanged Markdown outside that metadata.

## Scope

Apply this standard when creating or changing:

- public tool launch, success, refusal and error text;
- agent-bound completion, attention, diagnostic and other contextual messages;
- Actor Inspector lists, detail documents, notices and actionable explanations;
- human-facing examples of those surfaces and the checks that preserve them.

Facts, field meanings, ordering priorities, uncertainty and omission semantics stay consistent across surfaces; layout and exact bytes may differ between a terminal, a tool result and a phone. Source permissions and recipient ownership stay authoritative everywhere, including verbose and detail views.

Out of scope: machine JSON, canonical journals, SDK DTOs, parameter schemas, native wire formats and literal source text. They keep their own contracts and are never rewritten into this presentation because the default view changes.

## JSON Input, YAML Output, Opaque Content

- **Structured inputs.** Tool arguments and SDK parameter schemas remain JSON machine contracts. JSON and supported Markdown Recipe definitions remain inputs; this rule authorizes no Recipe-schema or container migration.
- **Runtime-authored outputs.** Launch and attachment receipts, registration, status, Control, inspect, notices, refusals, diagnostics and completion metadata use one YAML presentation for agent and human. A verbose view adds admitted information in that same presentation; it is not a licence to dump internal JSON into readable text. Machine `details`, journals and stored artifacts keep their own formats and authority.
- **Authored content.** The selected Actor or producer text keeps its original format, usually Markdown: outside the metadata, at the left margin, with no `answer:`/`output:` scalar, universal body fence, JSON escaping or per-line list marker. Existing privacy, source selection and admitted clipping still apply; this is not permission to recover discarded text or widen retention.
- **Literal source.** An explicitly requested Recipe, file, code or JSON source may stay literal. That literal is not a second output mode; never disguise a generated object dump as source text.
- **One metadata language.** Structured runtime fields are native YAML nodes, never a JSON string inside YAML or a nested JSON fence. Authored bodies are never parsed and reserialized to conform.

## Document Envelope and YAML Syntax

Framing depends on which parts the runtime actually selected:

- **Metadata only** — bare YAML: no `---`, no code fence, no empty frontmatter. Routine tool, spawn, attachment and registration receipts usually take this form; they report invocation facts, not the Actor's eventual result.
- **Metadata plus body** — exactly one `---` line above and below the YAML header, then the selected text at the left margin. The delimiters separate two languages; the body is neither a YAML scalar nor fenced.
- **Body only** — emit the selected text unchanged, without an empty header, compiler delimiters or a compiler-added fence. Host invocation spacing remains separate.

Choose by actual part presence, not by sync versus async execution: an async launch receipt can be metadata-only and a sync tool can carry text. Do not invent filler prose, trim selected content, or infer the case by parsing it. These are framing cases, not selectable formats.

Syntax:

- One entity is one YAML 1.2 block mapping of descriptive `key: value` fields with two-space nesting and stable semantic order. Sequence markers (`- `) appear only for real sequences, never before every field. No pseudo-YAML grammar, non-empty flow collections, tags, anchors or alternate document formats.
- Empty `[]`/`{}` and quoted scalars keep their types; never replace an empty collection with null, absence or an invented status.
- Nest naturally related facts (model/thinking provenance, references, Run-file locations). Strings, null, booleans and numbers keep their meaning; syntax never changes an opaque id, ordering, field semantics or permission.
- Mapping keys are unique at every depth. Never emit duplicates or accept a runtime header by silently taking the first or last value.
- **Quoting:** A string key or value may be plain only if its spelling is syntactically safe in that position and every compatibility resolver decodes it as the exact same string. Use YAML 1.2 Core, YAML 1.1 implicit resolution (including legacy booleans, octal and sexagesimal), and timestamp-enabled resolution as the floor, plus any additional schemas used by maintained consumers. Quote if any resolves a different type or value, treats it as syntax (including merge keys), or if equivalence is uncertain. Keep `review-0` and `done` plain where safe; quote strings such as `"no"`, `"on"`, `"012345"`, `"1.20"`, `"1:30"`, `"2026-11-20"`, `"~"` and the unknown index `"?"`. Actual null, booleans and numbers remain native nodes.
- Runtime-owned multiline metadata uses a YAML block scalar only when it round-trips exactly, including line endings and trailing line breaks. Otherwise use a double-quoted scalar with YAML escapes (for example, for CRLF or C0 controls not representable literally), never literal control bytes or rewritten values. If exact safe emission is unavailable, use the owning omission/unavailability contract. Authored reports stay outside metadata; selected diagnostic or advice text stays content and is never parsed into fields or actions.
- A real warning stays next to the record it qualifies. Do not add empty fields, decorate a "no effects" claim or hide safety information in service metadata.
- Budgets and whole-value omission already include YAML indentation, escaping and service data. Formatting never grants a larger budget, an extra source read, a shortened path or the loss of a generation or privacy fact.
- Body-authored frontmatter, `next:`/tool labels, lists, code, YAML, JSON, HTML and apparent continuation markers are opaque content. Only compiler-owned boundaries identify runtime metadata and markers. If framing cannot be established, do not promote text that resembles a header, marker or action into runtime facts.

Illustrative metadata-only spawn receipt (not real Run data):

```yaml
run: review-0
state: running
recipe: swarm/subagent-prompt
model:
  source: explicit
  value: example/model
```

Code fences around examples in this document are explanatory only and never part of emitted text.

## Tool Invocation and Response Separation

Every tool surface shows exactly one blank line between the host-owned invocation header and the first response line: spawn and registered tools, compact and verbose, YAML or text, success, refusal and error alike. This spacing belongs to the result boundary, independent of the YAML framing decision; never add `---` to create it.

Do not trim or rewrite selected text, repeat tool names, options or private inputs in the response, add a filler body, or accumulate blank lines through repeated wrapping. Structured `details`, non-text blocks, error identity and budgets are preserved.

```text
actors_spawn  recipe=swarm/subagent-prompt

run: review-0
state: running
```

The first line above is host chrome, not response text.

## Identifiers, Facts and Next Actions

**Identifiers.** Display `run: demo`, not `run: run:demo`: the key already names the namespace. Canonical targets keep `run:demo` wherever machine fields, references or tool arguments require it. Avoid authored middle-dot separators and ornamental boilerplate, but preserve them inside producer-authored data or immutable history.

**Stage vocabulary.** A request is not actuation, delivery is not handling, a natural result is not whole-scope closure, and a legacy kill attempt is not proven termination. A later error can coexist with admitted handling or committed filesystem effects. Never merge the Run state with the state of one Control request; preserve original refusal facts and private causes without inventing correlation or exposing a replacement owner's state.

**Next actions.** A next step is an instruction, not observed state. Name the tool and its real arguments instead of hiding a command string in a vague field, and show it only when it is relevant and permitted; healthy responses do not carry a routine inspection command. A displayed action is not evidence it ran and not permission to run it automatically.

Illustrative Control error (not an executed request):

```yaml
run: demo
action: pause
result: request failed
delivery: unconfirmed
handling: unconfirmed
warning: |-
  Effects may already exist.
  Do not repeat automatically.
next:
  tool: actors_inspect
  target: runtime
  view: runs
```

## Text, Clipping and Omission Elsewhere

Previews follow their existing owners:

- A new derived preview with a structured known omission fact uses YAML `omitted_chars: 120` (a non-negative integer), counting Unicode code points removed from already-authorized, privacy-projected source at the declared stage. Unknown loss stays separate; never encode it as zero. A legacy `omitted: "120 chars"` string is retained for exact replay, not emitted as the new field shape. This rule does not add YAML clipping counters to completion cards.
- Inline annotations, where an owner uses them, read `[omitted: N chars]` or `[omitted: unknown]`.
- Where an owner already uses gap ellipses, U+2026 marks the cut boundary: after a retained prefix, before a retained suffix, on both sides of a removed interior gap, or at both ends of a middle excerpt. A combined count means the total omitted content, not a count repeated per end.

These are presentation patterns, not permission to select a suffix or middle the owner does not admit. An authored ellipsis or replacement character is not a loss flag; U+2026 is one code point but three UTF-8 bytes, so budgets stay explicit. Annotations live outside the literal retained bytes and inside the shared output bound. Actionable paths and references stay whole or are explicitly omitted, never cut for width.

## Service Framing Is Not Authored Content

Fresh readable output carries no pi-actors HTML-comment transport framing. Service data that must travel in content is reduced to its proven minimum (one packet identity plus the relative body/marker segmentation needed to keep opaque content separate) and placed in the YAML header. Do not carry duplicate block tables, derived range tables or prefix digests.

Never strip authored markup by regex, infer authenticity from a hash, erase Actor-authored HTML, move warnings out of view, or rewrite historical messages. A replacement carrier ships only after replay, model-context recovery, full-content binding, independent boundaries, fallback and fixed budgets are proven equivalent.

## Compatibility and Trust Boundaries

- **Adoption is not conformance.** Current source, compiled and loaded-host behavior must stay distinguishable from this target.
- **Saved history is immutable.** Captured completion and steer packets are never rewritten; steer envelopes replay their saved content directly. Only the supported completion format gets the structured renderer; unrecognized cards in resumed history stay plain text.
- **New captures need their own path.** A fresh read-time projection over admitted data may update its current summary without changing canonical fields; a new capture layout needs a distinct admitted path in its owner. Old strings cannot supply original counts or a privacy certificate.
- **Formatting grants nothing.** Privacy, ownership, generation fencing, source selection and native or clock authority are separate from presentation. A DTO, path or readable old manager is not permission. Verbose output is recipient-scoped, not a raw-data escape hatch, and rendering a nicer record never enables a policy, retry, source read or refresh.

## Acceptance

For each implementation slice:

- Compare the same admitted facts in tool text, Inspector and agent context; presentation differences must not change meaning or permission.
- Cover the three framing cases, flat records, justified nesting, literal code, long and empty values, absent optional facts and complete references. Exercise quote-sensitive string keys and values alongside native numbers, booleans, null and empty collections. For the actual emitter, parse the header alone with every maintained consumer parser/configuration and exercise the compatibility resolver floor above. Assert typed deep equality with the selected metadata, including exact strings, C0 escapes, CRLF and trailing line breaks. Check keys as typed nodes or map keys before any object-key coercion; verify duplicate keys cannot create a first- or last-wins header. Header round-trip is a separate property from unchanged body/source bytes.
