/**
 * Telegram outbound surface helpers
 * Zones: telegram outbound, command templates, voice delivery
 * Owns configured outbound handler execution, text transforms, public assistant-output reply composition and mutation fencing, voice-file generation/delivery, runtime-event bridge, and compatibility re-exports; assistant markup parsing lives in outbound-markup and button callback actions live in outbound-buttons
 */

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { TelegramAssistantSegmentEvent } from "./activity.ts";
import {
  planTelegramButtonReply,
  type TelegramButtonActionStore,
  type TelegramOutboundButtonAction,
  type TelegramOutboundButtonBinding,
  type TelegramOutboundButtonMarkup,
} from "./outbound-buttons.ts";
import {
  planTelegramVoiceReply,
  stripTelegramCommentMarkupForDelivery,
  type TelegramVoiceReplyItem,
} from "./outbound-markup.ts";
import { createTelegramVoiceReplySender as createTelegramVoiceReplySenderWithPorts } from "./outbound-voice.ts";
import { resolveTelegramAttachmentsDir } from "./paths.ts";
import type { TelegramPreparedPreviewDelivery } from "./preview.ts";
import * as Replies from "./replies.ts";
import type { TelegramTarget } from "./target.ts";
import type {
  TelegramEditMessageTextBody,
  TelegramInternalDirectOversizeNoticeIntent,
  TelegramSendMessageBody,
  TelegramSendRichMessageBody,
  TelegramSentMessage,
} from "./telegram-api.ts";
import {
  assertTelegramApiCallAuthority,
  isTelegramApiCommitUnknownError,
} from "./telegram-api.ts";

const OUTBOUND_HANDLER_REGISTRY_KEY = "__piTelegramOutboundHandlers__";
const VOICE_EVENT_RECORDER_KEY = "__piTelegramVoiceEventRecorder__";

import {
  buildCommandTemplateInvocation,
  createCommandTemplateRecovery,
  getCommandTemplateCompositionSteps,
  shouldRunCommandTemplateConfig,
  getCommandTemplateConfiguredTimeout,
  getCommandTemplateStepTimeout,
  resolveCommandTemplateNumericField,
  type CommandTemplateObjectConfig,
} from "./command-templates.ts";
const DEFAULT_VOICE_TIMEOUT_MS = 120_000;

// --- Types ---

/**
 * Record a runtime event that appears in `/telegram-status`.
 * Voice synthesis provider extensions can call this to surface diagnostics
 * alongside pi-telegram's own events. Events are silently dropped
 * when pi-telegram is not loaded.
 */
export type TelegramRuntimeEventRecorder = (
  category: string,
  error: unknown,
  details?: Record<string, unknown>,
) => void;

export function bindTelegramRuntimeEventRecorder(
  recorder: TelegramRuntimeEventRecorder,
): void {
  (globalThis as Record<string, unknown>)[VOICE_EVENT_RECORDER_KEY] = recorder;
}

export function recordTelegramRuntimeEvent(
  category: string,
  error: unknown,
  details?: Record<string, unknown>,
): void {
  const recorder = (globalThis as Record<string, unknown>)[
    VOICE_EVENT_RECORDER_KEY
  ];
  if (typeof recorder === "function") {
    (recorder as TelegramRuntimeEventRecorder)(category, error, details);
  }
}

export type TelegramOutboundCommandTemplateConfig =
  string | CommandTemplateObjectConfig;
export interface TelegramOutboundHandlerConfig extends CommandTemplateObjectConfig {
  type?: string;
  match?: string | string[];
  output?: string;
  timeout?: number | string;
}

export interface TelegramVoiceExecOptions {
  cwd?: string;
  timeout?: number;
  signal?: AbortSignal;
  stdin?: string;
  retry?: number;
  recover?: () => Promise<void>;
}

export interface TelegramVoiceExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

export interface TelegramVoiceReplyTurnView {
  chatId: number;
  replyToMessageId: number;
  target?: TelegramTarget;
}

