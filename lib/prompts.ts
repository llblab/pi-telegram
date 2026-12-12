/**
 * Telegram prompt injection helpers
 * Zones: pi agent prompts, telegram guidance
 * Owns stable Telegram guidance, turn-scoped context, and compatibility fallback hooks
 */

import type { TelegramConfig } from "./config.ts";
import { telegramInboundHandlerCanMatchAudio, telegramInboundHandlerMatchesFile } from "./inbound.ts";
import type { BeforeAgentStartEvent, BeforeAgentStartEventResult } from "./pi.ts";
import { TELEGRAM_PREFIX } from "./turns.ts";
import { hasTelegramVoiceTranscriptionProvider } from "./voice.ts";

export const TELEGRAM_CONNECTED_CONTEXT_MESSAGE =
  "[tg-bridge] Telegram session connected. Use Telegram features for Telegram-originated turns or explicit Telegram requests; connectivity alone is not user intent.";
export const TELEGRAM_DISCONNECTED_CONTEXT_MESSAGE =
  "[tg-bridge] Telegram session disconnected. Do not use Telegram delivery, actions, or Telegram-specific reply features unless the user reconnects it.";

const LOCAL_SYSTEM_PROMPT_SUFFIX = `

${TELEGRAM_CONNECTED_CONTEXT_MESSAGE} For Telegram work, consult available Skills in routing order: \`telegram-bridge\` for the transport and turn protocol, including contextual controls when they materially shorten feedback, \`semantic-atlas\` if available for explanations, diagrams, offline HTML and editable atlases, then \`generative-apps\` when the interaction warrants a reusable deterministic app. Load a Skill only if its instructions are not already present in the current context. Do not use Telegram-specific features from unrelated local/TUI prompts.`;

const TELEGRAM_TURN_ORIGIN = "The current user message came from Telegram.";
const TELEGRAM_TURN_SYSTEM_PROMPT_SUFFIX = `

[tg-turn] ${TELEGRAM_TURN_ORIGIN} Follow the applicable Skills in routing order; load only missing instructions.`;

export const TELEGRAM_ATTACH_PROMPT_SNIPPET =
  "Queue files for the active Telegram reply; outside Telegram turns, send files directly to Telegram.";
export const TELEGRAM_ATTACH_PROMPT_GUIDELINES = [
  "When handling a [telegram] message and the user asked for a file or generated artifact, call telegram_attach with the local path instead of only mentioning the path in text.",
  "When a local/TUI user explicitly asks to send a generated file to Telegram, telegram_attach can deliver it to the paired/default Telegram chat even without an active Telegram turn.",
  "For an explicit thread target, provide chat_id plus thread_id; registered multi-instance followers default to their assigned thread target. A chat_id is a destination request, not authority: it must resolve to the paired owner DM, an active registered Thread, an enabled group, or profiles.<name>.delivery.chatIds, and a thread_id must name an exact active private Thread or a forum topic in an enabled group.",
] as const;
export const TELEGRAM_MESSAGE_PROMPT_SNIPPET =
  "Send direct Telegram Markdown text when the user explicitly asks for Telegram delivery to a concrete chat, channel, or live Pi Thread outside the normal reply flow.";
export const TELEGRAM_MESSAGE_PROMPT_GUIDELINES = [
  "Use telegram_message only when the user explicitly asks to send a message to Telegram from the local/TUI side, or names a concrete Telegram delivery target.",
  "For an explicitly requested channel post, pass its exact numeric id or public @username as chat_id. Channel posting requires that exact target in profiles.<name>.delivery.channels; anything else is refused before Telegram is called, so extend that list instead of guessing another identifier.",
  "For an explicitly requested channel media post, pass one local .jpg/.jpeg/.png/.webp photo or .mp4 video as media; the text becomes its caption (max 1024 characters), and albums or other media types are rejected.",
  "For a live Pi thread target, provide thread as its case-insensitive name or numeric id; the bridge sends visibly and admits one attributed turn to that live instance. Unknown, ambiguous, same, or offline targets fail before sending.",
  "Add buttons by embedding the same telegram_button HTML comments used in normal Telegram replies; Telegram does not support standalone buttons.",
  "During an active Telegram turn, omit telegram_message for the current target and answer normally; use thread only when the user requests delivery to a different live Pi thread.",
] as const;

