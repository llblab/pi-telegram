/**
 * Bundled Telegram skill discovery
 * Zones: pi agent, telegram guidance
 * Owns raw checkout discovery
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAgentDir } from "./paths.ts";
import type { ExtensionAPI, SlashCommandInfo } from "./pi.ts";

const TELEGRAM_SKILLS_MODULE_PATH = fileURLToPath(import.meta.url);

export function getTelegramExtensionPackageRoot(modulePath: string): string {
  let current = dirname(modulePath);
  while (true) {
    if (existsSync(join(current, "package.json"))) {
      const parent = dirname(current);
      if (
        basename(current) === "dist" &&
        existsSync(join(parent, "package.json"))
      ) {
        return parent;
      }
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return dirname(modulePath);
    current = parent;
  }
}

export interface TelegramRawExtensionCheckoutOptions {
  agentDir?: string;
  cwd?: string;
}

export const TELEGRAM_SKILLS_PATH = join(
  getTelegramExtensionPackageRoot(TELEGRAM_SKILLS_MODULE_PATH),
  "skills",
);

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

// A managed installation can live under extensions/ too. Only Pi's own
// auto-discovered entrypoint may supply source Skills without a manifest gate.
function isAutoCheckout(
  commands: readonly SlashCommandInfo[],
  root: string,
  options: TelegramRawExtensionCheckoutOptions,
): boolean {
  const entries = [join(root, "dist", "pi-telegram", "index.js"), join(root, "index.ts")];
  const owners = commands.filter(command =>
    command.source === "extension" && /^telegram-connect(?::\d+)?$/u.test(command.name) &&
    command.sourceInfo?.path && entries.some(entry => sameFile(command.sourceInfo.path, entry)));
  if (owners.length !== 1) return false;
  const info = owners[0]!.sourceInfo;
  if (info.origin !== "top-level" || info.source !== "auto") return false;
  const parent = dirname(root);
  return info.scope === "user"
    ? parent === resolve(options.agentDir ?? resolveAgentDir(), "extensions")
    : info.scope === "project" && parent === resolve(options.cwd ?? process.cwd(), ".pi", "extensions");
}

// Managed packages rely on static discovery. Only raw checkouts need this hook.
export function registerTelegramSkillDiscovery(
  pi: Pick<ExtensionAPI, "on" | "getCommands" | "getSettings">,
  modulePath = TELEGRAM_SKILLS_MODULE_PATH,
  options: TelegramRawExtensionCheckoutOptions = {},
): void {
  const root = getTelegramExtensionPackageRoot(modulePath);
  pi.on("resources_discover", (event) => {
    if (process.argv.some(arg => arg === "--no-skills" || arg === "-ns")) return;
    const commands = pi.getCommands();
    const loaded = (name: string) => commands.find(command =>
      command.source === "skill" && command.name === `skill:${name}`);
    if (!isAutoCheckout(commands, root, { ...options, cwd: options.cwd ?? event.cwd })) return;
    const skillPaths: string[] = [];
    const filters = pi.getSettings().skills ?? [];
    const excluded = (name: string, file: string) => {
      const paths = [name, `${name}/SKILL.md`, `skills/${name}`, `skills/${name}/SKILL.md`, dirname(file), file]
        .map(path => path.replaceAll("\\", "/"));
      let blocked = false, included = false;
      for (const pattern of filters) {
        const rule = pattern.slice(1).replaceAll("\\", "/").replace(/^\.\//u, "");
        if (pattern.startsWith("-") && paths.includes(rule)) return true;
        if (pattern.startsWith("+") && paths.includes(rule)) included = true;
        if (pattern.startsWith("!") && paths.some(path => matchesGlob(path, rule))) blocked = true;
      }
      return blocked && !included;
    };
    for (const name of ["telegram-bridge", "generative-apps"]) {
      const file = join(root, "skills", name, "SKILL.md");
      if (!loaded(name) && existsSync(file) && !excluded(name, file)) skillPaths.push(file);
    }
    if (skillPaths.length) return { skillPaths };
  });
}