export interface TelegramVoiceReplySenderDeps {
  execCommand: (
    command: string,
    args: string[],
    options?: TelegramVoiceExecOptions,
  ) => Promise<TelegramVoiceExecResult>;
  sendMultipart: (
    method: string,
    fields: Record<string, string>,
    fileField: string,
    filePath: string,
    fileName: string,
  ) => Promise<unknown>;
  sendTextReply?: (
    chatId: number,
    replyToMessageId: number | undefined,
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<unknown>;
  sendChatAction?: (chatId: number, action: string) => Promise<unknown>;
  sendRecordVoiceAction?: (chatId: number) => Promise<unknown>;
  isDeliveryActive?: () => boolean;
  getHandlers?: () => TelegramOutboundHandlerConfig[] | undefined;
  cwd?: string;
  tempDir?: string;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

// --- Programmatic Outbound Handler Registry ---

export type TelegramOutboundProgrammaticHandler = (
  text: string,
  options?: { lang?: string; rate?: string },
) => Promise<string>;

export interface TelegramOutboundHandlerRegistry {
  handlers: Map<string, TelegramOutboundProgrammaticHandler[]>;
}

// --- Programmatic Outbound Handler Registry Runtime ---

function getOrCreateOutboundHandlerRegistry(): TelegramOutboundHandlerRegistry {
  const existing = (globalThis as Record<string, unknown>)[
    OUTBOUND_HANDLER_REGISTRY_KEY
  ];
  if (
    existing &&
    typeof existing === "object" &&
    existing !== null &&
    "handlers" in existing &&
    existing.handlers instanceof Map
  ) {
    return existing as TelegramOutboundHandlerRegistry;
  }
  const registry: TelegramOutboundHandlerRegistry = {
    handlers: new Map(),
  };
  (globalThis as Record<string, unknown>)[OUTBOUND_HANDLER_REGISTRY_KEY] =
    registry;
  return registry;
}

export function registerTelegramOutboundHandler(
  kind: string,
  handler: TelegramOutboundProgrammaticHandler,
): () => void {
  const registry = getOrCreateOutboundHandlerRegistry();
  const list = registry.handlers.get(kind) ?? [];
  list.push(handler);
  registry.handlers.set(kind, list);
  return () => {
    const updated = registry.handlers.get(kind) ?? [];
    const index = updated.indexOf(handler);
    if (index !== -1) {
      updated.splice(index, 1);
      registry.handlers.set(kind, updated);
    }
  };
}

function getTelegramOutboundProgrammaticHandlers(
  kind: string,
): TelegramOutboundProgrammaticHandler[] {
  const registry = getOrCreateOutboundHandlerRegistry();
  return [...(registry.handlers.get(kind) ?? [])];
}

export interface TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup = unknown> {
  execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  getHandlers?: () => TelegramOutboundHandlerConfig[] | undefined;
  sendTextReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    text: string,
    options?: { parseMode?: "HTML"; target?: TelegramTarget } & Pick<
      Replies.TelegramReplyTargetOptions,
      "assertAuthority"
    > &
      TelegramInternalDirectOversizeNoticeIntent,
  ) => Promise<number | undefined>;
  sendMarkdownReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    markdown: string,
    options?: Parameters<Replies.TelegramRenderedMessageRuntime<TReplyMarkup>["sendMarkdownReply"]>[3],
  ) => Promise<number | undefined>;
  cwd?: string;
  recordRuntimeEvent?: TelegramVoiceReplySenderDeps["recordRuntimeEvent"];
}

