# pi-telegram

[![omp status](https://omppackages.com/badge/@llblab/pi-telegram.svg)](https://omppackages.com/packages/@llblab/pi-telegram)

![pi-telegram screenshot](screenshot.png)

**A Telegram companion hub for live Pi sessions.**

`pi-telegram` turns a private Telegram DM into a mobile operator surface for Pi. It accepts prompts, queues work, streams readable previews, delivers final replies and files, exposes safe controls, and lets companion extensions add Telegram-native capabilities without owning a second bot loop.

It is a **runtime adapter**, not a remote terminal. Start or supervise work in the Pi TUI, then continue from Telegram while away from the keyboard. In Threaded Mode, a durable Workspace binding uses Pi's stable public session identity to restore the same Telegram Thread when that session resumes; live instance ownership and the exact Telegram target still authorize routing. The bridge preserves Pi session semantics instead of pretending Telegram is a PTY, shell, process launcher, or session browser. That boundary is the product: Telegram gets safe runtime handles, not raw terminal power.

While connected, Telegram receives intermediate updates and final replies from local Pi work as well as Telegram-originated turns. The `Activity` setting controls whether thinking and tool details are shown. See [Outbound](docs/outbound.md#public-assistant-output) for delivery behavior.

This repository is an actively maintained standalone fork of [`badlogic/pi-telegram`](https://github.com/badlogic/pi-telegram). It started from upstream commit [`cb34008`](https://github.com/badlogic/pi-telegram/commit/cb34008460b6c1ca036d92322f69d87f626be0fc) and has since diverged substantially.

## Install

**Upgrading a shared installation:** stop all Pi instances using the same agent directory, update them together, then restart. The first session moves shared State and logs into `runtime/` using same-filesystem hard links. Do not mix versions or delete files to resolve a conflict. See [storage and recovery](./docs/architecture.md#consolidated-runtime-root).

From npm:

```bash
pi install npm:@llblab/pi-telegram
```

From git:

```bash
pi install git:github.com/llblab/pi-telegram
```

Pi loads Telegram Skills through its package manifest. [Raw checkouts](./docs/public-api.md#skill-discovery) can contribute missing bridge Skills. Explanations and HTML artifacts remain supported through independently installed tools; Telegram delivers requested files.

Requires Pi `1.0.0` or newer. Pi is the only officially supported host.

## Quick Start

### 1. Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather). BotFather's chat commands and Mini App are different surfaces; Telegram Desktop supports the Mini App through **Open App** / **Menu** in the BotFather profile.
2. Run `/newbot`.
3. Pick a name and username.
4. Copy the bot token.

### 2. Configure Pi

Run this inside Pi:

```bash
/telegram-setup
```

Paste the bot token or accept the saved one. If you set a [token environment variable](#environment-configuration), setup can save a reference such as `$TELEGRAM_BOT_TOKEN` instead of copying the secret. Use `/telegram-setup <name>` to add another bot. Setup offers a saved token first. The bare commands use the `default` profile. You can keep different bots for different projects while sharing preferences such as voice, activity and time display.

### 3. Connect this Pi instance and its active session

```bash
/telegram-connect
```

Use `/telegram-connect <profile>` for a named bot. Pi completes saved profile names. Classic mode connects one Pi instance per bot. Confirming takeover in a second Pi moves the connection there. The first Pi keeps its queued work but can no longer send Telegram replies. A lost delivery acknowledgement does not make an accepted prompt eligible for a second dispatch. In [Threaded Mode](#threaded-mode-and-multi-instance-bus), connect several instances to the same bot and switch between them in Telegram.

Resume with `pi -c` to return to a remembered Thread. In a connected instance, `/resume` switches to the destination session’s Thread. `/new`, `/fork` and `/reload` keep the active profile for file-backed sessions. For an unrelated new session, connect explicitly.

**Recovery:** Reconnecting can [reset damaged shared state](./docs/architecture.md#damaged-state-reset-operator-approved) across all profiles. This forgets runtime connections, not your configuration, Pi history or Telegram tabs.

If [Thread creation was interrupted](./docs/architecture.md#explicit-connection-recovery), reconnecting may leave an extra tab. Check `/telegram-status --debug` before retrying.

The prompt queue is session-local. Before a reload or restart, let it drain or knowingly accept losing waiting work and re-send what still matters afterwards; nothing is replayed automatically.

If another client is polling the same bot, stop that client and reconnect. See [Runtime Ownership](./docs/architecture.md#runtime-ownership).

### 4. Pair your Telegram account

Open the bot DM and send:

```text
/start
```

**Keep the bot private and send `/start` immediately.** The first account to pair becomes the owner. To restrict pairing in advance, use BotFather’s access controls where available, or set `profiles.default.allowedUserId` to your numeric Telegram ID in `~/.pi/agent/telegram.json`. Preserve the saved `botToken` and other settings:

```json
{
  "profiles": {
    "default": {
      "botToken": "<existing-token>",
      "allowedUserId": 123456789
    }
  }
}
```

### 5. Enable optional bot capabilities in BotFather

Enable the optional capabilities the bridge needs in the [@BotFather](https://t.me/BotFather) Mini App. On Telegram Desktop, open the BotFather profile and use **Open App** / **Menu**, select the configured bot, open **Settings**, and toggle **Threaded Mode** there rather than relying only on the inline chat-command interface. The bridge does not fail loudly when a capability is off; the feature simply never triggers.

1. Enable guest mode so the bot can answer mentions and replies in chats where it is not a member.
2. Enable private-chat Threaded Mode; when it is available, one live instance becomes the profile's leader and later visible Pi instances register as followers. Without it, the bridge stays in classic single-owner DM mode.
3. Make the bot an administrator in any chat where the queue reaction shortcuts should work. Reaction updates require admin rights, so the shortcuts silently do nothing in non-admin chats; private chats deliver reactions without admin rights.

## What It Feels Like

- Start a task in the terminal, walk away, and keep supervising it from your phone.
- Send another prompt while Pi is busy; it becomes a queued Telegram turn instead of interrupting the active run.
- Open `/start` to inspect status, model, thinking, settings, prompt templates, and queue controls.
- Send voice, images, files, replies, edits, or media groups; the bridge turns them into Pi context.
- Select a passage before replying to give Pi exactly that passage, even deep in a long Rich message. Ordinary replies include up to the first 4,096 characters instead.
- Ask for an artifact; `telegram_attach` returns it before the turn's separate final text, or through explicit direct Telegram delivery.
- In Threaded Mode, run multiple visible Pi instances through one bot, each with its own Telegram thread.
- Configure named profiles to run independent Telegram bots from the same Pi agent directory without sharing transport or routing state.

## Product Model

| Lens | What `pi-telegram` owns |
| --- | --- |
| Operator companion | A phone-width control surface for the active session of a running Pi instance |
| Runtime adapter | Telegram targets mapped to Pi instances, then into each instance's current session lifecycle, queueing, previews, final replies, and artifacts |
| Telegram UI harness | Menus, settings, callbacks, Rich Markdown, drafts, active status, buttons, voice, and files |
| Multi-instance organism | One leader plus explicit visible followers routed through Telegram private-chat threads |
| Extension platform | Commands, sections, status rows, update handlers, inbound/outbound handlers, and voice providers |
| Safety boundary | No hidden Pi processes, no fake terminal, no PTY tricks, no arbitrary TUI slash-command forwarding |

## Feature Showcase

`pi-telegram` is intentionally broad: it is a Telegram-shaped runtime surface, not only a message relay. This catalogue keeps the practical feature surface visible while detailed contracts stay in `/docs`.

| Surface | What you can do | Why it matters |
| --- | --- | --- |
| Prompt intake | Send text, replies, edits, images, files, albums, voice notes, forwards with adjacent comments, and handler output into Pi. | Telegram becomes a real mobile input surface; one forward-plus-comment gesture stays one attributed prompt even for photo-only forwards. |
| Queue control | Inspect waiting turns, keep or skip stale work, promote important prompts, continue, abort, stop, or force the next queued item. | Long Pi tasks keep running while new mobile prompts stay visible and controllable instead of interrupting or disappearing. |
| Operator menu | Use `/start` for status, prompt templates, model, thinking, settings, queue, extension sections, and diagnostics. | The bot is an operator panel, not a command cheat sheet. |
| Prompt templates | Run Pi prompt templates as Telegram-safe commands such as `/fix_tests`. Set `emoji` and `description` in YAML frontmatter to customize `/start` and `/`. | Reusable local workflows become phone-accessible without exposing arbitrary terminal commands. |
| Model and thinking | Switch model or thinking level from Telegram through safe continuation flows, including an active local/TUI agent run. | Mobile control can stop, switch, and resume in the same session context instead of returning a false busy dead end. |
| Compaction | Confirm `/compact`, show native active status during compaction, and preserve Telegram-owned turn semantics. | Context maintenance is visible and safe from the phone. |
| Draft previews | Show Telegram's native `…typing` indicator whenever the connected instance is doing agent work, or enable Rich Draft previews for streamed answer text. | Local prompts, Telegram turns, and autonomous continuations remain visibly active while draft visibility stays independent from final rendering. |
| Agent failure notices | Every final agent error reported by Pi, even from a terminal or automatic run, triggers a notice in the connected private chat or assigned Thread. | Unknown errors count too. Notices can include a filtered diagnostic or HTTP status. Recoveries and manual stops do not trigger alerts. |
| Activity | Choose `verbose` (default), `thinking`, `tools` or `quiet` in Settings. | Follow progress in expandable messages or receive only the answer. |
| Assistant rendering | Choose Native Rich Markdown or legacy Markdown-to-HTML for final assistant replies. | Renderer compatibility is explicit instead of being conflated with draft previews. |
| Bridge UI rendering | Expand tool results and thinking details when you need them. | Keep the conversation compact and answers easy to find. |
| Inbound files | Download inbound files to the Pi agent temp directory with size limits. | Screenshots, PDFs, datasets, and artifacts enter Pi as inspectable local files. |
| Outbound artifacts | Return generated files through `telegram_attach` before separate active-turn text, or by explicit direct delivery. | Agents send real artifacts in causal order, not as pasted blobs. |
| Voice input | Route audio through configured command-template handlers, programmatic handlers, or STT providers. | Voice notes become usable prompt context. |
| Voice output | Choose `manual`, `mirror`, or `always`; active automatic turns carry one compact `[voice] delivery: automatic voice` line, while explicit `telegram_voice` remains available. | Voice policy stays dynamic and model-legible without duplicating the full action contract in every prompt. |
| Buttons | Use `telegram_button` comments for footer buttons or fenced blocks for native button rows between paragraphs. | Assistant-authored choices become native Telegram interactions. |
| Generative Apps | Install or explicitly replace a reviewed `.mjs` application whose generated JSON button view may mix direct `app::method` actions with ordinary model prompts. | Repeated games, controls, tutors, and adapters compile routine interaction without losing selective model interpretation, explanation, or adaptation. |
| Callback routing | Route known callbacks to the owner extension and unknown callbacks back into Pi. | Companion extensions can build UI without polling Telegram themselves. |
| Threaded Mode | Run one leader plus visible follower Pi instances through named private-chat threads. | One bot can host a local multi-instance Pi organism without hidden process spawning. |
| Group & Guest Access | Choose one active group and control Guest Mode separately with owner reply commands, working placeholders, UI Kit tap protection, dynamic safe-tool narrowing, and ephemeral RAM history. | Share one Pi session safely in group chats or Guest Mode without granting DM, shell, or admin authority. |
| Reroute and restore | Send text, voice, files or albums from `All` and choose a live session. | Reroute forwards the prompt to that session’s Thread. Restore brings the session to the current tab instead. |
| Extension sections | Add menu sections, commands, status rows, settings, callbacks, and delivery helpers from companion extensions. | `pi-telegram` becomes a platform surface for other Pi extensions. |
| Runtime diagnostics | Use `/telegram-status` to check the connection, polling and queue. | See which instance owns the work and whether it is running, waiting or retrying. |
| Safety and ownership | Pair one owner, lock transport, scope targets, and reject fake terminal behavior. | Remote access remains explicit, bounded, and understandable. |

## Core Loop

```text
Telegram message
  -> Telegram turn
  -> queue or active dispatch
  -> Pi agent lifecycle
  -> streaming preview / native active status
  -> final Rich Markdown reply
  -> optional files, voice, buttons, or callback actions
```

The bridge keeps Telegram responsive without stealing Pi's runtime model. Queueing, model changes, compaction, aborts, final delivery, and direct artifact sends all stay scoped to the Pi instance that accepted the work.

## Telegram Controls

Use these in the bot DM.

| Command | Purpose |
| --- | --- |
| `/start` | Pair when needed and open the main operator menu |
| `/name [Name]` | Set a manual Thread title immediately, or open rename/reset controls when Name is omitted |
| `/leader` | Make the Pi in this private Thread host the bot and handle new group and Guest Mode requests |
| `/new` | Start a new Pi session in the current classic chat or Thread after confirming the bridge is idle |
| `/reload` | Reload Pi resources in the same session after confirmation, for example to activate a new companion extension. Requires an idle Pi and empty queue. Only load trusted code. |
| `/compact` | Confirm and run session compaction when safe |
| `/next` | Dispatch the next queued turn, aborting first if needed |
| `/continue` | Enqueue a continuation in the Control lane, ahead of Steer, Priority, and Normal |
| `/abort` | Abort the active run while preserving the queue |
| `/stop` | Abort the active run and clear waiting Telegram turns |
| `/` | Send a lone slash to list every public command, including shortcuts, companion commands and prompt templates |

If you lose terminal access, use `/quit` from the `/` catalogue. Only the owner can confirm it. This cancels work and exits the connected Pi instance, clearing waiting prompts but preserving Pi history.

Hidden compatibility shortcuts: `/help`, `/model`, `/thinking`, `/queue`, and `/settings` jump into the same menu system.

Unrecognized commands show the catalogue. Paths, `/skill:name` and hyphenated names still pass through as prompts.

## Pi Commands

Run these inside Pi.

| Command | Purpose |
| --- | --- |
| `/telegram-setup` / `/telegram-setup default` | Save or update `profiles.default` |
| `/telegram-setup <profile>` | Save or update a named-profile bot token |
| `/telegram-connect` / `/telegram-connect default` | Activate `profiles.default` and acquire its transport ownership |
| `/telegram-connect <profile>` | Activate a named profile and acquire its transport ownership |
| `/telegram-connect [profile] --leader` | Connect or reuse this Pi’s connection and make it leader in Threaded Mode |
| `/telegram-connect [profile] --name <Thread name>` | Connect, then give this instance's Threaded Mode tab a manual display name, the same as Telegram `/name` |
| `/telegram-disconnect` | Confirm, then stop polling, release ownership, and delete this instance's Threaded Mode tab; graceful Pi quit always preserves restart ownership and independently deletes the tab only when automatic cleanup is enabled |
| `/telegram-status [full]` | Inspect connection, polling, inbound work and queue as YAML in Pi. Add `full` for retry details, transport and recent redacted events (`--debug` still works). |

Named profile identifiers contain only lowercase ASCII letters and digits (maximum 32 characters); `default`, `main`, and `active` remain reserved. For separate bots or separate settings per launcher, see [Multiple Launchers](#multiple-launchers). If graceful thread deletion was interrupted, a same-profile replacement reuses its still-active thread and cancels the superseded cleanup instead of deleting and recreating the tab during startup.

## Main Surfaces

In Threaded Mode, `All` is input-only: messages enter temporary routing tabs, and Pi replies stay in bound Threads. Missing routing or delivery targets fail closed instead of sending fallback messages to All. There is no automatic cleanup of old All output. Classic DM behavior is unchanged.

### Operator Menu

`/start` opens the Telegram-native control panel: status, prompt-template commands, model selection, thinking level, settings, queue controls, and extension sections. It is the primary Telegram UI; reaction shortcuts are secondary queue affordances.

### Queue Runtime

Messages sent while Pi is busy become queued turns. Queue controls let you inspect, prioritize, keep or skip, and dispatch work without touching the terminal.

Use reactions or the queue menu to control waiting prompts. Only `👍`, `👎`, and `🔥` have queue semantics; all other reactions are ignored.

Priority — when the prompt runs:
- **Normal — no dedicated reaction emoji.** The default lane for ordinary queued work.
- **Priority — `👍`.** Moves waiting input ahead of Normal work, without interrupting the active task.
- **Steer — `🔥`.** Inserts ready input at a model-step boundary, or starts one ordinary task when idle. Fire takes precedence over Priority reactions; removing it falls back to remaining Priority intent or Normal.

Disposition — whether the prompt runs:
- **Keep — no dedicated reaction emoji.** The default disposition: the prompt remains eligible to run in its selected lane.
- **Skip — `👎`.** Suppresses the prompt without changing its lane or position. Priority and Skip can coexist—for example `👍 + 👎`; Skip wins at dispatch.

Queued commands and control actions use a separate **Control** lane ahead of Steer, Priority and Normal. They are marked with `⚡️`; this is a label, not a reaction shortcut.

Queue policy:
- Changing a prompt's lane moves it to the end of that lane; switching back does not restore its former position.
- Keep/Skip preserves position. Skip stays reversible until the prompt reaches dispatch, then drops it without a model turn. Skipped prompts remain visible with a struck-through number.
- One yellow terminal counter shows waiting work across all lanes, excluding current or already-dispatched work, Skip and frozen attempts.
- Dispatched or frozen prompts are inspection-only. An uncertain Steer attempt is not automatically retried.
- The bot cannot remove your Telegram reactions; changing a menu choice may leave the original reaction visible.
- A `👎` reaction to your waiting standalone `/continue` cancels it immediately rather than marking it for reversible Skip. Already-running work is unaffected.
- For a rerouted prompt or `/continue`, react to the copy in the destination Thread, not the original or the routing message. A reaction on any destination album member applies to the whole queued album.
- The queue is session-local. Let it drain before reload or shutdown, or accept losing waiting work.

See [Queue Behavior and Safety](./docs/architecture.md#priority-reactions-keep-and-skip) for reaction precedence, dispatch rules and recovery details.

### Native Rich Markdown

Answers use Telegram-native Rich Markdown, with clickable commands and links. In Settings, use **Draft previews** to control streaming previews, **Activity** to choose the amount of thinking and tool detail, and **Assistant rendering** to switch between Rich Markdown and HTML compatibility mode. See [Rendering and Delivery](./docs/architecture.md#rendering-and-delivery) and [Activity](./docs/activity.md).

### Files And Artifacts

Ask Pi to send a generated report, patch or image back to Telegram. For example: “Export the results as a CSV and send me the file.” The agent uses `telegram_attach` for files and `telegram_message` for a separate message. In a Telegram turn, attachments go back to the chat or Thread where you asked.

Send a file with a caption to tell Pi what to do with it. When you reroute a file or album from All, a caption such as `/queue` goes to Pi with the attachment instead of opening the queue menu. Telegram’s cloud download limit is 20 MB, even if you raise the local limit (50 MiB by default). Pi can still receive your message and the other files if one is too large, has an invalid ID or repeatedly fails to download. The attachment list tells Pi what went wrong, even without a caption. In Threaded Mode, update both the leader and followers for the same behavior.

### Voice And Media

Use [voice settings](./docs/voice.md#choose-an-integration-path) to connect speech recognition and synthesis. Choose `manual` for voice on request, `mirror` to answer voice with voice, or `always` for automatic voice replies. Inbound handlers can also process images, PDFs and audio. Round videos arrive as MP4 files; the [optional FFmpeg recipe](./docs/inbound.md#video-notes-and-mp4-preprocessing) extracts a frame and audio. For example, send a voice note with a task, then read the result in chat or listen to the spoken reply. You can configure local providers, API services and ordered fallbacks in `telegram.json`.

### Buttons And Callbacks

Assistant replies can include native prompt buttons between paragraphs or in a footer. Clicking a button queues its prompt or invokes its owning extension action; in groups, button taps are restricted by default to the originating requester or paired owner and never escalate non-owners to owner tools or `app::method` calls. See the [button syntax and examples](./docs/public-api.md#tools-and-assistant-authored-actions).

Agents can ask for confirmation, offer single or multiple choices, or guide you through a sequence of questions. Tap the buttons to answer. See [Agent Selection Markup](./docs/public-api.md#agent-selection-markup) for `telegram_confirm` and `telegram_choice`.

### Group And Guest Access

By default, only the paired owner (`profiles.<name>.allowedUserId`) can interact with the bot. To share access selectively in Guest Mode or opt-in group/forum chats without granting private DM or admin control:

- One bot profile has **one active group**. Send `/group` there and choose Disabled, Allowlist only, or Everyone except blocked. Enabling a different group asks for confirmation before replacing the current one. The bot stays in the old chat but stops taking prompts there. If an older configuration enabled several groups, choose one explicitly before group use resumes.
- Reply with `/access` in the active group or use `@bot /access` in Guest Mode. The owner gets a private card in the leader’s Thread or Classic DM: Allow or Revoke for an allowlist, Block or Unblock for an open group. Grants belong to the profile and follow a group switch.
- In private, open `/access` → Guest Mode. Choose Allowlist only (the default) or Disabled. Disabling pauses all guest requests, including yours, without erasing grants. You can grant Group and Guest Mode access independently.
- Settings → Access offers the same controls. Removing the last group grant disables an allowlist group. Revoking alone does not exclude someone from an open group. Blocking removes both grants and excludes the user from both surfaces; unblocking does not restore grants.
- `denyUsers` always wins fail-closed; unauthorized chatter in groups is ignored silently, and allowlisted users never gain private DM access, menus, or queue controls.
- In the active group, mention `@bot_username` or reply to the bot. Group replies omit private drafts and technical activity. Allowed users get only the tools in `access.allowedUserTools` (network lookup by default, not files or shell). Group history is limited to the topic, but the model still uses the active Pi session. **Use a separate session and bot profile for a different audience.**

Direct sends outside the default destination require an enabled group, a registered Thread, or an explicit profile destination. Configure `delivery.chatIds` for additional chats and `delivery.channels` for channel posts. For a forum topic, enable its group and use `chat_id` plus `thread_id`; `thread` is for live Pi instances. See [configuration](./docs/public-api.md).

### Threaded Mode And Multi-Instance Bus

Finish any Telegram work you want to keep, stop every Pi instance sharing the agent directory and update them together. The [first Worker start](./docs/architecture.md#unified-worker-input-cutover) uses a clean temporary directory. It keeps your configuration, pairing and Pi history, but does not import old queues, Thread bindings or polling journals. Reconnect and resend anything still needed. No manual cleanup is required.

In both modes, one running Pi hosts a Worker that polls Telegram and makes Bot API calls for the bot. Each Pi keeps its own queue, tools and replies. If the hosting Pi is busy, the Worker can still receive messages and serve other sessions. It stops with the host process; there is no separate service.

Classic DM connects one session. When Telegram private-chat Threaded Mode is available, the bridge enables a local leader/follower bus automatically:

- The leader hosts the Worker and registers its own session through the same local connection as followers.
- Send `/leader` in the desired private Thread or run `/telegram-connect [profile] --leader` in that Pi. No confirmation is needed. Other instances reconnect as followers; sessions, tabs and queues stay in place. New group and Guest Mode requests go to the new leader. This is not a permanent preference.
- Followers are visible Pi processes started by the operator.
- Each connected instance gets a Telegram thread target.
- Queued work for a live follower transfers through authenticated exact-journal handoff rather than replaying under the transport owner.
- Reopening, resuming, or replacing the process for the same Pi session can restore a retained Thread; distinct sessions in one directory keep independent bindings and letter slots.
- In an unfamiliar Thread, choose a live session even at first contact. Send plain text, a file or an album (one prompt), or use `/start`, `/help`, `/model`, `/thinking`, `/queue`, `/settings`, `/name`, `/new` or `/compact` without arguments. The menu or dialog opens in the selected session’s Thread. To set a title directly, send `/name Name` in the connected Thread itself. From here or All, `/new` and `/compact` still require confirmation there. Choosing a destination for bare `/continue`, `/abort`, `/next` or `/stop` runs that command immediately in the selected session. `/stop` clears its queue. Only plain text offers Cancel routing. The original stays in place. Routing never binds, renames or deletes the source Thread.
- The bridge manages 26 `A`–`Z` slots per profile. An explicit new connection takes a free letter first. Only when all letters are occupied or reserved can it replace the oldest eligible nonleader assignment silent for **more than 24 seconds**. At exactly 24 seconds the assignment is still protected. Restore, automatic recovery and silence alone never trigger rotation. The new connection gets a fresh Thread, not the old queue. Pending prompts for the previous assignment are forfeited; already-running Pi work is not cancelled. Automatic Thread cleanup is optional and does not delay reuse. Update all instances sharing the bot together.
- Eviction releases the slot locally and **can delete the old Telegram Thread and all its messages**. The new connection does not wait for Telegram to confirm cleanup. If the old tab remains, it is no longer connected and the bridge will not retry its deletion. Pi keeps running, with session history and project files intact. Reconnect explicitly for a fresh Thread. See [Demand-Driven Slot Rotation](./docs/multi-instance-bus.md#demand-driven-slot-rotation).
- Telegram never launches hidden Pi processes.

New installations keep Threads on graceful Pi quit. Change this in Settings → **Thread cleanup**. Existing installations retain their setting. Manual `/telegram-disconnect` asks separately about deletion.

On the leader, open Settings → **Thread cleanup** → **Review inactive tabs** to see what can be removed and why other tabs are protected. Review alone deletes nothing. **Clean inactive tabs** deletes eligible tabs and **all their messages**, not Pi history or project files.

In Settings → **Thread display**, choose Letters (default), Names, Directory Title or Directory Snake for all profiles. Use `/name` to rename one Thread or **Reset to automatic** to return to the shared style. [Renaming](./docs/architecture.md#threaded-mode-multi-instance-bus) preserves queued work.

| Mode | Best for | Runtime shape |
| --- | --- | --- |
| Classic DM | One running Pi instance and its active session controlled from one private bot chat | One polling owner, one queue/runtime surface |
| Threaded Mode | Several visible Pi sessions sharing one bot | One leader owns transport; each private-chat Thread retains one session-qualified Workspace binding |

**Lost a working Thread?** If Pi is still connected, send `/start` in `All`. In the temporary Thread, choose **Restore** and select the running session. That tab becomes its new working Thread and opens the menu without sending a prompt to the model. **Reroute** instead uses the existing Thread.

Fresh prompts and bare `/abort`, `/stop`, `/next` and `/continue` can also move the session from `All`. The selected input runs after the move, so `/stop` will clear the queue. Use `/start` for recovery alone.

**Restore** binds the selected live Pi session to the current Thread and releases the waiting input there. It may delete the session's former Thread and its messages; unfinished work can defer cleanup. An unconfirmed deletion is not automatically retried. See [Restore Behavior and Safety](./docs/multi-instance-bus.md#live-rebind-channel).

## Environment Configuration

Most controls live in Pi commands or the Telegram menu. Environment variables remain for bootstrap and transport boundaries:

| Area | Variables |
| --- | --- |
| Bot token bootstrap | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_KEY`, `TELEGRAM_TOKEN`, `TELEGRAM_KEY` |
| HTTP proxy | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, plus `NODE_USE_ENV_PROXY=1` or Node `--use-env-proxy` |
| Telegram network family | `PI_TELEGRAM_NETWORK_FAMILY=auto`, `ipv4`, `ipv6`, or `ipv4-fallback` |
| Agent data root | `PI_CODING_AGENT_DIR` |
| Inbound file limit | `PI_TELEGRAM_INBOUND_FILE_MAX_BYTES`, `TELEGRAM_MAX_FILE_SIZE_BYTES` |
| Outbound attachment limit | `PI_TELEGRAM_OUTBOUND_ATTACHMENT_MAX_BYTES`, `TELEGRAM_MAX_ATTACHMENT_SIZE_BYTES` |

Defaults are chosen for ordinary private-bot use: saved config in `~/.pi/agent`, inbound temp files in `~/.pi/agent/tmp/tg-0.75.0`, `assistant: { rendering: "rich", draftPreviews: true, activity: "verbose", timeInjection: "interval" }` for assistant output and activity, and native Telegram active status for long-running turns.

### Multiple Launchers

- **Different bots, shared settings:** Run `/telegram-setup work` once in Pi to save a separate bot, then use `/telegram-connect work` in the sessions that should use it. The profiles share one `telegram.json`; each has its own bot and paired user, but handlers and Settings-menu preferences are shared. Command completion lists saved names and marks the active profile for this Pi instance.
- **Different settings and runtime data:** Set a distinct `PI_CODING_AGENT_DIR` before starting each Pi launcher, for example `PI_CODING_AGENT_DIR="$HOME/.pi-work/agent" pi` in a POSIX shell. This changes Pi's entire agent data directory, not just the Telegram file. Make the extension available in that Pi environment, then configure its bot with `/telegram-setup`. Use different bots for independently running roots: the same bot must not be polled from both.

`PI_TELEGRAM_CONFIG` is not read. There is no override for just the Telegram config file while keeping the same Pi agent directory. See [Configuration API](./docs/public-api.md#configuration-api) for the file layout.

## Extension Platform

Companion extensions can integrate with Telegram without owning polling or transport:

- Register Telegram slash commands.
- Add menu sections and settings surfaces.
- Add compact status rows.
- Deliver target-aware operational views and chat actions from companion code.
- Observe normalized assistant, thinking, tool, compaction, and settlement activity without blocking Pi.
- Handle update/callback namespaces.
- Provide inbound preprocessing handlers.
- Provide outbound voice synthesis.
- Use direct delivery helpers for explicit local/TUI sends.

Stable public entrypoints are documented in [Public API](./docs/public-api.md), [Telegram Delivery API](./docs/delivery.md), [Telegram Activity API](./docs/activity.md), [Extension Sections](./docs/sections.md), [Inbound Handlers](./docs/inbound.md), [Outbound Handlers](./docs/outbound.md), [Updates](./docs/updates.md), and [Voice Integration](./docs/voice.md).

## Safety Boundaries

Inbound recovery protects against **process crashes**, not power loss or storage failure. Keep `~/.pi/agent` on reliable storage with appropriate backups. Do not mix pre-Worker and Worker versions or downgrade: they use independent polling state and could compete for the same bot.

If messages stop arriving, check `/telegram-status --debug`. Check polling and the intended session’s queue separately: an active poll does not mean Pi received or ran a prompt. Classic DM can recover automatically after a long idle period. If the bridge cannot safely distinguish new messages from repeats, it pauses polling while accepted work drains. Do not delete journal files to force a restart.

Configuration lives in `telegram.json`; runtime data lives under `<agent-dir>/tmp/tg-0.75.0`. Pending-input retention and cleanup rules are documented in [Session-Owned Journal Storage](./docs/multi-instance-bus.md#session-owned-journal-storage).

`pi-telegram` intentionally does not:

- Spawn hidden Pi follower processes.
- Pretend Telegram is a terminal or PTY.
- Forward arbitrary Telegram slash commands into the Pi TUI.
- Inject raw TTY input or terminal-control sequences.
- Replace Pi session lifecycle without an official Pi API.
- Let non-owner Telegram users control the bridge.

Telegram is a companion surface around a live Pi runtime, not a second runtime. It can compact the current session, and `/new` uses Pi's public session API to start a new session in the current classic chat or Thread once the bridge is idle. Resuming, forking, browsing, and switching other sessions remain Pi TUI operations, not Telegram navigation.

Telegram prompts run in the active Pi session and use its current context, just like prompts sent from the terminal.

## Documentation Map

- [Architecture](./docs/architecture.md) — runtime, domains, queue, transport, and Threaded Mode overview.
- [Public API](./docs/public-api.md) — package entrypoints and stable companion-extension contracts.
- [Telegram Delivery API](./docs/delivery.md) — target-aware operational views, logical message handles, and lifecycle-safe transport.
- [Telegram Activity API](./docs/activity.md) — normalized lifecycle events, source identity, non-blocking delivery contexts, and consumer policy examples.
- [Inbound Handlers](./docs/inbound.md) — Telegram-to-Pi preprocessing pipelines.
- [Outbound Handlers](./docs/outbound.md) — final text/voice/file transformation and delivery.
- [Voice Integration](./docs/voice.md) — STT/TTS provider model and reply policies.
- [Extension Sections](./docs/sections.md) — Telegram-native companion UI surfaces.
- [Updates](./docs/updates.md) — update handler registry and callback interop.
- [Multi-Instance Bus](./docs/multi-instance-bus.md) — leader/follower routing in Threaded Mode.
- [UI Style](./docs/ui-style.md) — menu, emoji, labels, dialogs, and inline keyboard standards.
- [Callback Namespaces](./docs/callback-namespaces.md) — callback ownership and routing.
- [Command Templates](./docs/command-templates.md) — handler command-template conventions.
- [Generative Apps](./docs/generative-apps.md) — reusable application identity, state, generated button views, hybrid action routing, replacement, and bounded execution contract.

The docs index lives at [docs/README.md](./docs/README.md).

## Development

Pi loads the compiled `dist/pi-telegram/index.js` entrypoint. The committed distributive also makes Git installs self-contained. After every project change, run `npm run build` before `/reload`, restart, or live verification; `npm run build:check` verifies source/artifact synchronization without rewriting it.

```bash
npm run build
npm run typecheck
npm test
npm run audit
npm run pack:check
```

Full validation:

```bash
npm run validate
```

CI runs the same native test matrix on pull requests and on `main`. On a two-parent merge from this repository's `dev`, each main job can reuse its own successful PR tests for up to six hours. The checked-out tree (including workflows and lockfile), ordered parents, matrix entry, runner image and architecture, Node, npm and installed dependency lock must match. Only a single successful first-attempt Validate run with a matching receipt qualifies. Missing, stale, ambiguous or unreadable evidence runs the tests again; no PR artifact is downloaded. Checkout, install, pack, type checks, Windows probes and audit still run on their designated jobs. A full tag matrix never uses PR receipts. Integration steps have 30 minutes inside a 45-minute job budget, leaving room for setup and diagnostics.

Run `npm run audit` for shipped dependencies or `npm run audit:host` to include the installed Pi host.

Project context:

- [AGENTS.md](./AGENTS.md) — engineering and runtime conventions.
- [BACKLOG.md](./BACKLOG.md) — release-relevant open work.
- [CHANGELOG.md](./CHANGELOG.md) — completed delivery history.
