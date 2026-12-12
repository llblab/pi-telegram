# Repository Wiki → GitHub Pages

Use this route only for a repository Wiki or a Pages handoff. One directory is the knowledge source. The build always reads its local Markdown at the checked-out revision. The HTML in the same folder and the deployed HTML are projections, not independent places to edit. No network, GitHub credentials or deployment are needed to build or preview.

## 1. Choose the source and destination independently

From the repository root, with the skill checked into the same repository:

```sh
atlas() { node .agents/skills/semantic-atlas/scripts/atlas.mjs "$@"; }
WIKI=packages/app/wiki
# Only if creating a new project:
atlas init "$WIKI" --title "App handbook"
# Replace the starter copy. See: atlas help author
atlas build "$WIKI" --strict
atlas smoke "$WIKI/index.html"
```

For a single project use `WIKI=wiki`. Respect exact path spelling and case. A different skill directory also works: change the function above. Do not initialize over existing documents. For an existing Wiki, inspect it and revise sources, not generated HTML. For a request for both projections, keep `index.md`, the linked Markdown, local resources and the generated `index.html` together in source control. Include a short link to the public site in the project's README once its URL is verified.

### Optional canonical Markdown source

Declare this in the YAML frontmatter of the root `index.md`, alongside `okf_version`, not inside the legend:

```yaml
x-atlas-source:
  repo: owner/project
  ref: main
  folder: packages/app/wiki
```

The root declaration applies to all languages unless an edition index supplies its own complete declaration. Use the actual GitHub repository, revision and **repository-relative Wiki directory** (omit `folder` for the repository root). Prefer a stable branch for maintained docs or a known commit for a snapshot. Do not guess links to unpublished material. A private repository name, path or branch is disclosed to readers when included. Omit the declaration if that is inappropriate.

The compiler derives a localized Markdown link for each edition, section and term from its real file path. `atlas inspect "$WIKI" --json` exposes the mapping and sources of mentions. Links are optional navigation, never remote includes. They neither select the deployment branch nor prove that a factual claim is true. Keep evidence, dates and qualifications in the narrative. Relative local inputs stay inside the Wiki. For a monorepo, gather permitted evidence from sibling packages during authoring; never publish the working tree or grant the compiler arbitrary filesystem access.

## 2. Stage and inspect before publishing

```sh
atlas pages "$WIKI" --mount app -o ../atlas-preview
atlas smoke ../atlas-preview/app/index.html
atlas workflow "$WIKI" --mount app
```

Use a new staging directory outside the repository. Omit `--mount app` on **both** commands to publish the site root. The mount is a path inside the Pages branch, not the repository name or the Wiki source path. For example, `packages/app/wiki` → `app/index.html` → `https://owner.github.io/project/app/`. A user/organization site or custom domain has a different base URL. Use a distinct mount per Wiki. Repo and mount paths in generated workflows use letters, digits, dot, space, underscore and hyphen; no traversal or glob syntax.

`pages` rebuilds strictly and compares any saved index.html byte for byte. If stale, review changes and regenerate with `build`. A Markdown-only checkout also works. The fresh output contains exactly `.nojekyll` and the selected `index.html`. Never use `cp -r wiki` for deployment. Linked downloads, images, both translations and trusted widget code are **embedded in the HTML**: review them for publication, even in a private source repo. Do not rely on filename filtering to sanitize content.

## 3. Prepare the workflow locally

```sh
atlas workflow "$WIKI" --mount app --write
```

Preview without `--write` first. The command infers the Git root, Wiki and vendored skill path. It creates a new file under `.github/workflows/` and refuses to replace one. When upgrading, compare the preview with the existing job and edit intentionally. The generated filename is stable per destination. Do not assign multiple owners to one destination. Track the skill including its parsers and licenses, the Wiki and the reviewed workflow. The CLI never commits, pushes, calls GitHub or changes repository settings.

## 4. Enable branch publishing only with operator approval

1. Inspect any existing Pages source, protection rules, domain, serving branch and publisher. This recipe owns static sites under `gh-pages` at `/ (root)`, **not** a Jekyll build or the alternative Actions-artifact deployment mode. Adding `.nojekyll` affects the entire branch. Do not adopt an unrelated or Jekyll site without a migration decision.
2. The operator configures a repository Actions secret named `ATLAS_PAGES_TOKEN` for a dedicated authorized publisher with contents read/write access to this repository and permission to update `gh-pages`. Follow the repository's least-privilege and branch rules. Never put its value in the Wiki, workflow text, logs or chat. **GitHub documents that pushes made with the default GITHUB_TOKEN do not trigger branch-based Pages builds.** Do not silently substitute that token. If credentials or approvals are missing, stop at local preparation.
3. After explicit authorization, integrate through the repository's normal route. The workflow runs on relevant changes on the default branch or manual dispatch there. It strictly rebuilds in a read-only checkout. The publication step uses a separate checkout and Git index. The first run can create `gh-pages` with no source history. Later commits are fast-forwards retaining other sites, CNAME and unrelated files. No force or branch deletion. A non-Atlas destination is refused. A matching existing generated file is considered owned by that mount. An unchanged build produces no commit. Runs share a branch-wide queue. If an external writer races a push, inspect and rerun the latest default-branch revision; do not force. Do not rerun an obsolete revision.
4. Once the branch exists, select **Settings → Pages → Deploy from a branch → gh-pages → / (root)** and save. No separate GitHub Pages site is created for each package. Use a root Wiki or an existing landing page to link subpaths.
5. Verify the workflow run, source commit, target branch paths and actual Pages build separately. Open the published URL including the mount, compare the served document with the reviewed projection, follow Markdown links and check language, navigation and widgets. A green branch push alone is not deployment evidence. Roll back via a reviewed source change and rebuild, not a branch reset.

[GitHub: publishing sources and trigger restrictions](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site) · [GitHub: workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