const TELEGRAM_TOOL_METADATA_LINES = Object.fromEntries(
  [
    `- telegram_attach: ${TELEGRAM_ATTACH_PROMPT_SNIPPET}`,
    `- telegram_message: ${TELEGRAM_MESSAGE_PROMPT_SNIPPET}`,
    ...TELEGRAM_ATTACH_PROMPT_GUIDELINES.map((line) => `- ${line}`),
    ...TELEGRAM_MESSAGE_PROMPT_GUIDELINES.map((line) => `- ${line}`),
  ].map((line) => [line, true]),
) as Record<string, true>;

const TELEGRAM_MODEL_CONTEXT_TOOL_NAMES = new Set([
  "telegram_attach",
  "telegram_bind",
  "telegram_channel_post_update",
  "telegram_channel_post_list",
  "telegram_channel_post",
  "telegram_channel_posts",
  "telegram_group_history",
  "telegram_message",
]);
const TELEGRAM_MODEL_CONTEXT_MEMORY_KEY = Symbol.for(
  "@llblab/pi-telegram:model-context-suspended-tools",
);

export interface TelegramModelContextAvailabilityMemory {
  suspended: boolean;
  toolNames: Set<string>;
}

function getTelegramModelContextAvailabilityMemory(): TelegramModelContextAvailabilityMemory {
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const existing = globals[TELEGRAM_MODEL_CONTEXT_MEMORY_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    "toolNames" in existing &&
    (existing as { toolNames?: unknown }).toolNames instanceof Set
  ) {
    return existing as TelegramModelContextAvailabilityMemory;
  }
  const memory: TelegramModelContextAvailabilityMemory = {
    suspended: false,
    toolNames: new Set<string>(),
  };
  globals[TELEGRAM_MODEL_CONTEXT_MEMORY_KEY] = memory;
  return memory;
}

export interface TelegramModelContextAvailabilityRuntime {
  reconcile: () => void;
}

export interface TelegramModelContextAvailabilityBinding extends TelegramModelContextAvailabilityRuntime {
  bind: (runtime: TelegramModelContextAvailabilityRuntime) => void;
}

export function createTelegramModelContextAvailabilityBinding(): TelegramModelContextAvailabilityBinding {
  let runtime: TelegramModelContextAvailabilityRuntime | undefined;
  return {
    bind(next) {
      runtime = next;
    },
    reconcile() {
      runtime?.reconcile();
    },
  };
}

export function createTelegramModelContextAvailabilityRuntime(deps: {
  getActiveTools: () => string[];
  setActiveTools: (names: string[]) => void;
  isAvailable: () => boolean;
  canReconcile?: () => boolean;
  memory?: TelegramModelContextAvailabilityMemory;
}): TelegramModelContextAvailabilityRuntime {
  const memory = deps.memory ?? getTelegramModelContextAvailabilityMemory();
  return {
    reconcile() {
      if (deps.canReconcile && !deps.canReconcile()) return;
      const activeTools = deps.getActiveTools();
      if (!deps.isAvailable()) {
        if (!memory.suspended) {
          memory.toolNames.clear();
          for (const name of activeTools) {
            if (TELEGRAM_MODEL_CONTEXT_TOOL_NAMES.has(name)) {
              memory.toolNames.add(name);
            }
          }
          memory.suspended = true;
        }
        const nextTools = activeTools.filter(
          (name) => !TELEGRAM_MODEL_CONTEXT_TOOL_NAMES.has(name),
        );
        if (nextTools.length !== activeTools.length) {
          deps.setActiveTools(nextTools);
        }
        return;
      }
      if (!memory.suspended) return;
      const nextTools = [...activeTools];
      for (const name of TELEGRAM_MODEL_CONTEXT_TOOL_NAMES) {
        if (memory.toolNames.has(name) && !nextTools.includes(name)) {
          nextTools.push(name);
        }
      }
      memory.toolNames.clear();
      memory.suspended = false;
      if (nextTools.length !== activeTools.length) {
        deps.setActiveTools(nextTools);
      }
    },
  };
}

