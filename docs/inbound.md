# Inbound Handlers

`pi-telegram` can run ordered inbound handlers before a Telegram turn enters the Pi queue. Inbound handlers are the provider-neutral Telegram → Pi transformation bus for raw text and downloaded media/files. Extensions can also register programmatic inbound handlers with `registerTelegramInboundHandler()`, and voice extensions can register STT providers as a zero-config fallback for Telegram voice/audio files.

This document is the local inbound adaptation of the portable [Command Template Standard](./command-templates.md). It is also the canonical home for the legacy `attachmentHandlers` compatibility config.

## Config Shape

Prefer `inboundHandlers` for new configs:

```json
{
  "inboundHandlers": [
    {
      "type": "text",
      "template": "/path/to/translate --lang {lang=en} --text \"{text}\""
    },
    {
      "type": "voice",
      "template": [
        "/path/to/stt --file {file} --lang {lang=ru}",
        "/path/to/translate-stdin --lang {lang=en}"
      ]
    },
    {
      "mime": "application/pdf",
      "template": "/path/to/pdf-to-text --file {file}"
    }
  ]
}
```

Legacy `telegram.json` files may still define `attachmentHandlers` for media/file preprocessing:

```json
{
  "attachmentHandlers": [
    {
      "type": "voice",
      "template": "/path/to/stt1 --file {file} --lang {lang=ru}"
    },
    {
      "mime": "audio/*",
      "template": "/path/to/stt2 --file {file} --lang {lang=ru}"
    }
  ]
}
```

At runtime, `attachmentHandlers` is appended after `inboundHandlers`. Existing configs continue to work, while new configs should use `inboundHandlers`.

Handlers match by optional `type`, `mime`, or `match`. `mime` and `type` are independent selectors: if `mime` is present, `type` is not required. Wildcards such as `audio/*` or `text/*` are accepted. Each matching handler must provide `template`; a string is one command, and an array is ordered composition. Top-level `args` and `defaults` apply to composed steps unless a step defines private values. The command-template default timeout applies automatically. Use `template: [...]` for composition; the old local `pipe` alias is removed in 0.13.0. A falsy root `when` skips that handler: inbound and voice selection continue with the next matching handler, while a text transform passes its input through unchanged. A falsy `when` on a composed step, or on any enclosing composition node, skips that step and passes the previous output on. `recover` runs only between failed `retry` attempts of the node that declares it; its output is ignored and a recovery failure stops further retries. `parallel` and `delay` are not executed by these handlers.

`defaults` may provide additional placeholder values such as `{lang}` or `{model}`. `args` is only a string-array declaration of supported placeholders; defaults belong in `defaults` or inline placeholders such as `{lang=ru}`. Examples prefer explicit flag-style CLIs such as `--file {file}` and `--lang {lang=ru}` for readability, but positional forms such as `/path/to/stt {file} {lang=ru} {model=voxtral-mini-latest}` are equally valid when the target script supports them.

## Text Handlers

`type: "text"` handlers transform raw Telegram text before prompt construction. Raw Telegram text also has synthetic `mime: "text/plain"`, so a handler can match it with `type: "text"`, `mime: "text/plain"`, `mime: "text/*"`, or `match: "text/plain"`. The source text is provided on stdin and as `{text}`. Successful non-empty stdout replaces the current text and is passed to the next matching text handler. Empty stdout, non-zero exit, or handler failure keeps the previous text and records diagnostics.

Built-in placeholders for text handlers:

| Placeholder | Value |
| --- | --- |
| `{text}` | Current text |
| `{mime}` | `text/plain` |
| `{type}` | `text` |

## Media/File Handlers

Media/file handlers keep the legacy attachment-handler behavior: downloaded files are matched by `mime`, `type`, or `match`, then each file runs the first successful matching handler. Attachments from a replied-to message use the same handler/provider pipeline independently; their `[outputs|from:…]` section remains inside that `[reply]` context after its attachment list instead of being attributed to the current message. Downloaded files with `mime: "text/plain"` or any `text/*` MIME type have a built-in fail-open handler that reads UTF-8 content into `[outputs]` when no configured handler produced output. Composition is useful for pipelines such as voice transcription followed by machine translation, so the agent receives translated `[outputs]` instead of the raw STT language.

