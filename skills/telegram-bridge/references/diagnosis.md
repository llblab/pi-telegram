# Bridge Diagnosis

Read this reference only when diagnosing Telegram bridge health or delivery failure.

Inspect in this order:

1. `/telegram-status` for compact health in the Pi TUI.
2. `/telegram-status --debug` for bounded human-readable diagnostics in the Pi TUI.
3. In `~/.pi/agent/tmp/pi-telegram/runtime/`, read `state.json` (per-profile `transport`, `workspace` and `runtime` sections) and `logs.jsonl` (profile-labelled redacted evidence). The previous log segment is `logs._prev.jsonl` in the same directory.
4. For a named profile, read its `profiles.<name>` entry and filter log records by `profile`; service journals are `journals/<kind>.<profile sha256>.json`.

These slash commands are registered Pi commands, not shell executables or agent tools. If the agent cannot invoke them through a supported Pi surface, read the diagnostic files directly; do not run them in Bash or inject terminal input.

When `PI_CODING_AGENT_DIR` selects another compatible runtime, resolve its equivalent `tmp/pi-telegram` directory.

A `persistent-conflict` polling stop means the bounded competing-`getUpdates` threshold triggered full transport stand-down, not cancellation of accepted local Pi work. The terminal diagnostic distinguishes lost local ownership from a competing client despite an apparently owned lock. Check other profiles, agent directories, installations, or non-Pi clients sharing the bot; after removing the competition, reconnect through the supported Pi command. Do not restart repeatedly or alter lock files to compete for the stream.

A `protection-changed` slot retirement refusal means the retirement did not pass a current protection check. It does not identify a live owner, prove queued work, or prove that Telegram deleted the Thread. A retained retirement can block allocation before another letter is considered. On the leader, Settings → Thread cleanup → Review inactive tabs is a read-only check for blocked letters; it is a separate snapshot, not proof of what blocked the original connect. Do not select Clean just to diagnose the refusal: Clean can delete Threads and their messages.

In the local Pi TUI, `/telegram-status full` (also `--debug`) checks current POSIX permissions on the `sessions/` directory and a bounded set of session directories under the bridge's temporary root. `journal_directory_permissions` lists known group- or other-writable directories with their modes and marks incomplete scans. It is not a replay of the failed connection. The check does not inspect Windows ACLs, change permissions, or publish paths to Telegram or runtime logs. For confirmed findings, verify ownership and intended access, stop Pi instances using the directory, and remove group or other write access only from the affected directories before reconnecting. Do not edit journal contents to work around the check.

Do not mutate ownership files, bridge state, journals, bindings, or locks to force recovery. Use supported commands and preserve exact profile, target, transport, and session authority. Never claim successful delivery without transport evidence.
