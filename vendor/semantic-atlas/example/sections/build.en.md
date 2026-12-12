---
type: Section
title: Building from scratch
x-atlas-blocks:
  What to share: action
---

Use Node.js 22 or later. Run these commands from the skill directory. The package includes the parsers, so you can build offline.

### 1. Start a new project

```sh
node scripts/atlas.mjs init ./guide --lang en --title "Caching"
```

This creates three starter files. Replace the text in `index.md`, `overview/index.en.md` and `overview/core.en.md`. The project uses the shared theme without copying this guide's text or [widgets](../concepts/widget.en.md). The command leaves an existing nonempty directory untouched.

### 2. Check and build

```sh
node scripts/atlas.mjs build ./guide --strict -o ./guide.html
```

`build` includes all checks. Use `check` instead for a dry run. With `--strict`, even an unused category or a term with no mentions stops the build. Add `--json` for machine-readable results.

### 3. Find the right file

```sh
node scripts/atlas.mjs inspect ./example --find shell --json
node scripts/atlas.mjs inspect ./example --suggest
```

Look up a term by ID to see its source, relations and return anchors. Suggestions point to possible missing links. Confirm the meaning in context before linking. If a build fails, add `--json` for the diagnostic code and repair hint.

### 4. Rebuild this example

```sh
node scripts/atlas.mjs build ./example
```

Without `-o`, the [compiler](../concepts/compiler.en.md) writes `index.html` to the project directory. Open `example/index.html` in a browser. Use EN or RU in the header to switch languages.

### 5. Keep Markdown and publish just the site

Use `packages/app/wiki/` for the editable project and its generated `index.html`. Set `x-atlas-source` once in the root Markdown frontmatter when readers should be able to open the corresponding files on GitHub:

```yaml
x-atlas-source:
  repo: owner/project
  ref: main
  folder: packages/app/wiki
```

From the repository root, with the skill checked in under `.agents/skills/`:

```sh
node .agents/skills/semantic-atlas/scripts/atlas.mjs build packages/app/wiki --strict
node .agents/skills/semantic-atlas/scripts/atlas.mjs pages packages/app/wiki --mount app -o ../site-preview
node .agents/skills/semantic-atlas/scripts/atlas.mjs workflow packages/app/wiki --mount app
```

The last command previews the workflow. Review it before adding `--write`. A separate authorized publisher updates `app/index.html` on `gh-pages`; configure Pages to serve that branch at its root. The site needs no source files to run. Check the [deployment steps](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site) and the bundled `references/github-pages.md` before enabling publication.

### What to share

Readers need just one HTML file. For future edits, keep the original [OKF project](../concepts/okf.en.md) and the skill version alongside it. The next build will overwrite any changes made directly to the generated HTML.
