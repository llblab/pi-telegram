/**
 * Bundled Telegram skill discovery regressions
 * Covers source/runtime path contribution and package publication metadata
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  getTelegramExtensionPackageRoot,
  registerTelegramSkillDiscovery,
  TELEGRAM_SKILLS_PATH,
} from "../lib/skills.ts";

async function readSkillReference(
  skill: string,
  reference: string,
): Promise<string> {
  return readFile(
    join(TELEGRAM_SKILLS_PATH, skill, "references", reference),
    "utf8",
  );
}

test("Local Bot API reference documents generation-stop controls on both draft methods", async () => {
  const reference = (await readFile(
    join(dirname(TELEGRAM_SKILLS_PATH), ".agents", "skills", "telegram-bot", "api.md"),
    "utf8",
  )).replace(/\r\n/g, "\n");
  const section = (name: string): string => {
    const start = reference.indexOf(`#### ${name}\n`);
    assert.ok(start >= 0, name);
    const end = reference.indexOf("\n#### ", start + 1);
    return reference.slice(start, end < 0 ? undefined : end);
  };
  const plain = section("sendMessageDraft");
  const rich = section("sendRichMessageDraft");
  for (const field of ["can\\_stop", "keep\\_on\\_stop"]) {
    const row = plain.split("\n").find((line) => line.startsWith(`| ${field} |`));
    assert.ok(row, `Missing plain-draft field: ${field}`);
    assert.ok(rich.split("\n").includes(row), `Missing or inconsistent rich-draft field: ${field}`);
  }
  assert.match(section("MessageGenerationStopped"), /draft\\_id/u);
});

test("Bundled source Skills remain focused and self-contained", async () => {
  const skillNames = [
    "telegram-bridge",
    "generative-apps",
  ];
  const sources = new Map<string, string>();
  for (const name of skillNames) {
    const source = await readFile(
      join(TELEGRAM_SKILLS_PATH, name, "SKILL.md"),
      "utf8",
    );
    sources.set(name, source);
    assert.match(source, new RegExp(`^name: ${name}$`, "m"));
    assert.match(source, /^description: .+$/m);
  }

  const bridge = sources.get("telegram-bridge") ?? "";
  assert.ok(
    bridge.trim().split(/\s+/u).length <= 1_100,
    "telegram-bridge core exceeded its progressive-disclosure budget",
  );
  assert.match(bridge, /capability, not user intent/u);
  assert.match(bridge, /Never call `telegram_message` for the current active target/u);
  assert.match(bridge, /Positional CML — default/u);
  assert.match(bridge, /JSON — only when multiline content, named fields, or escaping earns it/u);
  assert.match(bridge, /\{text\|lang\|rate\}/u);
  assert.match(bridge, /voice does not use matrix composition/u);
  assert.match(bridge, /emoji \+ space \+ text/u);
  assert.match(bridge, /\{\|prompt\}.*prompt as both visible text and queued prompt/u);
  assert.match(bridge, /click creates an ordinary user request/u);
  assert.match(bridge, /\{\|Next\|\|1\}/u);
  assert.match(bridge, /Hidden comment for footer; `telegram_button` fence for in-body rows/u);
  assert.match(bridge, /singleton JSON\/CML cell or mixed matrix/u);
  assert.doesNotMatch(bridge, /only recognized top-level comments activate|one complete action in one comment/u);
  assert.match(bridge, /Disabled controls.*no callback, queued prompt, or bound-method invocation/u);
  assert.match(
    bridge,
    /removes every assistant-authored HTML comment.*only complete recognized comments or valid button fences activate actions/su,
  );
  assert.match(
    bridge,
    /control-surfaces\.md.*must emit useful buttons/su,
  );
  assert.match(bridge, /dangerous button opens a consequence\/confirmation step/u);
  assert.match(bridge, /Serialize|serialization/u);
  assert.doesNotMatch(bridge, /telegram_buttons/u);
  assert.doesNotMatch(bridge, /telegram_button label=/u);
  assert.ok(bridge.indexOf("<!-- telegram_button [") < bridge.indexOf("<!-- telegram_button {\""));

  for (const reference of [
    "delivery-and-threads.md",
    "configuration.md",
    "diagnosis.md",
  ]) {
    assert.match(bridge, new RegExp(reference.replace(".", "\\."), "u"));
    assert.ok((await readSkillReference("telegram-bridge", reference)).length > 200);
  }


  const generatedSurface = await readSkillReference("telegram-bridge", "control-surfaces.md");
  assert.ok(
    generatedSurface.trim().split(/\s+/u).length <= 1_100,
    "Control surface reference exceeded its progressive-disclosure budget",
  );
  assert.match(generatedSurface, /Proactively use controls/u);
  assert.match(generatedSurface, /every response.*must include at least one useful button/su);
  assert.match(generatedSurface, /2–6 safe concrete actions/u);
  assert.doesNotMatch(generatedSurface, /may produce zero buttons/u);
  assert.match(generatedSurface, /ordered ragged sequence/u);
  assert.match(generatedSurface, /emoji \+ space \+ text/u);
  assert.match(generatedSurface, /emoji-free text labels are invalid/u);
  assert.match(generatedSurface, /one full-width row/u);
  assert.match(generatedSurface, /two columns only/u);
  assert.match(generatedSurface, /three through eight columns/u);
  assert.match(generatedSurface, /active transport contract/u);
  assert.match(generatedSurface, /disabled control is not an action/u);
  assert.match(generatedSurface, /at least one useful enabled action/u);
  assert.match(generatedSurface, /does not own.*transport syntax/su);
  assert.match(generatedSurface, /High-impact actions use two stages/u);
  assert.match(generatedSurface, /follow `generative-apps`/u);
  assert.doesNotMatch(generatedSurface, /telegram_button/u);
  assert.doesNotMatch(generatedSurface, /Compact Matrix Literal/u);

  const layoutReference = await readSkillReference(
    "telegram-bridge",
    "layout-and-state.md",
  );
  assert.match(layoutReference, /Never exceed eight columns/u);
  assert.match(layoutReference, /Rectangular grids require genuine spatial/u);
  assert.match(layoutReference, /repeated clicks against current state/u);
  assert.match(layoutReference, /Preserve tap-ahead/u);

  const adapterReference = await readSkillReference(
    "telegram-bridge",
    "capability-adapters.md",
  );
  assert.match(adapterReference, /visible directories, hidden directories/u);
  assert.match(adapterReference, /stable 10-entry page/u);
  assert.match(adapterReference, /Actor Runs/u);
  assert.match(adapterReference, /Never preview credential stores/u);

  const generativeApps = sources.get("generative-apps") ?? "";
  assert.match(generativeApps, /complement `telegram-bridge` prompt buttons/u);
  assert.match(generativeApps, /Standalone deterministic application/u);
  assert.match(generativeApps, /View\/controller adapter/u);
  assert.match(generativeApps, /bound method.*ordinary prompt/su);
  assert.match(generativeApps, /Compile only the stable transitions/su);
  assert.match(generativeApps, /transport-independent concept/u);
  assert.match(generativeApps, /replace: true/u);
  assert.match(generativeApps, /generic remote terminals/u);
  assert.doesNotMatch(generativeApps, /states\.jsonl|worker-isolated|transition lock/u);

  const generativeAppsDoc = await readFile(
    join(dirname(TELEGRAM_SKILLS_PATH), "docs", "generative-apps.md"),
    "utf8",
  );
  assert.match(
    generativeAppsDoc,
    /concrete Generative App runtime implemented by `pi-telegram`/u,
  );
  assert.match(generativeAppsDoc, /states\.jsonl/u);
  assert.match(generativeAppsDoc, /worker-isolated/u);
});

test("Generated filesystem reference preserves bounded structural navigation", async () => {
  const source = await readSkillReference(
    "telegram-bridge",
    "capability-adapters.md",
  );
  const lfSource = source.replaceAll("\r\n", "\n");
  for (const candidate of [lfSource, lfSource.replaceAll("\n", "\r\n")]) {
    const normalized = candidate.replaceAll("\r\n", "\n");
    const section =
      normalized.match(/## Filesystem\n([\s\S]*?)(?=\n## )/u)?.[1] ?? "";
    const rules = section.match(/^\d+\. .+$/gmu) ?? [];
    assert.equal(rules.length, 5);
    assert.match(rules[0] ?? "", /⬆️ Up.*root/u);
    assert.match(rules[1] ?? "", /⬅️ Previous.*➡️ Next/u);
    assert.match(
      rules[2] ?? "",
      /visible directories, hidden directories, visible files, then hidden files/u,
    );
    assert.match(rules[3] ?? "", /at most 10 entries/u);
    assert.match(rules[4] ?? "", /Path and Entries.*Refresh/u);
    assert.match(section, /numbered fallback/u);
  }
});

test("Bridge diagnosis distinguishes Pi commands from the agent file fallback", async () => {
  const diagnosis = await readSkillReference("telegram-bridge", "diagnosis.md");
  assert.match(diagnosis, /`\/telegram-status`/u);
  assert.match(diagnosis, /`\/telegram-status --debug`/u);
  assert.match(diagnosis, /not shell executables or agent tools/u);
  assert.match(diagnosis, /read the diagnostic files directly/u);
  assert.match(diagnosis, /state\.json.*logs\.jsonl/u);
});

test("Pi resolver preserves checkout Skills and package filters with package provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-telegram-resolver-"));
  try {
    const packageManagerModule = await import(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/package-manager.js"
    );
    const settingsModule = await import(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js"
    );
    const cwd = join(root, "cwd");
    const agentDir = join(root, "agent");
    const checkoutRoot = join(agentDir, "extensions", "pi-telegram");
    const checkoutEntry = join(checkoutRoot, "dist", "pi-telegram", "index.js");
    const checkoutSkill = join(checkoutRoot, "skills", "telegram-bridge", "SKILL.md");
    await mkdir(dirname(checkoutEntry), { recursive: true });
    await mkdir(dirname(checkoutSkill), { recursive: true });
    await mkdir(join(checkoutRoot, "dist", "skills", "telegram-bridge"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({
      name: "@llblab/pi-telegram-checkout-fixture",
      pi: {
        extensions: ["./dist/pi-telegram/index.js"],
        skills: ["./dist/skills"],
      },
    }));
    await writeFile(checkoutEntry, `export default function (pi) {
      pi.registerCommand("telegram-connect", { description: "fixture", handler: async () => {} });
    }\n`);
    await writeFile(checkoutSkill, "---\nname: telegram-bridge\ndescription: source fixture\n---\n");
    await writeFile(
      join(checkoutRoot, "dist", "skills", "telegram-bridge", "SKILL.md"),
      "---\nname: telegram-bridge\ndescription: dist fixture\n---\n",
    );
    const checkoutResolved = await new packageManagerModule.DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: settingsModule.SettingsManager.inMemory(),
    }).resolve();
    assert.equal(checkoutResolved.extensions.some(
      (entry: { path: string }) => entry.path === checkoutEntry,
    ), true);
    assert.equal(checkoutResolved.skills.some(
      (entry: { path: string }) => entry.path.startsWith(checkoutRoot),
    ), false);
    const checkoutSkillsModule = join(checkoutRoot, "dist", "lib", "skills.js");
    const info = { path: checkoutEntry, origin: "top-level", source: "auto", scope: "user" };
    const commands: Array<{ source: string; name: string; sourceInfo?: typeof info }> = [];
    const filters: string[] = [];
    let resourceHook: (() => { skillPaths: string[] } | undefined) | undefined;
    assert.equal(
      getTelegramExtensionPackageRoot(checkoutSkillsModule),
      checkoutRoot,
    );
    registerTelegramSkillDiscovery({
      getCommands: () => commands, getSettings: () => ({ skills: filters }),
      on(name: string, hook: unknown) {
        assert.equal(name, "resources_discover");
        resourceHook = hook as () => { skillPaths: string[] };
      },
    } as never, checkoutSkillsModule, { agentDir, cwd });
    assert.equal(resourceHook?.(), undefined, "A checkout path alone is insufficient");
    const owner = { source: "extension", name: "telegram-connect", sourceInfo: info };
    commands.push(owner);
    assert.deepEqual(resourceHook?.(), { skillPaths: [checkoutSkill] });
    const checkoutAtlas = join(checkoutRoot, "vendor", "semantic-atlas", "SKILL.md");
    await mkdir(dirname(checkoutAtlas), { recursive: true });
    await writeFile(checkoutAtlas, "---\nname: semantic-atlas\ndescription: offline\n---\n");
    await mkdir(join(dirname(checkoutAtlas), "scripts"));
    await writeFile(join(dirname(checkoutAtlas), "scripts", "atlas.mjs"), "");
    commands.push({ source: "prompt", name: "skill:semantic-atlas" });
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill, checkoutAtlas]);
    commands.push({ source: "skill", name: "skill:semantic-atlas" });
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill]);
    commands.pop();
    for (const override of [{ origin: "package" }, { scope: "temporary" }, { source: "local" },
      { path: checkoutSkill }, { scope: "project" }]) {
      commands[0] = { ...owner, sourceInfo: { ...info, ...override } };
      assert.equal(resourceHook?.(), undefined);
    }
    commands[0] = owner;
    commands.push({ ...owner, name: "telegram-connect:2" });
    assert.equal(resourceHook?.(), undefined, "Ambiguous owners do not authorize a checkout");
    commands.pop();
    filters.push("-/elsewhere/semantic-atlas/SKILL.md");
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill, checkoutAtlas]);
    filters.push("!**/semantic-atlas/**");
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill]);
    filters.push("+skills/semantic-atlas");
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill, checkoutAtlas]);
    filters.push("-skills/semantic-atlas");
    assert.deepEqual(resourceHook?.()?.skillPaths, [checkoutSkill]);
    process.argv.push("--no-skills");
    try { assert.equal(resourceHook?.(), undefined); } finally { process.argv.pop(); }

    // Same physical entry, different Pi provenance. Never infer raw discovery from an empty Skill list.
    const { DefaultResourceLoader, SettingsManager, createAgentSession, SessionManager } =
      await import("@earendil-works/pi-coding-agent");
    const previousHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const scenarios: [import("@earendil-works/pi-coding-agent").PackageSource[], boolean, boolean, string[]][] = [
        [[], false, false, ["semantic-atlas", "telegram-bridge"]],
        [[{ source: checkoutRoot, skills: [] }], false, false, []],
        [[{ source: checkoutRoot, skills: ["telegram-bridge"] }], false, false, ["telegram-bridge"]],
        [[checkoutRoot], true, false, []],
        [[], true, true, []],
      ];
      for (const [packages, noSkills, hostVeto, expected] of scenarios) {
        const settingsManager = SettingsManager.inMemory({ packages });
        const loader = new DefaultResourceLoader({
          cwd, agentDir, settingsManager, noSkills, noContextFiles: true,
          ...(hostVeto ? { skillsOverride: result => ({ ...result, skills: [] }) } : {}),
          extensionFactories: [pi => registerTelegramSkillDiscovery(pi, checkoutSkillsModule, { agentDir })],
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        const { session } = await createAgentSession({
          cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd), tools: [],
        });
        try {
          const errors: unknown[] = [];
          await session.bindExtensions({ onError: e => errors.push(e.error) });
          assert.deepEqual(errors, []);
          assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(), expected);
          if (expected.length === 1) assert.match(loader.getSkills().skills[0]!.description, /dist fixture/);
        } finally { await session.dispose(); }
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }

    const managedRoot = join(root, "managed", "pi-telegram");
    const managedEntry = join(managedRoot, "dist", "pi-telegram", "index.js");
    const managedSkill = join(managedRoot, "dist", "skills", "telegram-bridge", "SKILL.md");
    await mkdir(dirname(managedEntry), { recursive: true });
    await mkdir(dirname(managedSkill), { recursive: true });
    await writeFile(join(managedRoot, "package.json"), JSON.stringify({
      name: "@llblab/pi-telegram-managed-fixture",
      pi: {
        extensions: ["./dist/pi-telegram/index.js"],
        skills: ["./dist/skills"],
      },
    }));
    await writeFile(managedEntry, "export default function () {}\n");
    await writeFile(managedSkill, "---\nname: telegram-bridge\ndescription: managed fixture\n---\n");
    const managedAgentDir = join(root, "managed-agent");
    const managedResolved = await new packageManagerModule.DefaultPackageManager({
      cwd,
      agentDir: managedAgentDir,
      settingsManager: settingsModule.SettingsManager.inMemory({
        packages: [{ source: managedRoot, skills: [] }],
      }),
    }).resolve();
    const filteredSkill = managedResolved.skills.find(
      (entry: { path: string }) => entry.path === managedSkill,
    );
    assert.ok(filteredSkill);
    assert.equal(filteredSkill.enabled, false);
    assert.equal(filteredSkill.metadata.origin, "package");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi applies package filters before Atlas discovery and keeps an existing provider on reload", async () => {
  const { DefaultResourceLoader, SettingsManager, formatSkillsForPrompt, createAgentSession, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(tmpdir(), "pi-atlas-"));
  const packageRoot = dirname(TELEGRAM_SKILLS_PATH);
  const modulePath = join(packageRoot, "dist", "lib", "skills.js");
  const atlas = join(packageRoot, "vendor", "semantic-atlas", "SKILL.md");
  const global = join(root, ".agents", "skills", "semantic-atlas", "SKILL.md");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const cwd = join(root, "cwd"), agentDir = join(root, "agent");
  try {
    await mkdir(cwd);
    await mkdir(dirname(global), { recursive: true });
    for (const [filters, disabled, expected] of [
      [undefined, false, true], [[], false, false], [["!semantic-atlas"], false, false],
      [["telegram-bridge"], false, false], [["semantic-atlas"], false, true],
      [["-dist/skills/semantic-atlas/SKILL.md"], false, false], [undefined, true, false],
    ] as const) {
      const settingsManager = SettingsManager.inMemory({
        packages: [{ source: packageRoot, extensions: [], ...(filters ? { skills: [...filters] } : {}) }],
      });
      const loader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager, noSkills: disabled,
        noThemes: true, noContextFiles: true, noPromptTemplates: true,
        extensionFactories: [pi => registerTelegramSkillDiscovery(pi, modulePath, { cwd, agentDir })],
      });
      const reload = async (winner?: string) => {
        await loader.reload();
        const { session } = await createAgentSession({
          cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd), tools: [],
        });
        try {
          const errors: unknown[] = [];
          await session.bindExtensions({ onError: error => errors.push(error) });
          assert.deepEqual(errors, []);
          const { skills, diagnostics } = loader.getSkills();
          assert.deepEqual(skills.filter(s => s.name === "semantic-atlas").map(s => s.filePath), winner ? [winner] : []);
          assert.equal(diagnostics.some(d => d.type === "collision" && d.message.includes("semantic-atlas")), false);
          assert.doesNotMatch(formatSkillsForPrompt(skills), /<name>telegram-atlas<\/name>/u);
        } finally { await session.dispose(); }
      };
      await reload(expected ? atlas : undefined);
      if (!filters && !disabled) {
        await writeFile(global, "---\nname: semantic-atlas\ndescription: preferred fixture\n---\n");
        await reload(global);
        await rm(global);
        await reload(atlas);
      }
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("Bundled Atlas builds editable sources offline without global files", async () => {
  const skill = join(dirname(TELEGRAM_SKILLS_PATH), "vendor", "semantic-atlas");
  const dir = await mkdtemp(join(tmpdir(), "atlas-author-"));
  try {
    const run = (...args: string[]) => execFileSync(process.execPath, [join(skill, "scripts", "atlas.mjs"), ...args],
      { cwd: dir, timeout: 15_000, encoding: "utf8" });
    run("init", "guide", "--lang", "ru");
    run("build", "guide", "--strict");
    assert.match(await readFile(join(dir, "guide", "index.md"), "utf8"), /okf_version/);
    assert.match(await readFile(join(dir, "guide", "index.html"), "utf8"), /<html/i);
    assert.match(await readFile(join(skill, "references", "telegram-surfaces.md"), "utf8"), /editable OKF sources/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Package metadata publishes only Pi-supported compiled resources", async () => {
  const packageRoot = dirname(TELEGRAM_SKILLS_PATH);
  const manifest = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  ) as {
    files?: string[];
    pi?: { extensions?: string[]; skills?: string[]; sourceExtensions?: string[]; sourceSkills?: string[] };
  };

  assert.ok(manifest.files?.includes("skills/"));
  assert.ok(manifest.files?.includes("vendor/semantic-atlas/"));
  assert.ok(manifest.files?.includes("dist/"));
  assert.deepEqual(manifest.pi?.extensions, ["./dist/pi-telegram/index.js"]);
  assert.deepEqual(manifest.pi?.skills, ["./dist/skills"]);
  assert.equal("sourceExtensions" in (manifest.pi ?? {}), false);
  assert.equal("sourceSkills" in (manifest.pi ?? {}), false);
});
