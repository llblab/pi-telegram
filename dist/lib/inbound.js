/**
 * Telegram inbound handler pipeline
 * Zones: telegram inbound, command templates, prompt preparation
 * Owns MIME/type matching, command-template execution, fallback handling, and prompt injection before prompt enqueueing
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, open, readdir, readFile, rm } from "node:fs/promises";
import { basename, extname, join, parse } from "node:path";
import { promisify } from "node:util";
import { crc32, inflate } from "node:zlib";
import { buildCommandTemplateInvocation, createCommandTemplateRecovery, getCommandTemplateCompositionSteps, getCommandTemplateConfiguredTimeout, getCommandTemplateStepTimeout, normalizeCommandTemplateConfig, resolveCommandTemplateNumericField, shouldRunCommandTemplateConfig, } from "./command-templates.js";
import { getTelegramVoiceTranscriptionProviders } from "./voice.js";
const DEFAULT_INBOUND_HANDLER_TIMEOUT_MS = 120_000;
const INBOUND_HANDLER_REGISTRY_KEY = "__piTelegramInboundHandlers__";
const MAX_INBOUND_HANDLER_OUTPUT_LENGTH = 24_000;
const MAX_INBOUND_HANDLER_FAILURE_STREAM_LENGTH = 4_000;
const BUILT_IN_TEXT_ATTACHMENT_MAX_BYTES = 1_000_000;
function getOrCreateInboundHandlerRegistry() {
    const existing = globalThis[INBOUND_HANDLER_REGISTRY_KEY];
    if (existing &&
        typeof existing === "object" &&
        existing !== null &&
        "handlers" in existing &&
        existing.handlers instanceof Map) {
        return existing;
    }
    const registry = {
        handlers: new Map(),
    };
    globalThis[INBOUND_HANDLER_REGISTRY_KEY] =
        registry;
    return registry;
}
export function registerTelegramInboundHandler(kind, handler) {
    const normalizedKind = kind.trim() || "*";
    const registry = getOrCreateInboundHandlerRegistry();
    const list = registry.handlers.get(normalizedKind) ?? [];
    list.push(handler);
    registry.handlers.set(normalizedKind, list);
    return () => {
        const updated = registry.handlers.get(normalizedKind) ?? [];
        const index = updated.indexOf(handler);
        if (index !== -1) {
            updated.splice(index, 1);
            registry.handlers.set(normalizedKind, updated);
        }
    };
}
function getTelegramInboundProgrammaticHandlers(kind) {
    const registry = getOrCreateInboundHandlerRegistry();
    return [
        ...(registry.handlers.get(kind) ?? []),
        ...(kind === "*" ? [] : (registry.handlers.get("*") ?? [])),
    ];
}
export function clearTelegramInboundHandlers() {
    getOrCreateInboundHandlerRegistry().handlers.clear();
}
function truncateTelegramInboundText(text, maxLength) {
    if (text.length <= maxLength)
        return text;
    return `${text.slice(0, maxLength).trimEnd()}… [truncated ${text.length - maxLength} chars]`;
}
function truncateTelegramInboundOutput(text) {
    return truncateTelegramInboundText(text, MAX_INBOUND_HANDLER_OUTPUT_LENGTH);
}
function truncateTelegramInboundFailureStream(text) {
    return truncateTelegramInboundText(text.trimEnd(), MAX_INBOUND_HANDLER_FAILURE_STREAM_LENGTH);
}
function normalizeInboundProgrammaticHandlerText(result) {
    const text = typeof result === "string" ? result : result?.text;
    const normalized = text?.trim();
    return normalized ? truncateTelegramInboundOutput(normalized) : undefined;
}
function normalizeStringList(value) {
    if (Array.isArray(value)) {
        return value
            .map(String)
            .map((item) => item.trim())
            .filter(Boolean);
    }
    if (typeof value === "string" && value.trim())
        return [value.trim()];
    return [];
}
function matchesWildcard(pattern, value) {
    if (!value)
        return false;
    const normalizedPattern = pattern.toLowerCase();
    const normalizedValue = value.toLowerCase();
    if (normalizedPattern === "*")
        return true;
    const escaped = normalizedPattern
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\\\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(normalizedValue);
}
function handlerHasSelectors(handler) {
    return (normalizeStringList(handler.match).length > 0 ||
        normalizeStringList(handler.mime).length > 0 ||
        normalizeStringList(handler.type).length > 0);
}
function matchesAnyPattern(patterns, value) {
    return patterns.some((pattern) => matchesWildcard(pattern, value));
}
function isTelegramTextMimeType(mimeType) {
    return matchesWildcard("text/*", mimeType);
}
export function telegramInboundHandlerMatchesFile(handler, file) {
    if (!handlerHasSelectors(handler))
        return true;
    const matchPatterns = normalizeStringList(handler.match);
    const mimePatterns = normalizeStringList(handler.mime);
    const typePatterns = normalizeStringList(handler.type);
    if (matchesAnyPattern(mimePatterns, file.mimeType))
        return true;
    if (matchesAnyPattern(typePatterns, file.kind))
        return true;
    if (matchesAnyPattern(matchPatterns, file.mimeType))
        return true;
    return matchesAnyPattern(matchPatterns, file.kind);
}
// Check whether a glob admits a valid audio MIME type rather than sampling formats.
function canMatchAudioMime(pattern) {
    const [mediaRange = ""] = pattern.toLowerCase().split(";", 1);
    const [major = "", subtype, extra] = mediaRange.trimEnd().split("/");
    const token = /^[a-z0-9*][a-z0-9!#$&^_.+*-]*$/u;
    if (subtype !== undefined) {
        return extra === undefined && matchesWildcard(major, "audio") && token.test(subtype);
    }
    // With no literal slash, a wildcard must account for the slash in audio/…
    const star = major.indexOf("*");
    return star >= 0 && token.test(major) && "audio/".startsWith(major.slice(0, star));
}
export function telegramInboundHandlerCanMatchAudio(handler) {
    if (handler.output === "video-parts")
        return false;
    return ["voice", "audio"].some((kind) => telegramInboundHandlerMatchesFile(handler, { path: "", kind })) ||
        [...normalizeStringList(handler.mime), ...normalizeStringList(handler.match)].some(canMatchAudioMime);
}
function findTelegramInboundHandlers(handlers, file) {
    if (!Array.isArray(handlers))
        return [];
    return handlers.filter((handler) => !!handler &&
        typeof handler === "object" &&
        (handler.output !== "video-parts" || file.mimeType?.toLowerCase() === "video/mp4") &&
        telegramInboundHandlerMatchesFile(handler, file));
}
function hasInboundFilePlaceholder(value) {
    return /\{file\}/.test(value);
}
function getTelegramInboundHandlerTemplateValues(file, text = "") {
    return {
        file: file.path,
        mime: file.mimeType ?? "",
        text,
        type: file.kind ?? "",
    };
}
function buildTelegramInboundTemplateInvocation(handler, file, cwd, appendFileIfMissing = true) {
    const values = getTelegramInboundHandlerTemplateValues(file);
    const templateConfig = normalizeCommandTemplateConfig(handler);
    const hadFilePlaceholder = typeof templateConfig.template === "string"
        ? hasInboundFilePlaceholder(templateConfig.template)
        : false;
    const invocation = buildCommandTemplateInvocation(handler, values, cwd, {
        emptyMessage: "Inbound handler template is empty",
        missingLabel: "inbound handler template",
    });
    if (appendFileIfMissing && !hadFilePlaceholder)
        invocation.args.push(file.path);
    return invocation;
}
export function buildTelegramInboundHandlerInvocation(handler, file, cwd, appendFileIfMissing = true) {
    const { template } = normalizeCommandTemplateConfig(handler);
    if (!template)
        throw new Error("Inbound handler template is required");
    return buildTelegramInboundTemplateInvocation(handler, file, cwd, appendFileIfMissing);
}
function getTelegramInboundHandlerTimeout(handler) {
    return (getCommandTemplateConfiguredTimeout(handler) ??
        DEFAULT_INBOUND_HANDLER_TIMEOUT_MS);
}
function getTelegramInboundHandlerKind(handler) {
    if (Array.isArray(handler.template))
        return "composition";
    if (handler.template)
        return "template";
    return "unknown";
}
function formatTelegramInboundHandlerFailure(result) {
    const parts = [
        `Inbound handler exited with code ${result.code}${result.killed ? " (killed)" : ""}`,
    ];
    if (result.stderr.trim())
        parts.push(`stderr:\n${truncateTelegramInboundFailureStream(result.stderr)}`);
    if (result.stdout.trim())
        parts.push(`stdout:\n${truncateTelegramInboundFailureStream(result.stdout)}`);
    return parts.join("\n\n");
}
function getTelegramInboundHandlerRetryOptions(handler, values, cwd, timeout, deps) {
    if (typeof handler !== "object" || handler.retry === undefined)
        return {};
    const recover = createCommandTemplateRecovery(handler, values, {
        cwd,
        timeout,
        execCommand: deps.execCommand,
    });
    return {
        retry: resolveCommandTemplateNumericField(handler.retry, {}, "retry"),
        ...(recover ? { recover } : {}),
    };
}
async function executeTelegramInboundHandlerInvocation(handler, file, cwd, deps, appendFileIfMissing = true, timeout = getTelegramInboundHandlerTimeout(handler), stdin) {
    const invocation = buildTelegramInboundHandlerInvocation(handler, file, cwd, appendFileIfMissing);
    const result = await deps.execCommand(invocation.command, invocation.args, {
        cwd,
        timeout,
        ...getTelegramInboundHandlerRetryOptions(handler, getTelegramInboundHandlerTemplateValues(file), cwd, timeout, deps),
        ...(stdin !== undefined ? { stdin } : {}),
    });
    if (result.code !== 0)
        throw new Error(formatTelegramInboundHandlerFailure(result));
    return truncateTelegramInboundOutput(result.stdout);
}
function getTelegramTextHandlerFile() {
    return {
        path: "",
        fileName: "message.txt",
        mimeType: "text/plain",
        kind: "text",
        isImage: false,
    };
}
function findTelegramTextHandlers(handlers) {
    if (!Array.isArray(handlers))
        return [];
    const textFile = getTelegramTextHandlerFile();
    return handlers.filter((handler) => !!handler &&
        typeof handler === "object" &&
        handler.output !== "video-parts" &&
        handlerHasSelectors(handler) &&
        telegramInboundHandlerMatchesFile(handler, textFile));
}
function buildTelegramTextHandlerInvocation(handler, text, cwd) {
    const values = getTelegramInboundHandlerTemplateValues(getTelegramTextHandlerFile(), text);
    const { template } = normalizeCommandTemplateConfig(handler);
    if (!template)
        throw new Error("Text handler template is required");
    return buildCommandTemplateInvocation(handler, values, cwd, {
        emptyMessage: "Text handler template is empty",
        missingLabel: "text handler template",
    });
}
async function executeTelegramTextHandlerInvocation(handler, text, cwd, deps, timeout = getTelegramInboundHandlerTimeout(handler)) {
    const invocation = buildTelegramTextHandlerInvocation(handler, text, cwd);
    const result = await deps.execCommand(invocation.command, invocation.args, {
        cwd,
        timeout,
        stdin: text,
        ...getTelegramInboundHandlerRetryOptions(handler, getTelegramInboundHandlerTemplateValues(getTelegramTextHandlerFile(), text), cwd, timeout, deps),
    });
    if (result.code !== 0)
        throw new Error(formatTelegramInboundHandlerFailure(result));
    return truncateTelegramInboundOutput(result.stdout);
}
async function executeTelegramTextHandler(handler, text, cwd, deps) {
    const steps = getCommandTemplateCompositionSteps(handler);
    if (steps.length === 0) {
        return (await executeTelegramTextHandlerInvocation(handler, text, cwd, deps)).trim();
    }
    const startedAt = Date.now();
    let output = text;
    for (const [index, step] of steps.entries()) {
        if (!shouldRunCommandTemplateConfig(step, getTelegramInboundHandlerTemplateValues(getTelegramTextHandlerFile(), output)))
            continue;
        try {
            output = await executeTelegramTextHandlerInvocation(step, output, cwd, deps, getCommandTemplateStepTimeout(getTelegramInboundHandlerTimeout(handler), step, index === 0 ? undefined : Date.now() - startedAt));
        }
        catch (error) {
            if (typeof step === "object" && step.failure === "root")
                throw error;
            output = "";
        }
        if (index > 0 && !output)
            output = text;
    }
    return output.trim();
}
async function processTelegramTextHandlers(options) {
    if (!options.rawText)
        return options.rawText;
    let text = options.rawText;
    for (const handler of findTelegramTextHandlers(options.handlers)) {
        options.assertCurrent?.();
        try {
            // An unresolvable guard fails only this handler, like its command would.
            if (!shouldRunCommandTemplateConfig(handler, getTelegramInboundHandlerTemplateValues(getTelegramTextHandlerFile(), text)))
                continue;
            const output = await executeTelegramTextHandler(handler, text, options.cwd, options);
            if (output)
                text = output;
        }
        catch (error) {
            options.assertCurrent?.();
            options.recordRuntimeEvent?.("inbound-text-handler", error, {
                handler: getTelegramInboundHandlerKind(handler),
            });
        }
        options.assertCurrent?.();
    }
    for (const handler of getTelegramInboundProgrammaticHandlers("text")) {
        options.assertCurrent?.();
        let output;
        try {
            output = normalizeInboundProgrammaticHandlerText(await handler({ kind: "text", text, mimeType: "text/plain" }, { cwd: options.cwd }));
        }
        catch (error) {
            options.assertCurrent?.();
            options.recordRuntimeEvent?.("inbound-programmatic-handler", error, {
                kind: "text",
            });
        }
        options.assertCurrent?.();
        if (output)
            text = output;
    }
    return text;
}
function isTelegramVoiceLikeFile(file) {
    return (file.kind === "voice" ||
        file.kind === "audio" ||
        matchesWildcard("audio/*", file.mimeType));
}
async function processTelegramFileWithProgrammaticHandlers(file, options) {
    const kind = file.kind || "*";
    for (const handler of getTelegramInboundProgrammaticHandlers(kind)) {
        options.assertCurrent?.();
        let output;
        try {
            output = normalizeInboundProgrammaticHandlerText(await handler({
                kind,
                file,
                mimeType: file.mimeType,
            }, { cwd: options.cwd }));
        }
        catch (error) {
            options.assertCurrent?.();
            options.recordRuntimeEvent?.("inbound-programmatic-handler", error, {
                fileName: file.fileName || basename(file.path),
                kind,
            });
        }
        options.assertCurrent?.();
        if (output)
            return output;
    }
    return undefined;
}
async function transcribeTelegramVoiceFileWithProviders(file, options) {
    if (!isTelegramVoiceLikeFile(file))
        return undefined;
    for (const provider of getTelegramVoiceTranscriptionProviders()) {
        options.assertCurrent?.();
        let text;
        try {
            const result = await provider(file, {});
            text = typeof result === "string" ? result : result?.text;
        }
        catch (error) {
            options.assertCurrent?.();
            options.recordRuntimeEvent?.("voice-transcription-provider", error, {
                fileName: file.fileName || basename(file.path),
            });
        }
        options.assertCurrent?.();
        if (text?.trim())
            return truncateTelegramInboundOutput(text.trim());
    }
    return undefined;
}
async function readBuiltInTelegramTextAttachment(file) {
    if (!isTelegramTextMimeType(file.mimeType))
        return undefined;
    const content = await readFile(file.path, "utf8");
    const normalized = content.trim();
    if (!normalized ||
        Buffer.byteLength(normalized, "utf8") > BUILT_IN_TEXT_ATTACHMENT_MAX_BYTES) {
        return undefined;
    }
    const name = file.fileName || basename(file.path);
    return truncateTelegramInboundOutput(`[${name}]\n${normalized}`);
}
async function executeTelegramInboundHandler(handler, file, cwd, deps) {
    const steps = getCommandTemplateCompositionSteps(handler);
    if (steps.length === 0) {
        const output = await executeTelegramInboundHandlerInvocation(handler, file, cwd, deps);
        return output.trim();
    }
    const startedAt = Date.now();
    const values = getTelegramInboundHandlerTemplateValues(file);
    let output = "";
    let started = false;
    for (const step of steps) {
        if (!shouldRunCommandTemplateConfig(step, values))
            continue;
        const first = !started;
        started = true;
        try {
            output = await executeTelegramInboundHandlerInvocation(step, file, cwd, deps, false, getCommandTemplateStepTimeout(getTelegramInboundHandlerTimeout(handler), step, first ? undefined : Date.now() - startedAt), first ? undefined : output);
        }
        catch (error) {
            if (typeof step === "object" && step.failure === "root")
                throw error;
            output = "";
        }
    }
    return output.trim();
}
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_RGB8 = Buffer.from([8, 2, 0, 0, 0]);
const MAX_VIDEO_PART_CHUNKS = 128;
const MAX_VIDEO_FRAME_SCAN_BYTES = 32 * 1024 * 1024;
const inflateVideoFrame = promisify(inflate);
async function validateVideoFrame(bytes) {
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
        return false;
    let rows = 0;
    let stride = 0;
    let dataEnded = false;
    const data = [];
    let offset = PNG_SIGNATURE.length;
    for (let count = 0; count < MAX_VIDEO_PART_CHUNKS && offset + 12 <= bytes.length; count++) {
        const length = bytes.readUInt32BE(offset);
        const kind = bytes.toString("ascii", offset + 4, offset + 8);
        const start = offset + 8;
        const end = start + length;
        if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
            return false;
        if (count === 0 && kind !== "IHDR")
            return false;
        if (kind === "IHDR") {
            if (count !== 0 || length !== 13 || !bytes.subarray(start + 8, end).equals(PNG_RGB8))
                return false;
            const width = bytes.readUInt32BE(start);
            rows = bytes.readUInt32BE(start + 4);
            stride = width * 3 + 1;
            if (!width || !rows || rows * stride > MAX_VIDEO_FRAME_SCAN_BYTES)
                return false;
        }
        else if (kind === "IDAT") {
            if (dataEnded)
                return false;
            data.push(bytes.subarray(start, end));
        }
        else if (kind === "IEND") {
            if (length !== 0 || !data.length || end + 4 !== bytes.length)
                return false;
            const scan = await inflateVideoFrame(Buffer.concat(data), { maxOutputLength: rows * stride }).catch(() => undefined);
            if (scan?.length !== rows * stride)
                return false;
            for (let row = 0; row < scan.length; row += stride)
                if (scan[row] > 4)
                    return false;
            return true;
        }
        else {
            if ((bytes[offset + 4] & 32) === 0 && kind !== "PLTE")
                return false;
            if (data.length)
                dataEnded = true;
        }
        offset = end + 4;
    }
    return false;
}
function validateVideoAudio(bytes) {
    if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
        bytes.toString("ascii", 8, 12) !== "WAVE")
        return false;
    let offset = 12;
    let blockAlign = 0;
    let hasData = false;
    for (let count = 0; count < MAX_VIDEO_PART_CHUNKS && offset + 8 <= bytes.length; count++) {
        const kind = bytes.toString("ascii", offset, offset + 4);
        const length = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        offset = start + length + (length % 2);
        if (offset > bytes.length)
            return false;
        if (kind === "fmt ") {
            if (blockAlign || length < 16 || bytes.readUInt16LE(start) !== 1)
                return false;
            const channels = bytes.readUInt16LE(start + 2);
            const sampleRate = bytes.readUInt32LE(start + 4);
            const bits = bytes.readUInt16LE(start + 14);
            blockAlign = bytes.readUInt16LE(start + 12);
            if (!channels || !sampleRate || ![8, 16, 24, 32].includes(bits) ||
                blockAlign !== channels * (bits / 8) || bytes.readUInt32LE(start + 8) !== sampleRate * blockAlign)
                return false;
        }
        else if (kind === "data") {
            if (!blockAlign || !length || length % blockAlign !== 0)
                return false;
            hasData = true;
        }
    }
    return hasData && offset === bytes.length;
}
function inspectVideoPartPath(path) {
    return lstat(path).catch((error) => {
        if (error.code !== "ENOENT")
            throw error;
        return undefined;
    });
}
async function validateVideoPart(path, image) {
    const entry = await inspectVideoPartPath(path);
    const maxBytes = (image ? 8 : 16) * 1024 * 1024;
    if (!entry?.isFile() || entry.nlink !== 1 || entry.size < 12 || entry.size > maxBytes)
        return false;
    const file = await open(path, "r");
    try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size)
            return false;
        const bytes = Buffer.alloc(opened.size);
        if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length)
            return false;
        return image ? await validateVideoFrame(bytes) : validateVideoAudio(bytes);
    }
    finally {
        await file.close();
    }
}
function createVideoPart(path, sourcePath, kind, mimeType) {
    return { path, fileName: basename(path), derivedFromPath: sourcePath, kind, mimeType, isImage: kind === "photo" };
}
async function removeVideoPart(path, deps) {
    await rm(path, { force: true }).catch((error) => deps.recordRuntimeEvent?.("inbound-video-part-cleanup", error));
}
async function publishTelegramVideoParts(sourcePath, parts, deps) {
    const { dir, name } = parse(sourcePath);
    let occupied;
    let index = 1;
    const stemAt = (suffix) => suffix === 1 ? name : `${name}-${suffix}`;
    // Scan existing names only after the first collision. Bound races, not the
    // maximum suffix: retained files can already occupy many consecutive names.
    for (let attempt = 0; attempt < 32; attempt++, index++) {
        deps.assertCurrent?.();
        while (occupied?.has(`${stemAt(index).toLowerCase()}.png`) ||
            occupied?.has(`${stemAt(index).toLowerCase()}.wav`))
            index++;
        const stem = join(dir, stemAt(index));
        if ((await Promise.all([".png", ".wav"].map((extension) => inspectVideoPartPath(stem + extension)))).some(Boolean)) {
            occupied ??= new Set((await readdir(dir || ".")).map((entry) => entry.toLowerCase()));
            continue;
        }
        const copied = [];
        try {
            for (const part of parts) {
                deps.assertCurrent?.();
                const path = stem + extname(part.path);
                // Preflight selects a common stem; the filesystem resolves any race without overwriting.
                await copyFile(part.path, path, constants.COPYFILE_EXCL);
                copied.push({ ...part, path, fileName: basename(path) });
            }
            deps.assertCurrent?.();
            return copied;
        }
        catch (error) {
            for (const part of copied)
                await removeVideoPart(part.path, deps);
            if (error.code !== "EEXIST")
                throw error;
            deps.assertCurrent?.();
            occupied ??= new Set((await readdir(dir || ".")).map((entry) => entry.toLowerCase()));
        }
    }
    throw new Error("Could not allocate unused names for the extracted video parts.");
}
async function executeTelegramVideoPartsHandler(handler, file, cwd, deps) {
    // The converter may overwrite only its invocation-local scratch targets.
    const prefix = join(parse(file.path).dir, `video-parts-${randomUUID()}`);
    const frame = `${prefix}-first-frame.png`;
    const audio = `${prefix}-audio.wav`;
    const parts = [];
    try {
        await executeTelegramInboundHandler({ ...handler, defaults: { ...handler.defaults, frame, audio } }, file, cwd, deps);
        deps.assertCurrent?.();
        for (const part of [
            createVideoPart(frame, file.path, "photo", "image/png"),
            createVideoPart(audio, file.path, "audio", "audio/wav"),
        ]) {
            const valid = await validateVideoPart(part.path, part.isImage).catch((error) => {
                deps.recordRuntimeEvent?.("inbound-video-part", error, { kind: part.kind });
                return false;
            });
            deps.assertCurrent?.();
            if (valid)
                parts.push(part);
        }
        if (!parts.length)
            throw new Error("Video handler produced no valid PNG or WAV.");
        return await publishTelegramVideoParts(file.path, parts, deps);
    }
    finally {
        await Promise.all([frame, audio].map((path) => removeVideoPart(path, deps)));
    }
}
export async function processTelegramInboundHandlers(options) {
    const execCommand = (...args) => {
        options.assertCurrent?.();
        return options.execCommand(...args);
    };
    const rawText = await processTelegramTextHandlers({
        rawText: options.rawText,
        handlers: options.handlers,
        cwd: options.cwd,
        execCommand,
        recordRuntimeEvent: options.recordRuntimeEvent,
        assertCurrent: options.assertCurrent,
    });
    const promptFiles = [...options.files];
    const pending = [...options.files];
    const outputs = [];
    for (const file of pending) {
        options.assertCurrent?.();
        let hasOutput = false;
        const handlers = findTelegramInboundHandlers(options.handlers, file);
        for (const handler of handlers) {
            try {
                if (!shouldRunCommandTemplateConfig(handler, getTelegramInboundHandlerTemplateValues(file)))
                    continue;
                if (handler.output === "video-parts") {
                    const parts = await executeTelegramVideoPartsHandler(handler, file, options.cwd, { ...options, execCommand });
                    promptFiles.push(...parts);
                    const audio = parts.find((part) => part.kind === "audio");
                    if (audio)
                        pending.push(audio);
                    hasOutput = true;
                    break;
                }
                const output = await executeTelegramInboundHandler(handler, file, options.cwd, { execCommand });
                options.assertCurrent?.();
                if (output) {
                    outputs.push({ file, output, handler });
                    hasOutput = true;
                }
                break;
            }
            catch (error) {
                options.assertCurrent?.();
                options.recordRuntimeEvent?.("inbound-handler", error, {
                    fileName: file.fileName || basename(file.path),
                    handler: getTelegramInboundHandlerKind(handler),
                });
            }
        }
        if (!hasOutput) {
            try {
                const output = await processTelegramFileWithProgrammaticHandlers(file, options);
                if (output) {
                    outputs.push({ file, output, handler: { type: "programmatic" } });
                    hasOutput = true;
                }
            }
            catch (error) {
                options.assertCurrent?.();
                options.recordRuntimeEvent?.("inbound-programmatic-handler", error, {
                    fileName: file.fileName || basename(file.path),
                });
            }
        }
        options.assertCurrent?.();
        if (!hasOutput) {
            try {
                const output = await transcribeTelegramVoiceFileWithProviders(file, options);
                if (output) {
                    outputs.push({ file, output, handler: { type: "voice-provider" } });
                    hasOutput = true;
                }
            }
            catch (error) {
                options.assertCurrent?.();
                options.recordRuntimeEvent?.("voice-transcription-provider", error, {
                    fileName: file.fileName || basename(file.path),
                });
            }
        }
        if (!hasOutput) {
            try {
                const output = await readBuiltInTelegramTextAttachment(file);
                if (output)
                    outputs.push({ file, output, handler: { type: "text" } });
            }
            catch (error) {
                options.recordRuntimeEvent?.("inbound-handler", error, {
                    fileName: file.fileName || basename(file.path),
                    handler: "built-in-text",
                });
            }
        }
    }
    options.assertCurrent?.();
    return {
        rawText,
        promptFiles,
        handlerOutputs: outputs.map((output) => output.output),
        handledFiles: outputs,
    };
}
export function createTelegramInboundHandlerRuntime(deps) {
    return {
        process: (files, rawText, ctx, assertCurrent) => processTelegramInboundHandlers({
            files,
            rawText,
            assertCurrent,
            handlers: deps.getHandlers(),
            cwd: deps.getCwd(ctx),
            execCommand: deps.execCommand,
            recordRuntimeEvent: deps.recordRuntimeEvent,
        }),
    };
}