Built-in placeholders for media/file handlers:

| Placeholder | Value |
| --- | --- |
| `{file}` | Downloaded file path |
| `{mime}` | MIME type if known |
| `{type}` | Kind: `voice`, `audio`, `document`, or `photo` |
| `{text}` | Empty string |

If a top-level one-step media handler template has no `{file}` placeholder, the downloaded file path is appended as the last command arg as a one-step handler convenience. Composition steps are plain command templates and do not receive implicit file-path args; include `{file}` explicitly where needed.

### Video Notes And MP4 Preprocessing

Telegram video notes (round videos) enter the same download and prompt path as other MP4 files. With no handler configured, the original is available under `[attachments]`; FFmpeg is not required to receive it.

To extract the first decoded frame and audio locally, install FFmpeg and merge this entry into the `inboundHandlers` array in your existing `telegram.json`. Put it before other handlers that would claim the same MP4 files. Keep the rest of the configuration, including profiles and credentials. Use FFmpeg from `PATH` or set the entry's `defaults.ffmpeg` to an absolute path (escape backslashes in JSON on Windows). The entry applies to all `video/mp4` attachments, not only video notes, and executes without a shell on Windows, macOS, and Linux.

```json
{
  "inboundHandlers": [
    {
      "mime": "video/mp4",
      "output": "video-parts",
      "defaults": { "ffmpeg": "ffmpeg" },
      "timeout": 30000,
      "template": [
        "{ffmpeg} -hide_banner -loglevel error -nostdin -y -i {file} -map 0:v:0 -frames:v 1 -pix_fmt rgb24 -c:v png -threads:v 1 -update 1 {frame}",
        "{ffmpeg} -hide_banner -loglevel error -nostdin -y -i {file} -map 0:a:0 -vn -ac 1 -ar 16000 -c:a pcm_s16le {audio}"
      ]
    }
  ]
}
```

The opt-in `output: "video-parts"` mode supplies two invocation-specific output path placeholders: `{frame}` for a non-interlaced RGB8 PNG and `{audio}` for a PCM WAV. The example runs the two extraction steps independently so a silent video still produces its frame. Output paths printed to stdout are not imported. The bridge checks these exact files (8 MiB for PNG with at most 32 MiB of decoded scanlines, 16 MiB for WAV); it keeps each valid result and leaves the original MP4 available even if neither extraction succeeds. The published PNG and WAV use the source's basename, changing only the extension (for example, `video-bot-123.mp4`, `video-bot-123.png`, `video-bot-123.wav`). If a derived name already exists, both new parts take the next free numbered stem, such as `video-bot-123-2`, without replacing earlier attachments. A frame from the current input is included as an image as well as a local attachment. For QR codes, center the code before recording; the handler does not inspect later frames.

The generated WAV enters the existing inbound audio pipeline once, with `type: "audio"` and `mime: "audio/wav"`: for example, use an existing `audio/*` STT handler or a registered provider that accepts WAV. A handler matching only `type: "voice"` does not match it. When audio preprocessing returns text, it appears only in `[outputs]`, not as a separate attachment. `[attachments]` retains the source MP4 and the PNG and WAV that were successfully extracted. These files follow the normal attachment scratch lifetime. FFmpeg never needs a cloud service; an explicitly configured STT handler or provider may use one.

## Agent Setup Guidance

At the start of agent work, a connected Pi session projects a short Markdown description of the current media handler setup: the `[tg-media]` block followed by a list. It reports command-handler counts, whether MP4 extraction is configured, and whether there is a registered transcription provider or an audio rule that explicitly declares `purpose: "transcription"`. It does not expose command templates, credentials, paths, or raw setup flags. These statuses select Markdown guidance rather than becoming metadata in the prompt. A declaration means configured, not verified or executed; use the attachments and outputs actually carried by the turn.

```json
{
  "handlerSetup": {
    "videoParts": null
  }
}
```

