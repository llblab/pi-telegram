---
name: command-templates
description: Author, adapt, implement or review shell-free command templates for local automation, including placeholders, pipes, parallel steps, retry and recovery. Not ordinary shell commands or background process management.
---

# Command Templates

Read [the execution standard](references/standard.md) before changing a template, its interpreter or a host adapter. Inspect the host schema and examples separately: identify available placeholders, defaults, input bytes, expected result and fallback. Never assume the host implements every optional node.

1. Draw the data path from input to the selected output. Start with one executable and arguments. Add sequential steps for dependent transformations; parallelize only independent work. Keep host selectors, imports and asynchronous lifetimes outside the template.
2. Trace expansion to actual argument boundaries. Check missing and defaulted values, spaces, quotes, empty strings and literal shell metacharacters. A substituted value must not become executable syntax.
3. For each failing step, identify what continues, which result wins and whether the caller falls back. Retry only repeatable effects. Check original input on retry, cleanup ordering, cleanup failure and the exhausted budget.
4. Validate with harmless fixtures that record argv, stdin, exit and output. For documentation-only work, trace examples against the consumer instead of executing them. Report unsupported features and unverified effects; an example is never permission to run it.

Keep host-specific policy in the adopting project. Copy this directory as a unit; compare later variants by observable execution behavior.