export type TelegramSystemPrompt = string | string[];

// Pi 1.0 user events lack messageType; Pi 1.2 custom starts carry no user prompt.
type TelegramBeforeAgentStartEvent = Omit<
  BeforeAgentStartEvent,
  "systemPrompt" | "prompt" | "messageType"
> & {
  messageType?: "user" | "custom";
  prompt?: string;
  systemPrompt?: TelegramSystemPrompt | null;
};

type TelegramBeforeAgentStartResult = {
  systemPrompt: TelegramSystemPrompt;
};

type TelegramProactiveBeforeAgentStartResult = Omit<BeforeAgentStartEventResult, "systemPrompt"> & {
  systemPrompt?: TelegramSystemPrompt;
};

type TelegramBeforeAgentStartHook = (
  event: TelegramBeforeAgentStartEvent,
) => TelegramBeforeAgentStartResult;

// Returning any systemPrompt makes Pi replace its prompt, which defeats prompt
// caching; return an override only when the computed prompt actually differs.
function overrideSystemPromptIfChanged(
  incoming: TelegramSystemPrompt | null | undefined,
  computed: TelegramSystemPrompt,
): TelegramBeforeAgentStartResult | undefined {
  const base = incoming ?? "";
  const unchanged =
    Array.isArray(base) && Array.isArray(computed)
      ? base.length === computed.length &&
        base.every((block, index) => block === computed[index])
      : base === computed;
  return unchanged ? undefined : { systemPrompt: computed };
}

function buildTelegramTurnSuffix(options: {
  prompt?: string;
  telegramPrefix?: string;
  telegramTurnSystemPromptSuffix?: string;
}): string {
  const telegramPrefix = options.telegramPrefix ?? TELEGRAM_PREFIX;
  const telegramHead = telegramPrefix.endsWith("]")
    ? telegramPrefix.slice(0, -1)
    : telegramPrefix;
  const trimmedPrompt = options.prompt?.trimStart() ?? "";
  const telegramTurn =
    trimmedPrompt.startsWith(`${telegramHead}]`) ||
    trimmedPrompt.startsWith(`${telegramHead}|`);
  if (!telegramTurn) return "";
  return options.telegramTurnSystemPromptSuffix === undefined
    ? TELEGRAM_TURN_SYSTEM_PROMPT_SUFFIX
    : `${options.telegramTurnSystemPromptSuffix}\n- ${TELEGRAM_TURN_ORIGIN}`;
}

export function buildTelegramBridgeSystemPrompt(options: {
  prompt?: string;
  systemPrompt?: TelegramSystemPrompt | null;
  telegramPrefix?: string;
  localSystemPromptSuffix: string;
  telegramTurnSystemPromptSuffix?: string;
}): TelegramBeforeAgentStartResult {
  const basePrompt = options.systemPrompt ?? "";
  const telegramSuffix = buildTelegramTurnSuffix(options);
  return {
    systemPrompt: Array.isArray(basePrompt)
      ? [...basePrompt, options.localSystemPromptSuffix + telegramSuffix]
      : basePrompt + options.localSystemPromptSuffix + telegramSuffix,
  };
}

