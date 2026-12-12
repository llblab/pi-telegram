/**
 * Regression tests for Telegram prompt-template bridge helpers
 * Covers Pi prompt-template discovery filtering and command expansion
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createTelegramPromptTemplateMenuGetter,
  expandTelegramPromptTemplateCommand,
  getTelegramPromptTemplateCommands,
  mapPiPromptTemplateNameToTelegramCommandName,
  telegramPromptTemplateMenuEntry,
  parsePromptTemplateArgs,
  substitutePromptTemplateArgs,
} from "../lib/prompt-templates.ts";
import { buildTelegramSlashCatalogueHtml, buildTelegramAppMenuHtml, TELEGRAM_RESERVED_COMMAND_NAMES } from "../lib/commands.ts";
import type { PiSlashCommandInfo } from "../lib/pi.ts";

test("Both menus rank explicit metadata without exposing Pi's first-line fallback", t => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-menu-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = Object.entries({
    alpha: "Private instructions", beta: "---\nemoji: 🌱\n---\nPrivate",
    delta: "\uFEFF---\ndescription: |\n  Fix <x>\n  ---\n  & more\n---\nPrivate",
    zeta: "---\r\nemoji: 👩‍💻\r\ndescription: Review\r\n---\r\nPrivate",
    broken: "---\ndescription: [\n---\nPrivate", missing: "",
  }).map(([command, body]) => {
    const path = join(dir, command + ".md");
    if (body) writeFileSync(path, body);
    return telegramPromptTemplateMenuEntry({ command, path, description: "Private" });
  });
  for (const html of [buildTelegramAppMenuHtml("Status", rows), buildTelegramSlashCatalogueHtml({ promptTemplates: rows })]) {
    assert.ok(html.includes("👩‍💻 /zeta — Review\n🧩 /delta — Fix &lt;x&gt; --- &amp; more\n🌱 /beta\n🧩 /alpha\n🧩 /broken\n🧩 /missing"));
    assert.doesNotMatch(html, /Private/);
  }
  const large = buildTelegramAppMenuHtml("Status", Array(200).fill(rows[2]));
  assert.ok(large.length <= 3800 && large.endsWith("Status"));
});

function createCommand(
  name: string,
  source: PiSlashCommandInfo["source"],
  description?: string,
): PiSlashCommandInfo {
  return {
    name,
    description,
    source,
    sourceInfo: {
      path: `/prompts/${name}.md`,
      source: "local",
      scope: "project",
      origin: "top-level",
    },
  };
}

test("Prompt-template helpers expose valid Telegram command templates", () => {
  const commands = getTelegramPromptTemplateCommands(
    [
      createCommand("review", "prompt", "Review changes"),
      createCommand("fix-tests", "prompt", "Fix failing tests"),
      createCommand("status", "prompt", "Reserved hidden command"),
      createCommand("start", "prompt", "Reserved visible command"),
      createCommand("skill", "skill", "Not a prompt"),
      createCommand("review", "prompt", "Duplicate"),
    ],
    new Set(TELEGRAM_RESERVED_COMMAND_NAMES),
  );
  assert.deepEqual(commands, [
    {
      command: "fix_tests",
      description: "Fix failing tests",
      path: "/prompts/fix-tests.md",
    },
    {
      command: "review",
      description: "Review changes",
      path: "/prompts/review.md",
    },
  ]);
});

test("Prompt-template helpers skip commands without source paths", () => {
  const commandWithoutSourcePath = {
    name: "review",
    description: "Review changes",
    source: "prompt",
  } as PiSlashCommandInfo;
  const commands = getTelegramPromptTemplateCommands(
    [commandWithoutSourcePath],
    new Set(TELEGRAM_RESERVED_COMMAND_NAMES),
  );
  assert.deepEqual(commands, []);
});

test("Prompt-template helpers map pi template names to Telegram commands", () => {
  assert.equal(
    mapPiPromptTemplateNameToTelegramCommandName("fix-tests"),
    "fix_tests",
  );
  assert.equal(
    mapPiPromptTemplateNameToTelegramCommandName("Review PR"),
    "review_pr",
  );
  assert.equal(mapPiPromptTemplateNameToTelegramCommandName("---"), undefined);
});

test("Prompt-template command getter hides extension command conflicts", () => {
  const getCommands = () => [
    createCommand("review", "prompt", "Review changes"),
    createCommand("start", "prompt", "Conflicts with built-in"),
    createCommand("status", "prompt", "Conflicts with hidden shortcut"),
  ];
  const getPromptTemplateCommands = createTelegramPromptTemplateMenuGetter({
    getCommands,
    reservedCommandNames: TELEGRAM_RESERVED_COMMAND_NAMES,
  });
  assert.deepEqual(
    getPromptTemplateCommands().map((command) => command.command),
    ["review"],
  );
});

test("Prompt-template helpers parse and substitute arguments like pi templates", () => {
  const args = parsePromptTemplateArgs("one 'two words' \"three words\"");
  assert.deepEqual(args, ["one", "two words", "three words"]);
  assert.equal(
    substitutePromptTemplateArgs(
      "$1 | $2 | $@ | $ARGUMENTS | ${@:2} | ${@:2:1}",
      args,
    ),
    "one | two words | one two words three words | one two words three words | two words three words | two words",
  );
});

test("Prompt-template helpers expand command content from template files", () => {
  const expanded = expandTelegramPromptTemplateCommand(
    "review",
    "staged changes",
    [{ command: "review", description: "Review", path: "/prompts/review.md" }],
    () => "---\ndescription: Review\n---\nReview $@",
  );
  assert.equal(expanded, "Review staged changes");
  const template = [{ command: "review", path: "fixture.md" }];
  for (const header of ["\uFEFF---\r\ndescription: Review\r\n---\r\n", "---\ndescription: |\n  Before\n  ---\n  After\n---\n"]) {
    assert.equal(expandTelegramPromptTemplateCommand("review", "now", template, () => header + "Review $@"), "Review now");
  }
  const literal = "Intro\n---\nNotes\n---\n";
  assert.equal(expandTelegramPromptTemplateCommand("review", "", template, () => literal), literal);
  assert.equal(
    expandTelegramPromptTemplateCommand("missing", "", [], () => "unused"),
    undefined,
  );
});