This optional block is shared across bot profiles. Track `handlerSetup.videoParts` and `handlerSetup.transcription` independently: omit a field if still unreviewed, and set it to `null` only after a conclusive check found no suitable local implementation. A current matching MP4 rule, declared transcription rule, or registered transcription provider takes precedence over the corresponding negative observation. Remove a negative marker to make that capability eligible for review again, or ask the agent to recheck it explicitly. An audio-matching rule is described as preprocessing, not assumed to be STT.

The summary itself never authorizes setup. On an explicit operator request, the agent can review existing local tools and apply targeted edits using the `telegram-bridge` configuration reference. It does not install dependencies, enable cloud services, or change bot credentials based on the summary. Guest turns do not get a fresh handler summary.

## Ordered Fallbacks

A handler list is ordered. For each downloaded file, matching media/file handlers run in list order and stop after the first successful handler. A composed handler counts as one handler for fallback purposes: if any step fails, the next matching handler is tried.

If a matching handler fails with a non-zero exit code, the runtime records diagnostics and tries the next matching handler. If every matching handler fails, the attachment remains visible in the prompt as a normal local file reference.

## Programmatic Inbound Handlers And STT Fallbacks

Extensions can register programmatic inbound handlers with `registerTelegramInboundHandler(kind, handler)` from `@llblab/pi-telegram/inbound`. This is the code-level counterpart to configured `inboundHandlers`; use it for extension-owned transformations that are not voice-specific.

Voice extensions can register STT providers with `registerTelegramVoiceTranscriptionProvider()` from `@llblab/pi-telegram/voice`. This is the zero-config extension path for voice/audio input: a companion extension can transcribe Telegram voice notes without requiring the operator to write an `inboundHandlers` command template.

Priority stays explicit and predictable:

1. configured `inboundHandlers`
2. legacy `attachmentHandlers`
3. programmatic `registerTelegramInboundHandler(kind, ...)` handlers
4. registered STT providers for `voice`/`audio` files that still have no handler output
5. built-in text-file fallback for text attachments

```ts
import { registerTelegramInboundHandler } from "@llblab/pi-telegram/inbound";
import { registerTelegramVoiceTranscriptionProvider } from "@llblab/pi-telegram/voice";

const disposeInbound = registerTelegramInboundHandler(
  "document",
  async ({ file }) => {
    if (!file?.mimeType?.includes("pdf")) return undefined;
    const text = await extractPdf(file.path);
    return text || undefined;
  },
);

const dispose = registerTelegramVoiceTranscriptionProvider(
  async (file) => {
    if (file.kind !== "voice" && file.kind !== "audio") return undefined;
    const result = await transcribe(file.path);
    return result.text
      ? { text: result.text, language: result.language }
      : undefined;
  },
  { id: "my-stt" },
);
```

A provider can return a plain transcript string, `{ text, language? }`, or `undefined` to pass. Provider output is injected into `[outputs]` exactly like command-template handler output. Programmatic inbound handlers and STT providers are fallbacks only; they do not override operator-configured inbound handlers.

If several programmatic inbound handlers are registered for a kind, they are tried in registration order; the first non-empty output wins for media files, while text handlers transform text sequentially. If several STT providers are registered, they are tried in registration order. The first provider that returns non-empty text wins. Providers that return `undefined` pass; providers that throw are recorded and the next provider is tried. If none produces text, the voice/audio file remains as a normal attachment reference.

## Prompt Output

Local attachments stay in the prompt under `[attachments] <directory>` with relative file entries. They live flat in `<agent-dir>/tmp/pi-telegram/attachments`, named `<kind>-<scope>-<messageId>[-<index>][-<sender file name>|.<ext>]`: `scope` is the bot `@username` (numeric id fallback) in a private chat and the public chat `@username` (unsigned numeric id fallback) in a group or channel; titles never name files. A message id is unique inside its chat, a forward gets a new id, and a repeated delivery of one message maps to the same path; files are published by rename so concurrent writers never expose partial content, and files older than 24 hours are removed by age alone. Successful media/file handler stdout is added under `[outputs]`. For composed media/file handlers, each step receives the previous step's stdout on stdin by default, and stdout from the last successful step is used as the handler output. Empty output and failed handler output are omitted from the prompt text.

Text handler output replaces the prompt text directly and is not duplicated under `[outputs]`.