export function createTelegramBeforeAgentStartHook(
  options: {
    telegramPrefix?: string;
    localSystemPromptSuffix?: string;
    telegramTurnSystemPromptSuffix?: string;
  } = {},
): TelegramBeforeAgentStartHook {
  return (event) =>
    buildTelegramBridgeSystemPrompt({
      prompt: event.messageType === "custom" ? undefined : event.prompt,
      systemPrompt: event.systemPrompt,
      telegramPrefix: options.telegramPrefix,
      localSystemPromptSuffix:
        options.localSystemPromptSuffix ?? LOCAL_SYSTEM_PROMPT_SUFFIX,
      telegramTurnSystemPromptSuffix: options.telegramTurnSystemPromptSuffix,
    });
}

function stripTelegramToolMetadataFromString(systemPrompt: string): string {
  return systemPrompt
    .split("\n")
    .filter((line) => TELEGRAM_TOOL_METADATA_LINES[line] !== true)
    .join("\n");
}

function stripTelegramToolMetadataFromSystemPrompt(
  systemPrompt: TelegramSystemPrompt | null | undefined,
): TelegramSystemPrompt {
  if (!systemPrompt) return "";
  return Array.isArray(systemPrompt)
    ? systemPrompt.map(stripTelegramToolMetadataFromString)
    : stripTelegramToolMetadataFromString(systemPrompt);
}

type TelegramHandlerPromptContext = Pick<TelegramConfig,
  "inboundHandlers" | "attachmentHandlers" | "outboundHandlers" | "handlerSetup">;

function buildTelegramHandlerGuidance(context: TelegramHandlerPromptContext): string {
  const hasTemplate = (handler: { template?: unknown; when?: unknown }) =>
    !!handler && handler.when !== false && (typeof handler.template === "string"
      ? !!handler.template.trim()
      : Array.isArray(handler.template) && handler.template.length > 0);
  const inbound = [context.inboundHandlers, context.attachmentHandlers]
    .flatMap((handlers) => Array.isArray(handlers) ? handlers.filter(hasTemplate) : []);
  const outboundCount = Array.isArray(context.outboundHandlers) ? context.outboundHandlers.filter(hasTemplate).length : 0;
  const videoParts = inbound.some((handler) => handler.output === "video-parts" &&
    telegramInboundHandlerMatchesFile(handler, { path: "", kind: "video", mimeType: "video/mp4" }));
  const transcriptionProvider = hasTelegramVoiceTranscriptionProvider();
  const audioRules = inbound.filter(telegramInboundHandlerCanMatchAudio);
  const transcriptionRule = audioRules.some((handler) => handler.purpose === "transcription");
  const videoUnavailable = context.handlerSetup?.videoParts === null;
  const transcriptionUnavailable = context.handlerSetup?.transcription === null;

  const mediaGuidance = [
    "[tg-media]",
    `- Command handlers: ${inbound.length} inbound, ${outboundCount} outbound.`,
    videoParts
      ? "- Round videos: an MP4 first-frame and audio handler is configured. Use the files actually present."
      : videoUnavailable
        ? "- Round videos: local extraction was checked and could not be configured. Use the original MP4; do not retry setup unless the operator asks."
        : "- Round videos: no first-frame and audio handler is configured. Expect the original MP4.",
    transcriptionProvider
      ? "- Transcription: a provider is registered. Use a transcript only when it appears in the input."
      : transcriptionRule
        ? "- Transcription: an inbound rule declares that it transcribes audio. Use a transcript only when it appears in the input."
        : transcriptionUnavailable
          ? "- Transcription: setup was checked and no suitable local implementation was found. Do not retry setup unless the operator asks."
          : "- Transcription: no declared rule or registered provider was found; setup is unreviewed.",
  ];
  if (audioRules.length && !transcriptionRule && !transcriptionProvider) {
    mediaGuidance.push("- Audio preprocessing is configured; it does not by itself establish transcription.");
  }
  const pending = [
    !videoParts && !videoUnavailable ? "MP4 frame and audio extraction" : undefined,
    !transcriptionProvider && !transcriptionRule && !transcriptionUnavailable ? "incoming transcription" : undefined,
  ].filter(Boolean);
  if (pending.length) {
    mediaGuidance.push(`- Unreviewed: ${pending.join("; ")}. For an explicit operator request to set up media, use the configuration reference in the \`telegram-bridge\` Skill. This summary does not authorize checks or changes.`);
  }
  return mediaGuidance.join("\n");
}

