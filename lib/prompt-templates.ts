/**
 * Pi prompt-template bridge helpers
 * Zones: pi agent prompts, telegram controls, filesystem
 * Discovers Pi prompt-template slash commands and expands them before Telegram queue dispatch
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { parsePromptFrontmatter, type PiSlashCommandInfo } from "./pi.ts";

export interface TelegramPromptTemplateCommand {
  command: string;
  description?: string;
  path: string;
}

export type TelegramPromptTemplateReader = (path: string) => string;

const TELEGRAM_BOT_COMMAND_NAME_PATTERN = /^[a-z0-9_]{1,32}$/;

// Pi may synthesize a description from private prompt text. Only explicit
// frontmatter is displayable. Inspect a bounded prefix only on menu requests.
export function telegramPromptTemplateMenuEntry(
  { command, path }: TelegramPromptTemplateCommand,
  parseFrontmatter = parsePromptFrontmatter,
) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(16384);
    let length: number;
    try {
      if (!fstatSync(fd).isFile()) return { command };
      length = readSync(fd, buffer, 0, buffer.length, 0);
    } finally {
      closeSync(fd);
    }
    const prefix = buffer.toString("utf8", 0, length);
    const match = templateHeader(prefix);
    if (!match || (length === buffer.length && match[0].length === prefix.length)) return { command };
    // Pi treats any column-zero "---" prefix as a delimiter. Indent a mapping
    // containing e.g. "---custom:" so it still reads the complete bounded header.
    const yaml = match[1]!;
    const header = /^---/m.test(yaml) ? `---\n${yaml.replace(/^(?=.)/gm, " ")}---` : match[0];
    // The host parser has no alias or warning options. Probe with disjoint
    // anchor/reference names and reject custom tags before they can log the
    // header. Literal punctuation in strings and block scalars stays literal.
    const probe = header.replace(/!!str(?=\s)|[&*!]/g, token =>
      token === "&" ? "&a" : token === "!!str" ? token : "*b");
    if (probe !== header) parseFrontmatter(probe);
    const { frontmatter: fields } = parseFrontmatter(header);
    const emoji = typeof fields?.emoji === "string" ? fields.emoji.trim() : "";
    const description = typeof fields?.description === "string"
      ? fields.description.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
    return {
      command,
      emoji: /^\p{RGI_Emoji}$/v.test(emoji) ? emoji : undefined,
      description: description || undefined,
    };
  } catch {
    return { command };
  }
}

// Only a delimiter at column zero ends YAML; indented rules can be scalar text.
function templateHeader(content: string): RegExpExecArray | null {
  // Sticky matching pins the opening marker to byte zero despite multiline anchors.
  return /\uFEFF?---[ \t]*(?:\r\n?|\n)([\s\S]*?)^---[ \t]*(?:\r\n?|\n|$)/muy.exec(content);
}

export function parsePromptTemplateArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const char of argsString) {
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === " " || char === "\t") {
      if (current) args.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) args.push(current);
  return args;
}

export function substitutePromptTemplateArgs(
  content: string,
  args: readonly string[],
): string {
  let result = content.replace(/\$(\d+)/g, (_, num: string) => {
    const index = Number.parseInt(num, 10) - 1;
    return args[index] ?? "";
  });
  result = result.replace(
    /\$\{@:(\d+)(?::(\d+))?\}/g,
    (_, startValue: string, lengthValue: string | undefined) => {
      const start = Math.max(Number.parseInt(startValue, 10) - 1, 0);
      if (lengthValue) {
        const length = Number.parseInt(lengthValue, 10);
        return args.slice(start, start + length).join(" ");
      }
      return args.slice(start).join(" ");
    },
  );
  const allArgs = args.join(" ");
  return result.replace(/\$ARGUMENTS/g, allArgs).replace(/\$@/g, allArgs);
}

function isTelegramPromptTemplateCommandName(name: string): boolean {
  return TELEGRAM_BOT_COMMAND_NAME_PATTERN.test(name);
}

export function mapPiPromptTemplateNameToTelegramCommandName(
  name: string,
): string | undefined {
  const command = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/g, "");
  return isTelegramPromptTemplateCommandName(command) ? command : undefined;
}

export interface TelegramPromptTemplateCommandGetterDeps {
  getCommands: () => readonly PiSlashCommandInfo[];
  parseFrontmatter?: typeof parsePromptFrontmatter;
  reservedCommandNames?: readonly string[];
  getReservedCommandNames?: () => readonly string[];
}

export function getTelegramPromptTemplateCommands(
  commands: readonly PiSlashCommandInfo[],
  reservedNames: ReadonlySet<string> = new Set(),
): TelegramPromptTemplateCommand[] {
  const seen = new Set<string>();
  const promptCommands: TelegramPromptTemplateCommand[] = [];
  for (const command of commands) {
    if (command.source !== "prompt") continue;
    const telegramCommand = mapPiPromptTemplateNameToTelegramCommandName(
      command.name,
    );
    if (!telegramCommand) continue;
    if (reservedNames.has(telegramCommand)) continue;
    if (seen.has(telegramCommand)) continue;
    const sourcePath = command.sourceInfo?.path;
    if (!sourcePath) continue;
    seen.add(telegramCommand);
    promptCommands.push({
      command: telegramCommand,
      description: command.description,
      path: sourcePath,
    });
  }
  return promptCommands.sort((a, b) => a.command.localeCompare(b.command));
}

export function createTelegramPromptTemplateMenuGetter(
  deps: TelegramPromptTemplateCommandGetterDeps,
) {
  return () => {
    return getTelegramPromptTemplateCommands(
      deps.getCommands(),
      new Set([
        ...(deps.reservedCommandNames ?? []),
        ...(deps.getReservedCommandNames?.() ?? []),
      ]),
    ).map(template => telegramPromptTemplateMenuEntry(template, deps.parseFrontmatter));
  };
}

export function expandTelegramPromptTemplateCommand(
  commandName: string,
  args: string,
  commands: readonly TelegramPromptTemplateCommand[],
  readTemplate: TelegramPromptTemplateReader = (path) =>
    readFileSync(path, "utf-8"),
): string | undefined {
  const command = commands.find(
    (candidate) => candidate.command === commandName,
  );
  if (!command) return undefined;
  const source = readTemplate(command.path);
  const body = source.slice(templateHeader(source)?.[0].length ?? 0);
  return substitutePromptTemplateArgs(body, parsePromptTemplateArgs(args));
}