export interface TelegramInlineKeyboardLike {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export interface TelegramOutboundTextTransformOptions<TReplyMarkup = unknown> {
  handlers?: TelegramOutboundHandlerConfig[];
  cwd?: string;
  execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  recordRuntimeEvent?: TelegramVoiceReplySenderDeps["recordRuntimeEvent"];
  replyMarkup?: TReplyMarkup;
}

export interface TelegramOutboundTextTransformResult<TReplyMarkup = unknown> {
  text: string;
  replyMarkup?: TReplyMarkup;
}

export interface TelegramOutboundTextPreviewRuntimeDeps<
  TReplyMarkup = unknown,
> {
  execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  getHandlers?: () => TelegramOutboundHandlerConfig[] | undefined;
  finalizeMarkdownPreview: TelegramPreparedPreviewDelivery<TReplyMarkup>["finalizeMarkdownPreview"];
  preparePreviewDelivery?: (
    isDeliveryActive: () => boolean,
  ) => TelegramPreparedPreviewDelivery<TReplyMarkup>;
  cwd?: string;
  recordRuntimeEvent?: TelegramVoiceReplySenderDeps["recordRuntimeEvent"];
}

// --- Voice Reply Timeout Helpers ---

function getVoiceReplyTimeout(
  config: TelegramOutboundCommandTemplateConfig | undefined,
): number {
  return (
    getCommandTemplateConfiguredTimeout(config) ?? DEFAULT_VOICE_TIMEOUT_MS
  );
}

function formatVoiceReplyExecutionFailure(
  label: string,
  result: TelegramVoiceExecResult,
): string {
  const parts = [
    `${label} exited with code ${result.code}${result.killed ? " (killed)" : ""}`,
  ];
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  return parts.join("\n\n");
}

function withCommandTemplateRecovery(
  recover: (() => Promise<void>) | undefined,
): Pick<TelegramVoiceExecOptions, "recover"> {
  return recover ? { recover } : {};
}

async function runVoiceReplyCommand(
  label: string,
  config: TelegramOutboundCommandTemplateConfig,
  values: Record<string, string>,
  options: {
    cwd: string;
    timeout: number;
    execCommand: TelegramVoiceReplySenderDeps["execCommand"];
    stdin?: string;
  },
): Promise<TelegramVoiceExecResult> {
  if (!options.execCommand) {
    throw new Error("execCommand is required for command template execution");
  }
  const invocation = buildCommandTemplateInvocation(
    config,
    values,
    options.cwd,
    {
      emptyMessage: "Outbound voice template is empty",
      missingLabel: "outbound voice template",
    },
  );
  const result = await options.execCommand(
    invocation.command,
    invocation.args,
    {
      cwd: options.cwd,
      timeout: options.timeout,
      ...(typeof config === "object" && config.retry !== undefined
        ? {
            retry: resolveCommandTemplateNumericField(
              config.retry,
              {},
              "retry",
            ),
            ...withCommandTemplateRecovery(
              createCommandTemplateRecovery(config, values, {
                cwd: options.cwd,
                timeout: options.timeout,
                execCommand: options.execCommand,
              }),
            ),
          }
        : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    },
  );
  if (result.code !== 0)
    throw new Error(formatVoiceReplyExecutionFailure(label, result));
  return result;
}

function normalizeOutboundHandlerStringList(
  value: string | string[] | undefined,
): string[] {
  if (Array.isArray(value))
    return value
      .map(String)
      .map((item) => item.trim())
      .filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function outboundHandlerMatchesType(
  handler: TelegramOutboundHandlerConfig,
  type: string,
): boolean {
  const selectors = [
    ...normalizeOutboundHandlerStringList(handler.type),
    ...normalizeOutboundHandlerStringList(handler.match),
  ];
  if (selectors.length === 0) return false;
  return selectors.includes(type);
}

export function findTelegramOutboundHandlers(
  handlers: TelegramOutboundHandlerConfig[] | undefined,
  type: string,
): TelegramOutboundHandlerConfig[] {
  if (!Array.isArray(handlers)) return [];
  return handlers.filter(
    (handler) =>
      !!handler &&
      typeof handler === "object" &&
      outboundHandlerMatchesType(handler, type),
  );
}

function extractVoiceReplyPath(stdout: string): string {
  const path = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!path) throw new Error("Voice generator did not print an output path");
  return path;
}

function getVoiceReplyOutputPath(
  config: TelegramOutboundHandlerConfig,
  values: Record<string, string>,
  stdout: string,
): string {
  const output = config.output ?? "stdout";
  if (output === "stdout") return extractVoiceReplyPath(stdout);
  const keyMatch = output.match(/^\{?([A-Za-z_][A-Za-z0-9_-]*)\}?$/);
  if (keyMatch && Object.hasOwn(values, keyMatch[1])) {
    return values[keyMatch[1]] ?? "";
  }
  return output.replace(
    /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g,
    (_match, key: string) => values[key] ?? "",
  );
}

function getVoiceReplyTemplateValues(
  text: string,
  options: { lang?: string; rate?: string; mp3Path: string; oggPath: string },
): Record<string, string> {
  return {
    text,
    type: "voice",
    mp3: options.mp3Path,
    ogg: options.oggPath,
    ...(options.lang ? { lang: options.lang } : {}),
    ...(options.rate ? { rate: options.rate } : {}),
  };
}

function getDefaultTelegramVoiceTempDir(): string {
  return resolveTelegramAttachmentsDir();
}

async function generateTelegramVoiceReplyFileWithHandler(
  text: string,
  options: {
    lang?: string;
    rate?: string;
    handler: TelegramOutboundHandlerConfig;
    tempDir: string;
    cwd: string;
    timeout: number;
    execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  },
): Promise<string | undefined> {
  await mkdir(options.tempDir, { recursive: true });
  const artifactId = randomUUID();
  const values = getVoiceReplyTemplateValues(text, {
    lang: options.lang,
    rate: options.rate,
    mp3Path: join(options.tempDir, `${artifactId}-voice.mp3`),
    oggPath: join(options.tempDir, `${artifactId}-voice.ogg`),
  });
  if (!shouldRunCommandTemplateConfig(options.handler, values))
    return undefined;
  const steps = getCommandTemplateCompositionSteps(options.handler);
  if (steps.length > 0) {
    const startedAt = Date.now();
    let stdout = text;
    for (const [index, step] of steps.entries()) {
      if (!shouldRunCommandTemplateConfig(step, values)) continue;
      try {
        const result = await runVoiceReplyCommand(
          `Outbound voice template step ${index + 1}`,
          step,
          values,
          {
            cwd: options.cwd,
            timeout: getCommandTemplateStepTimeout(
              options.timeout,
              step,
              Date.now() - startedAt,
            ),
            execCommand: options.execCommand,
            stdin: stdout,
          },
        );
        stdout = result.stdout;
      } catch (error) {
        if (typeof step === "object" && step.failure === "root") throw error;
        stdout = "";
      }
    }
    return getVoiceReplyOutputPath(options.handler, values, stdout);
  }
  const result = await runVoiceReplyCommand(
    "Outbound voice template",
    options.handler,
    values,
    {
      cwd: options.cwd,
      timeout: options.timeout,
      execCommand: options.execCommand,
      stdin: text,
    },
  );
  return getVoiceReplyOutputPath(options.handler, values, result.stdout);
}

export async function generateTelegramVoiceReplyFile(
  text: string,
  options: {
    lang?: string;
    rate?: string;
    handler?: TelegramOutboundHandlerConfig;
    tempDir?: string;
    cwd?: string;
    execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  },
): Promise<string | undefined> {
  const handler = options.handler;
  if (!handler?.template) return undefined;
  return generateTelegramVoiceReplyFileWithHandler(text, {
    lang: options.lang,
    rate: options.rate,
    handler,
    tempDir: options.tempDir ?? getDefaultTelegramVoiceTempDir(),
    cwd: options.cwd ?? process.cwd(),
    timeout: getVoiceReplyTimeout(handler),
    execCommand: options.execCommand,
  });
}

function getOutboundTextTemplateValues(text: string): Record<string, string> {
  return { text, type: "text" };
}

async function transformTelegramOutboundTextWithHandler(
  text: string,
  options: {
    handler: TelegramOutboundHandlerConfig;
    cwd: string;
    execCommand: TelegramVoiceReplySenderDeps["execCommand"];
  },
): Promise<string> {
  const values = getOutboundTextTemplateValues(text);
  if (!shouldRunCommandTemplateConfig(options.handler, values)) return text;
  const steps = getCommandTemplateCompositionSteps(options.handler);
  if (steps.length > 0) {
    const startedAt = Date.now();
    let stdout = text;
    for (const [index, step] of steps.entries()) {
      if (!shouldRunCommandTemplateConfig(step, values)) continue;
      try {
        const result = await runVoiceReplyCommand(
          `Outbound text template step ${index + 1}`,
          step,
          values,
          {
            cwd: options.cwd,
            timeout: getCommandTemplateStepTimeout(
              getVoiceReplyTimeout(options.handler),
              step,
              Date.now() - startedAt,
            ),
            execCommand: options.execCommand,
            stdin: stdout,
          },
        );
        stdout = result.stdout;
      } catch (error) {
        if (typeof step === "object" && step.failure === "root") throw error;
        stdout = "";
      }
      if (!stdout) stdout = text;
    }
    return stdout.trim() || text;
  }
  const result = await runVoiceReplyCommand(
    "Outbound text template",
    options.handler,
    values,
    {
      cwd: options.cwd,
      timeout: getVoiceReplyTimeout(options.handler),
      execCommand: options.execCommand,
      stdin: text,
    },
  );
  return result.stdout.trim() || text;
}

async function transformTelegramOutboundText(
  text: string,
  options: {
    handlers?: TelegramOutboundHandlerConfig[];
    cwd?: string;
    execCommand: TelegramVoiceReplySenderDeps["execCommand"];
    recordRuntimeEvent?: TelegramVoiceReplySenderDeps["recordRuntimeEvent"];
  },
): Promise<string> {
  let transformed = text;
  for (const handler of findTelegramOutboundHandlers(
    options.handlers,
    "text",
  )) {
    try {
      transformed = await transformTelegramOutboundTextWithHandler(
        transformed,
        {
          handler,
          cwd: options.cwd ?? process.cwd(),
          execCommand: options.execCommand,
        },
      );
    } catch (error) {
      options.recordRuntimeEvent?.("outbound-text-handler", error, {
        handler: outboundHandlerMatchesType(handler, "text")
          ? "text"
          : "unknown",
      });
    }
  }
  return transformed;
}

function isTelegramInlineKeyboardLike(
  replyMarkup: unknown,
): replyMarkup is TelegramInlineKeyboardLike {
  if (!replyMarkup || typeof replyMarkup !== "object") return false;
  const keyboard = (replyMarkup as { inline_keyboard?: unknown })
    .inline_keyboard;
  return Array.isArray(keyboard);
}

async function transformTelegramOutboundReplyMarkup<TReplyMarkup>(
  replyMarkup: TReplyMarkup | undefined,
  options: Omit<TelegramOutboundTextTransformOptions, "replyMarkup">,
): Promise<TReplyMarkup | undefined> {
  if (!isTelegramInlineKeyboardLike(replyMarkup)) return replyMarkup;
  const translatedRows = [];
  for (const row of replyMarkup.inline_keyboard) {
    const translatedRow = [];
    for (const button of row) {
      const text = await transformTelegramOutboundText(button.text, options);
      translatedRow.push({ ...button, text });
    }
    translatedRows.push(translatedRow);
  }
  return { ...replyMarkup, inline_keyboard: translatedRows } as TReplyMarkup;
}

async function transformTelegramOutboundTextReply<TReplyMarkup = unknown>(
  text: string,
  options: TelegramOutboundTextTransformOptions<TReplyMarkup>,
): Promise<TelegramOutboundTextTransformResult<TReplyMarkup>> {
  const transformOptions = {
    handlers: options.handlers,
    cwd: options.cwd,
    execCommand: options.execCommand,
    recordRuntimeEvent: options.recordRuntimeEvent,
  };
  const transformedText = await transformTelegramOutboundText(
    text,
    transformOptions,
  );
  const replyMarkup = await transformTelegramOutboundReplyMarkup(
    options.replyMarkup,
    transformOptions,
  );
  return { text: transformedText, ...(replyMarkup ? { replyMarkup } : {}) };
}

export function createTelegramOutboundTextReplyRuntime<TReplyMarkup = unknown>(
  deps: TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup>,
): Pick<
  TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup>,
  "sendTextReply" | "sendMarkdownReply"
> {
  const sendTextReply = deps.sendTextReply,
    sendMarkdownReply = deps.sendMarkdownReply;
  return {
    sendTextReply: async (chatId, replyToMessageId, text, options) => {
      const capturedOptions = options && {
        ...options,
        ...(options.target ? { target: { ...options.target } } : {}),
      };
      const assertAuthority = capturedOptions?.assertAuthority;
      assertTelegramApiCallAuthority(assertAuthority, false);
      const transformed = await transformTelegramOutboundText(text, {
        handlers: deps.getHandlers?.(),
        cwd: deps.cwd,
        execCommand: deps.execCommand,
        recordRuntimeEvent: deps.recordRuntimeEvent,
      });
      assertTelegramApiCallAuthority(assertAuthority, false);
      const messageId = await sendTextReply(
        chatId,
        replyToMessageId,
        transformed,
        capturedOptions,
      );
      assertTelegramApiCallAuthority(assertAuthority, true);
      return messageId;
    },
    sendMarkdownReply: async (chatId, replyToMessageId, markdown, options) => {
      const capturedOptions = options && {
        ...options,
        ...(options.target ? { target: { ...options.target } } : {}),
      };
      const assertAuthority = capturedOptions?.assertAuthority;
      assertTelegramApiCallAuthority(assertAuthority, false);
      const deliveryMarkdown = stripTelegramCommentMarkupForDelivery(markdown);
      if (!deliveryMarkdown) return undefined;
      const transformed = await transformTelegramOutboundTextReply(
        deliveryMarkdown,
        {
          handlers: deps.getHandlers?.(),
          cwd: deps.cwd,
          execCommand: deps.execCommand,
          recordRuntimeEvent: deps.recordRuntimeEvent,
          replyMarkup: capturedOptions?.replyMarkup,
        },
      );
      assertTelegramApiCallAuthority(assertAuthority, false);
      const messageId = await sendMarkdownReply(
        chatId,
        replyToMessageId,
        transformed.text,
        {
          ...capturedOptions,
          ...(transformed.replyMarkup
            ? { replyMarkup: transformed.replyMarkup }
            : {}),
        },
      );
      assertTelegramApiCallAuthority(assertAuthority, true);
      return messageId;
    },
  };
}

export function createTelegramOutboundTextPreviewRuntime<
  TReplyMarkup = unknown,
>(
  deps: TelegramOutboundTextPreviewRuntimeDeps<TReplyMarkup>,
): {
  finalizeMarkdownPreview: TelegramPreparedPreviewDelivery<TReplyMarkup>["finalizeMarkdownPreview"];
  preparePreviewDelivery: (
    isDeliveryActive: () => boolean,
  ) => TelegramPreparedPreviewDelivery<TReplyMarkup> | undefined;
} {
  const wrap =
    (
      finalize: TelegramPreparedPreviewDelivery<TReplyMarkup>["finalizeMarkdownPreview"],
    ): TelegramPreparedPreviewDelivery<TReplyMarkup>["finalizeMarkdownPreview"] =>
    async (chatId, markdown, replyToMessageId, options) => {
      const transformed = await transformTelegramOutboundTextReply(markdown, {
        handlers: deps.getHandlers?.(),
        cwd: deps.cwd,
        execCommand: deps.execCommand,
        recordRuntimeEvent: deps.recordRuntimeEvent,
        replyMarkup: options?.replyMarkup,
      });
      return finalize(chatId, transformed.text, replyToMessageId, {
        ...options,
        ...(transformed.replyMarkup
          ? { replyMarkup: transformed.replyMarkup }
          : {}),
      });
    };
  return {
    finalizeMarkdownPreview: wrap(deps.finalizeMarkdownPreview),
    preparePreviewDelivery(isDeliveryActive) {
      const prepared = deps.preparePreviewDelivery?.(isDeliveryActive);
      return prepared
        ? {
            ...prepared,
            finalizeMarkdownPreview: wrap(prepared.finalizeMarkdownPreview),
          }
        : undefined;
    },
  };
}

export interface TelegramOutboundReplyPlan<TReplyMarkup = unknown> {
  markdown: string;
  replyMarkup?: TReplyMarkup;
  voiceText?: string;
  voiceReplies?: TelegramVoiceReplyItem[];
  lang?: string;
  rate?: string;
}

// --- Voice Policy Re-Exports ---
export {
  clearTelegramVoiceSynthesisProviders,
  clearTelegramVoiceTranscriptionProviders,
  computeVoicePromptContribution,
  computeVoiceTurnFlags,
  getTelegramVoiceReplyMode,
  getTelegramVoiceSynthesisProviders,
  getTelegramVoiceTranscriptionProviders,
  hasTelegramVoiceSynthesisProvider,
  hasTelegramVoiceTranscriptionProvider,
  isVoiceTurn,
  registerTelegramVoiceSynthesisProvider,
  registerTelegramVoiceTranscriptionProvider,
  shouldSuppressPreviewForVoice,
  type TelegramVoiceReplyMode,
  type TelegramVoiceSynthesisProvider,
  type TelegramVoiceSynthesisProviderResult,
  type TelegramVoiceTranscriptionFile,
  type TelegramVoiceTranscriptionProvider,
  type TelegramVoiceTranscriptionProviderResult,
  type TelegramVoiceTurnView,
} from "./voice.ts";

export function createTelegramVoiceReplySender(
  deps: TelegramVoiceReplySenderDeps,
) {
  return createTelegramVoiceReplySenderWithPorts(deps, {
    findVoiceHandlers: (handlers) =>
      findTelegramOutboundHandlers(
        handlers as TelegramOutboundHandlerConfig[] | undefined,
        "voice",
      ),
    generateVoiceFile: (text, options) =>
      generateTelegramVoiceReplyFile(text, {
        lang: options.lang,
        rate: options.rate,
        handler: options.handler,
        tempDir: options.tempDir,
        cwd: options.cwd,
        execCommand: options.execCommand,
      }),
    getProgrammaticVoiceHandlers: () =>
      getTelegramOutboundProgrammaticHandlers("voice"),
  });
}

export {
  createTelegramButtonActionStore,
  createTelegramButtonPromptTurn,
  createTelegramButtonReplyPlanner,
  handleTelegramButtonCallbackQuery,
  markTelegramButtonSelected,
  planTelegramButtonReply,
  type TelegramButtonActionStore,
  type TelegramButtonCallbackHandlerDeps,
  type TelegramButtonCallbackQuery,
  type TelegramButtonReplyPlan,
  type TelegramOutboundButtonAction,
  type TelegramOutboundButtonBinding,
  type TelegramOutboundButtonMarkup,
  type TelegramOutboundButtonStoredAction,
} from "./outbound-buttons.ts";

/** @internal Private optional deadline normalization; not root/shared-lifetime activation. */
export function createTelegramOutboundReplyPlanner(
  store: Pick<TelegramButtonActionStore, "register">,
  getRenderingMode: () => "rich" | "html" = () => "rich",
  questionHeadTail?: true,
  questionAppOrigin?: true,
): (
  markdown: string,
  options?: {
    binding?: TelegramOutboundButtonBinding;
    access?: { requesterUserId?: number; trustRole?: "owner" | "allowed" };
  },
) => TelegramOutboundReplyPlan<TelegramOutboundButtonMarkup> {
  if (questionHeadTail !== undefined && questionHeadTail !== true)
    throw new TypeError("Question head/tail policy must be true or omitted.");
  if (questionAppOrigin !== undefined && (questionAppOrigin !== true || !questionHeadTail)) throw new TypeError("Question app origin planner requires true and original question policy.");
  return (markdown, options) => {
    const register = store.register, binding = questionAppOrigin ? options?.binding : undefined;
    const access = options?.access;
    const stampAccess = (action: TelegramOutboundButtonAction): TelegramOutboundButtonAction =>
      access && (access.requesterUserId !== undefined || access.trustRole !== undefined)
        ? {
            ...action,
            ...(access.requesterUserId !== undefined ? { requesterUserId: access.requesterUserId } : {}),
            ...(access.trustRole !== undefined ? { trustRole: access.trustRole } : {}),
          }
        : action;
    const buttonReply = planTelegramButtonReply(markdown, {
      registerAction: questionAppOrigin
        ? action => {
            const stamped = stampAccess(action);
            return stamped.promptKind === "selection" ? register(stamped, binding) : register(stamped);
          }
        : action => register(stampAccess(action)),
      rendering: getRenderingMode(),
      questionHeadTail,
      ...(options?.binding ? { binding: options.binding } : {}),
    });

    // Extract voice from the original text before button-fence rendering consumes it.
    const voiceReply = planTelegramVoiceReply(markdown);

    return {
      markdown: stripTelegramCommentMarkupForDelivery(buttonReply.markdown),
      ...(buttonReply.replyMarkup
        ? { replyMarkup: buttonReply.replyMarkup }
        : {}),
      ...(voiceReply.voiceText ? { voiceText: voiceReply.voiceText } : {}),
      ...(voiceReply.voiceReplies
        ? { voiceReplies: voiceReply.voiceReplies }
        : {}),
      ...(voiceReply.lang ? { lang: voiceReply.lang } : {}),
      ...(voiceReply.rate ? { rate: voiceReply.rate } : {}),
    };
  };
}

/**
 * Create an artifact sender that delivers planned voice replies for a turn.
 * Iterates over `voiceReplies` (or a single `voiceText`) and sends each as
 * a Telegram voice message via the voice reply sender. Throws if no voice
 * reply could be delivered.
 */

// --- Outbound Reply Artifacts ---

export function createTelegramOutboundReplyArtifactSender(
  deps: TelegramVoiceReplySenderDeps,
) {
  return async (
    turn: TelegramVoiceReplyTurnView,
    plan: Pick<
      TelegramOutboundReplyPlan,
      "voiceText" | "voiceReplies" | "lang" | "rate" | "replyMarkup"
    >,
    options?: { replyToPrompt?: boolean; isDeliveryActive?: () => boolean },
  ): Promise<void> => {
    const isDeliveryActive = () =>
      deps.isDeliveryActive?.() !== false &&
      options?.isDeliveryActive?.() !== false;
    const sendVoiceReply = createTelegramVoiceReplySender({
      ...deps,
      isDeliveryActive,
    });
    // Normalize voice replies: either use explicit voiceReplies array or fall back to voiceText
    const voiceReplies = plan.voiceReplies?.length
      ? plan.voiceReplies
      : plan.voiceText
        ? [{ text: plan.voiceText, lang: plan.lang, rate: plan.rate }]
        : [];
    // A plan without voice content has nothing to deliver; absence of
    // content is not a synthesis failure.
    if (voiceReplies.length === 0) return;

    let anyDelivered = false;

    for (const reply of voiceReplies) {
      if (!isDeliveryActive()) return;
      try {
        await sendVoiceReply(turn, reply.text, {
          lang: reply.lang ?? plan.lang,
          rate: reply.rate ?? plan.rate,
          // Only attach reply parameters to the first voice message
          replyToPrompt: options?.replyToPrompt === true && !anyDelivered,
          replyMarkup: !anyDelivered ? plan.replyMarkup : undefined,
        });
        anyDelivered = true;
      } catch (error) {
        if (isTelegramApiCommitUnknownError(error)) throw error;
        // sendVoiceReply already recorded the error; continue to next reply
      }
    }

    if (!isDeliveryActive()) return;
    if (!anyDelivered) {
      throw new Error(
        "Failed to send voice reply: every voice synthesis provider failed.",
      );
    }
  };
}

// --- Public Assistant Output Delivery ---

export interface TelegramAssistantOutputMutationFence {
  run: <TArgs extends unknown[], TResult>(
    mutation: (...args: TArgs) => Promise<TResult>,
    ...args: TArgs
  ) => Promise<TResult>;
}

export interface TelegramAssistantOutputDeliveryAuthority<TTransportStamp> {
  transportStamp: TTransportStamp;
  route: "direct" | "follower" | "none";
  directEpoch?: number | string;
  followerGeneration?: string;
  target?: TelegramTarget;
  access?: Pick<TelegramOutboundButtonAction, "requesterUserId" | "trustRole">;
}

export function createTelegramAssistantOutputMutationFence(
  isAuthorityActive: () => boolean,
): TelegramAssistantOutputMutationFence {
  return {
    run(mutation, ...args) {
      if (!isAuthorityActive()) {
        return Promise.reject(
          new Error(
            "Assistant output lost admission authority before transport mutation.",
          ),
        );
      }
      return mutation(...args);
    },
  };
}

export function createTelegramAssistantOutputSender<
  TTransportStamp,
  TReplyMarkup = unknown,
>(deps: {
  recordOwnership?: Replies.TelegramReplyOwnershipRecorder["record"];
  sendMessage: (body: TelegramSendMessageBody) => Promise<TelegramSentMessage>;
  sendRichMessage: (
    body: TelegramSendRichMessageBody,
  ) => Promise<TelegramSentMessage>;
  editMessage: (body: TelegramEditMessageTextBody) => Promise<unknown>;
  getAssistantRenderingMode: () => "rich" | "html";
  planButtonReply?: (markdown: string, options?: { access?: TelegramAssistantOutputDeliveryAuthority<TTransportStamp>["access"] }) => {
    markdown: string;
    replyMarkup?: TReplyMarkup;
  };
  execCommand: TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup>["execCommand"];
  getHandlers?: TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup>["getHandlers"];
  recordRuntimeEvent?: TelegramOutboundTextReplyRuntimeDeps<TReplyMarkup>["recordRuntimeEvent"];
}): (
  event: TelegramAssistantSegmentEvent,
  authority: TelegramAssistantOutputDeliveryAuthority<TTransportStamp>,
  isAuthorityActive: () => boolean,
) => Promise<void> {
  return async function sendAssistantOutput(
    event,
    authority,
    isAuthorityActive,
  ) {
    const target = authority.target;
    if (!target) {
      throw new Error("Assistant output has no authorized Telegram target.");
    }
    const mutationFence =
      createTelegramAssistantOutputMutationFence(isAuthorityActive);
    const replyRuntime = Replies.createTelegramRenderedMessageDeliveryRuntime({
      recordOwnership: deps.recordOwnership,
      sendMessage(body) {
        return mutationFence.run(deps.sendMessage, body);
      },
      sendRichMessage(body) {
        return mutationFence.run(deps.sendRichMessage, body);
      },
      getAssistantRenderingMode: deps.getAssistantRenderingMode,
      editMessage(body) {
        return mutationFence.run(deps.editMessage, body);
      },
    });
    const outboundRuntime = createTelegramOutboundTextReplyRuntime({
      sendTextReply: replyRuntime.sendTextReply,
      sendMarkdownReply: replyRuntime.sendMarkdownReply,
      execCommand: deps.execCommand,
      getHandlers: deps.getHandlers,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    });
    const buttonReply = deps.planButtonReply?.(event.text, authority.access ? { access: authority.access } : undefined) ?? {
      markdown: event.text,
    };
    await outboundRuntime.sendMarkdownReply(
      target.chatId,
      event.source === "telegram" ? event.replyToMessageId : undefined,
      buttonReply.markdown,
      {
        target,
        ...(buttonReply.replyMarkup
          ? { replyMarkup: buttonReply.replyMarkup }
          : {}),
      },
    );
  };
}