export interface TelegramProactivePromptHookDeps<TContext> {
  baseHook?: TelegramBeforeAgentStartHook;
  reconcileAvailability?: () => void;
  isAvailable: (ctx: TContext) => boolean;
  getHandlerContext?: (ctx: TContext) => TelegramHandlerPromptContext | undefined;
}

const TELEGRAM_TOOL_NAMES = ["telegram_attach", "telegram_message"];

// Sections cannot modify an opaque prompt owned by an earlier handler.
// Preserve append/strip compatibility there instead of silently losing guidance.
function applyTelegramPromptSections(
  event: TelegramBeforeAgentStartEvent,
  available: boolean,
  mediaGuidance?: string,
): boolean {
  const options = event.systemPromptOptions as
    | Partial<TelegramBeforeAgentStartEvent["systemPromptOptions"]>
    | undefined;
  const sections = options?.sections;
  if (typeof sections !== "object" || sections === null || options?.forceSystemPrompt !== undefined) return false;
  if (available) {
    sections.telegram = [LOCAL_SYSTEM_PROMPT_SUFFIX.trim(), mediaGuidance].filter(Boolean).join("\n\n");
    return true;
  }
  delete sections.telegram;
  for (const name of TELEGRAM_TOOL_NAMES) {
    if (options?.toolSnippets) delete options.toolSnippets[name];
    if (options?.toolGuidelines) delete options.toolGuidelines[name];
  }
  return true;
}

export function createTelegramProactiveBeforeAgentStartHook<TContext>(
  deps: TelegramProactivePromptHookDeps<TContext>,
): (
  event: TelegramBeforeAgentStartEvent,
  ctx: TContext,
) => Promise<TelegramProactiveBeforeAgentStartResult | undefined> {
  const baseHook = deps.baseHook ?? createTelegramBeforeAgentStartHook();
  return async (event, ctx) => {
    deps.reconcileAvailability?.();
    const available = deps.isAvailable(ctx);
    const handlerContext = available ? deps.getHandlerContext?.(ctx) : undefined;
    const guidance = handlerContext ? buildTelegramHandlerGuidance(handlerContext) : undefined;
    const turnSuffix = available ? buildTelegramTurnSuffix({
      prompt: event.messageType === "custom" ? undefined : event.prompt,
    }).trim() : "";
    // A caller-supplied baseHook owns its prompt text, so it stays on the compatibility path.
    if (!deps.baseHook && applyTelegramPromptSections(event, available, guidance)) {
      return turnSuffix ? { message: { customType: "telegram-turn", content: turnSuffix, display: false } } : undefined;
    }
    if (!available) {
      return overrideSystemPromptIfChanged(
        event.systemPrompt,
        stripTelegramToolMetadataFromSystemPrompt(event.systemPrompt),
      );
    }
    if (guidance && !deps.baseHook) {
      const fallback = createTelegramBeforeAgentStartHook({
        localSystemPromptSuffix: `${LOCAL_SYSTEM_PROMPT_SUFFIX}\n\n${guidance}`,
      });
      return overrideSystemPromptIfChanged(event.systemPrompt, fallback(event).systemPrompt);
    }
    const base = baseHook(event).systemPrompt;
    const computed = !guidance ? base : Array.isArray(base) ? [...base, guidance] : `${base}\n\n${guidance}`;
    return overrideSystemPromptIfChanged(event.systemPrompt, computed);
  };
}
