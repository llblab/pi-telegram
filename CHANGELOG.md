# Changelog

> Each release keeps at most 8 outcome records of at most 512 characters.

## Unreleased

## 0.75.0: New Architecture

- `Transport`: One elected Worker per bot handles polling, routing and Bot API calls in Classic DM and Threaded Mode. Every Pi, including the host, registers over local IPC and keeps its own queue, tools and replies. Finish pending work, then stop and update all instances sharing an agent directory together. Configuration, pairing and Pi history survive the upgrade. Pre-Worker queues, Thread bindings and journals do not carry over. Do not downgrade.
- `Commands`: Use `/leader` or `/telegram-connect [profile] --leader` to move polling and new group and guest requests without moving queues. Use `/group` to switch the active group with confirmation. If several were enabled, select one to resume. Reply with `/access` to manage permissions privately. Guest Mode has its own switch. The `/` catalogue groups shortcuts. Confirm `/reload` while idle with an empty queue to load extensions without replacing the session.
- `Sessions`: On Windows, `/new` recognizes the same folder across drive-letter and separator differences. Classic DM keeps the same chat. In both modes, you can retry after Pi cancels the switch. Classic takeover moves Telegram access, not the first Pi’s accepted queue. A slow previous listener blocks a second poller. The displaced Pi can finish queued work locally but can no longer reply. A lost acknowledgement no longer causes takeover to repeat an accepted prompt.
- `Queue`: A comment and its forwarded message can now enter the queue together even when their shared receipt arrives before the second handler returns. Matching reports share one journal acquisition. A late result cannot change a stopped worker’s status.
- `Routing`: In an unfamiliar Thread, choose a live session for plain text, files, albums, `/start`, menus or bare `/name` even at first contact. Lost a working Thread? Send `/start` in All and choose Restore to reopen the session menu. Queue controls also offer Restore from All; `/new` and `/compact` ask for confirmation in the destination. Albums stay together across polling batches. Downloads wait for selection. In unfamiliar Threads only plain text offers Cancel. Pairing leaves unrelated tabs alone.
- `Attachments`: When you reroute a file or album from All, slash-prefixed captions stay with the files instead of running as commands. The selected Pi waits for every member before submitting one ordered prompt. If an extension consumes only part of the album, the remaining files stay held rather than becoming a partial prompt. Recovery of unstarted albums uses the existing Telegram copies.
- `Threads`: At first contact, matching Thread numbers in different private chats no longer cause duplicate routing tabs. Bare `/name` in All opens the dialog in the chosen Thread. If the host exits during a send, other instances preserve the unresolved request. Reconnect can remain blocked rather than risk a duplicate. A confirmed **Reset to automatic** stays complete even if Telegram doesn’t acknowledge the dialog edit or button response, so the next message cannot accidentally rename the Thread.
- `Packaging`: pi-telegram has no direct runtime dependencies beyond its host peers. The status command still outputs block YAML, and both prompt menus use Pi’s public frontmatter parser for explicit emoji and descriptions.

## 0.74.0: Interactive Question Outcomes

- `Interactive questions`: Confirm and Choice accept an optional `abortNote` for requests withdrawn by the producer, for example after an answer in another interface. A neutral closure (ℹ️) is distinct from explicit user cancellation (⛔️). Thanks to @ethaizone for #442.

- `Status indicators`: ⏰ marks expired questions and routing choices, 🚫 marks unavailable questions, and hourglasses remain reserved for waiting or idle states.
- `Validation`: Main can reuse fresh native test results from a matching dev PR per shard. Mismatches rerun tests; package, security and publication checks remain independent. Integration steps now have 30 minutes within a 45-minute job.

## 0.73.0: Demand-Driven Slot Rotation

- `Slot rotation`: At full A–Z capacity, an explicit new connection can reuse the oldest assignment silent for more than 24 seconds without waiting on its queue, journal or Thread cleanup. The old assignment cannot replay pending work, and its Thread is only deleted if automatic cleanup is enabled. Free-capacity connects and ordinary Restore keep their existing behavior. Update all instances sharing the bot together.

## 0.72.0: SQLite Runtime Storage

- `Upgrade`: Stop all Pi instances sharing an agent directory, update them together, then restart. First startup moves State and both log generations into `runtime/` without moving journals. Concurrent starters serialize the move and resume verified interruptions. Conflicting layouts refuse startup; do not delete State, journals, or locks to force it.
- `SQLite mutexes`: State, diagnostic logs, and journal writes use SQLite for cross-process exclusion; State and journals remain JSON. Log writers do not sleep on the Pi thread while waiting for a mutex, and a busy State defers log rotation rather than blocking event append.
- `Journal safety`: Cleanup skips busy or ambiguous families, protects saved and local Workspace bindings, and reclaims the mutex when an eligible recipient journal retires. A storage-root change invalidates bound handles rather than redirecting writes. A polling write that would leave the cursor behind an active update refuses before acknowledgement; follower inboxes still accept out-of-order updates without a cursor.
- `Threads`: `/name T` and the name dialog accept a literal one-letter manual title without changing the slot. Use **Reset to automatic** to clear the override. Removing the implicit reset prevents a stall when `/name` resolves a previously unbound tab.
- `Restore`: After exact source removal is acknowledged, the leader can wait briefly for a busy Workspace lock before verifying and settling the donor. The follower can likewise wait when confirming a returned menu. Neither check repeats the command or the menu send, and both require current authority.
- `Transport`: The dedicated Transport Worker is exercised in integration fixtures. Live Pi sessions retain the existing transport in this release.

## 0.71.0: Quoted Replies

- `Quoted replies`: Select a passage in Telegram to give Pi the full selection without the start of the original message. Ordinary replies now include up to 4,096 characters. Private chats, groups and Guest Mode use the same rules for plain and Rich text, preserving inline spacing and paragraph breaks.
- `Reply sources`: Replies from another chat or topic retain the excerpt and available attribution without downloading external files. When routing between Threads, explicit selections travel without the old reply anchor. Group history can search quoted text and external attribution, and edits cannot restore quotes removed by a block.
- `Queue`: Editing a queued message preserves its reply, attachments, handler output and neighboring messages in a combined turn. Update every participating instance before transferring queued work: `queue-handoff-v2` carries the editable boundaries and refuses incompatible peers.

## 0.70.0: Testing Architecture

- `Slot rotation`: At full capacity, a new connection can reuse an eligible slot after durable local retirement without waiting for Telegram to delete the old Thread. An unconfirmed cleanup can leave an unbound tab but cannot block later connections. An interrupted attempt resumes without repeating deletion. Live instances, accepted work and uncertain custody remain protected.
- `Threads`: The first message in an active follower Thread no longer incurs a needless retry from attempting a leader-only Workspace write. A missing or mismatched registration still prevents first delivery.
- `Agent notices`: A terminal agent error now sends one private stop notice after automatic recovery ends, including for local and autonomous runs. Recognized usage, rate, policy and authentication failures have distinct labels. Even unfamiliar errors can include a filtered diagnostic or HTTP status. Manual stops and successful retries do not raise alarms.
- `Restore`: A concurrent follower state write or command acceptance no longer interrupts the leader’s menu checks. The leader verifies the exact recipient and binding without holding the state guard over HTTP or sending the menu twice. A changed registration still blocks delivery.
- `Commands`: Use `/start` to open the Telegram menu. The retired `/status` name stays reserved so an old shortcut cannot trigger a companion command, prompt template or model turn. Local `/telegram-status` and menu status providers are unchanged.
- `Integration`: Independent runtime scenarios no longer inherit Workspace or polling state from earlier tests. SDK question and follower first-send tests skip only the quiet period for singleton setup, retaining asynchronous grouping, queue admission, native IPC and process shutdown. Separate scenarios exercise cross-batch grouping and ACK deadlines.
- `Testing`: Busy-menu ordering now checks actual queue admission independently of cold SDK startup. OS-process timeouts report the last confirmed operation and pending commands. Domain CI reports file progress and the first failing line separately from native results. Intel CI balances integration shards and isolates routing, where individual cases now have deadlines. Cleanup tests drive retry clocks separately from native timer checks.

## 0.69.0: Resilient Attachments

- `Attachments`: Pi receives the available files, text and a short reason for each unavailable download, even for a single file without a caption. Private albums, replies and addressed group messages preserve useful input on size or invalid ID errors. Registered followers can receive typed download failures from the leader. Addresses #429.
- `Retries`: Eligible file-content HTTP failures in composite turns and addressed group messages have independent per-file budgets. Authorization failures, rate limits and ambiguous errors retain retry protection.

## 0.68.0: Bounded Polling

- `Polling`: An empty successful poll retires the current acknowledgement. After restart, a bounded journal window lets the leader recognize an exact redelivered suffix, including filtered updates, and admit only new work.
- `Classic DM`: A paired leader with clear custody can accept a strictly lower, disjoint sequence from an offset-free poll. Eligible existing stops can reopen after an empty probe. Overlap, uncertain ownership and Threaded Mode retain protective stops. Addresses the polling scenario in #412 without assuming server retention.
- `Attachments`: After three eligible file-content HTTP failures, direct private single-file messages deliver the caption with an unavailable-file note or receive a reply notice. Authorization failures, rate limits and ambiguous delivery retain retry protection.

## 0.67.0: Workspace Slot Rotation

- `Workspace rotation`: At full A–Z capacity, explicit connect selects the oldest eligible slot after 24 seconds without activity. Registered followers and the leader keep their slots. If all 26 are connected, close an unused Pi instance and retry later. Active work and in-progress transfers remain protected.
- `Presence`: Followers send a local heartbeat every two seconds. Authenticated incoming activity renews presence; leader forwarding does not. Registration expiry and rotation share one 24-second window.
- `Recovery`: After the re-registration window, the leader can detach stale owner records without proof of PID death. Under pressure it can forget a confirmed missing session journal reference when its writer is dead, accepting loss of vanished input. A damaged journal reset now requires a uniquely matched eligible inactive slot.
- `Thread cleanup`: Review groups blocked letters by reason even when no inactive tab is eligible for cleanup.

## 0.66.1: Workspace Connection Recovery

- `Connection`: At full A–Z capacity, explicit connect can reset a damaged v1 session recipient journal with a malformed final segment before retrying protection checks. Pending or retrying input in that family can be lost without backup. Archived waiting texts with no live source no longer block unrelated Threads in the same chat.

## 0.66.0: Resilience and Recovery

- `Workspace capacity`: Only an explicit new connection at full A–Z capacity can trigger eviction. The leader’s own slot is excluded, and active Telegram work or an in-progress queue handoff protects a candidate. No victim ACK is required, regardless of status; silence is not proof of safety. Reuse requires proven inactivity, clear custody and confirmed Thread removal with durable retirement. If no candidate is safe, the connection is refused without reassigning a letter.
- `Follower registration`: A Telegram 429 can defer an optional visibility notice only for an already confirmed active binding. A rate-limited required probe still refuses registration and leaves the target non-routable.
- `Polling`: A valid batch starting at or below the saved cursor stops polling without admitting that batch. Accepted work can drain independently. A durable stop record blocks polling on restart; it does not reset the cursor or enable replay.
- `Inbound files`: An exact Telegram `getFile` rejection of `invalid file_id` on an eligible direct-private single-file message gets a reply. The source settles only after the reply is acknowledged; an uncertain acknowledgement keeps it retryable and may result in a duplicate notice.
- `Journal inspection`: Capacity checks share a read-only journal prefilter across candidates, then recheck the selected candidate with fresh evidence before deletion. Complete binding records do not eliminate namespace inspection, and incomplete or uncertain evidence cannot authorize deletion.
- `CI readiness`: The cross-process queue handoff fixture now checks the recipient registration, exact target and leader epoch before accepting a handoff, exercising the same authority requirements as the runtime. The readiness signal is emitted before the rename to avoid racing the original connection notice, without extending the timeout.
- `Follower replies`: After cold Thread re-creation, an authenticated, journaled private `/start` keeps its original source and accepting recipient distinct. Its first reply and menu ownership follow the newly acknowledged recipient without a stale reply anchor. Raw entries without proven admission cannot authorize `/start`; refused sends are not replayed by this change.

## 0.65.0: Performance And Scalability

- `State footprint`: Runtime state is stored as compact JSON without indentation, shrinking large profiles' state files. Background "typing" activity stays in memory only: it skips Workspace admission and retirement checks while still verifying authority, and failures show only in diagnostics without restoring or rebinding a target. Other actions keep durable admission.
- `Peer liveness`: Pruning checks each peer process once per pass instead of once per entry, in both standalone and consolidated ledgers. On macOS, foreign peer probes are batched into one bounded call per pruning pass; missing, malformed, duplicate or failed output stays unverifiable and never marks a peer dead.
- `Read-only state`: Read-only status and ownership queries reuse already-parsed state instead of re-reading files. Replacement, corruption, deletion or changed scope forces a fresh read; transactions and mutations always read fresh and fail closed on missing or damaged state.
- `Pressure index`: Capacity protection scans each Telegram source and target once per occupancy snapshot, sharing one index across candidates instead of rescanning per candidate. The index never outlives the snapshot or crosses a mutation; protected evidence wins over unknown, and unknown never allows deletion.
- `Skill ownership`: Removes the bundled Semantic Atlas snapshot, its Telegram handoff command and fallback discovery. Install authoring tools separately; Telegram still handles file delivery.

## 0.64.4

- `Routing cleanup`: Completing a Forward on a temporary Routing tab now retires the tab automatically without a second tap or settlement wake, even when the chooser message could not be deleted; that failure answers plain `Sent`. Retained `All` originals are consumed once after accepted Forward without delaying or vetoing cleanup. Recipient custody, new tab input, bound Threads, unknown source evidence and issued deletions still block cleanup or prevent repeats.
- `Thread cleanup`: A temporary Routing tab now cleans up when its journaled command choice expires and at startup review for expired groups or fully Forward-resolved tabs, including retained previous-instance unissued frames, without a new wake; a rejected cleanup admission retries automatically. Issued cleanup survives new-world forgetting, while held routing sources, partial membership and unconfirmed deletions stay protected. Old spent chooser controls answer expired.
- `Commands`: Confirming `/quit` now replaces the confirmation prompt with `🚪 Pi is shutting down.` instead of `🚪 Quit requested.`; cancelling still shows `🚫 Quit cancelled.`

## 0.64.3

- `Inbound files`: A single-file message in a direct private chat that exceeds either the configured inbound limit or Telegram's cloud `getFile` limit now gets a reply that the file is too large to download, with no inferred byte count. The source settles only after the notice send is confirmed; an unconfirmed notice keeps it retained. Albums, replies carrying files, Threaded Mode without a concrete Thread, and other ineligible messages or unrelated failures keep existing retry behavior.

## 0.64.2

- `Thread cleanup`: A private-chat deleteForumTopic answer of TOPIC_ID_INVALID or thread-not-found is no longer recorded as confirmed deletion. That cleanup action stays recoverable with its Thread record and Workspace slot retained for a later confirmed delete; it triggers no replacement or All routing. Supergroup forum evidence and successful deletes are unchanged.

## 0.64.1

- `Workspace recovery`: A same-session restart reclaims its retained Thread even while a listed peer whose process is confirmed dead is still present. Missing or unverifiable peer liveness stays protected, and slot reclamation no longer inspects slotless bindings that hold no letter.
- `Rate limits`: A 429 asking for a retry_after longer than two minutes now fails the call instead of sleeping for hours and holding its Workspace lease. Follower registration surfaces a rate-limited visibility probe immediately and keeps the record probe-required.
- `Sections`: A view may declare `root: true`; the automatic Back row then returns to `⬆️ Main menu` (`menu:back`) instead of the `⬆️ Back` that re-renders the same root and leaves no path back to the menu. Undeclared edits keep the existing sub-view navigation, and a section-supplied row that already targets the back callback is still deduplicated.

## 0.64.0: Group & Guest Access Mode

- `Skills`: Telegram Bridge now includes Generated Control Surface. Select telegram-bridge instead of generated-control-surface in package filters. Semantic Atlas replaces Show Me for inline explanations, offline HTML and editable guides. Pi uses the already loaded Skill first. Auto-discovered checkouts keep their source Skills; package filters still apply when a checkout under extensions/ is registered as a package.
- `Access control`: Manage per-profile users and groups through owner commands and paginated Settings → 🔐 Access. Repeating /allow preserves a narrower scope unless explicitly changed. Re-enabling a group through /allow uses allowlist mode. Retrying a settings button cannot reverse its completed change. Old user controls expire when the scope or label changes.
- `Group & guest runtime`: Answer mentions and replies in enabled groups and allowlisted Guest Mode requests. Limit non-owner tools, keep group controls with the requester or owner, and omit technical activity and drafts in groups. Edit the working reply in place, keeping confirmed text even if a later chunk fails.
- `Queue`: Scope edits and controls to their source chat. Keep shared requests separate across abort and model changes; group Steer waits for idle and answers one request at a time.
- `Group history`: Query a bounded, topic-specific RAM buffer with telegram_group_history. Late edits no longer overwrite newer revisions. Raw update handlers can declare groupChatIds to avoid journaling unrelated background chatter. Omitted filters retain all groups for compatibility.
- `Commands`: Show explicit prompt template emoji and descriptions in /start and /. Read bridge status as AX YAML with /telegram-status or /telegram-status full (also --debug). Show visible extension commands after built-ins. Rename companion commands that conflict with the new reserved names allow, revoke, block, unblock and group before upgrading.
- `Routing visibility`: Show a local Pi warning when All input remains pending after an unconfirmed routing Thread creation. Do not retry creation or post in All.
- `Delivery targets`: Configure extra chats in `profiles.<name>.delivery.chatIds` and exact channel targets in `delivery.channels` before upgrading. Private Threads require active registration; enabled group forum topics accept direct notices without starting another Pi turn.

## 0.63.2: Flexible Multi-Select Choices

- `Selection markup`: `telegram_choice` now supports `"select": "any"` so users can toggle one or more options and confirm with `☑️ Submit · n` above Cancel. Submit stays disabled without a callback at zero picks, completes or advances wizard steps with the picked labels in declared order, and reserves its callback slot in the 60-callback preflight budget. Closes #393.

## 0.63.1: First Connection After PID Reuse Hotfix

- `Leadership`: Linux, macOS and Windows can replace a transport owner whose recorded process birth no longer matches, even if its PID has been reused. A live or unverifiable owner is still protected. For legacy records without birth evidence, the offline recovery command retires only the exact old owner and preserves its journal and Thread bindings.

## 0.63.0: Runtime Overhaul and Simplification

- `Runtime architecture`: Separate routing, Thread bindings, journal handling and Live Rebind into explicit internal factories. Remove retired input-custody, private Attachment publication and test-only modes; journal formats, queue custody and retries stay unchanged. Unsupported snapshots stay untouched; old publication envelopes are refused before issuance. Explicit Connect treats unfinished legacy Workspace Restore transfers as damaged state. Architecture docs describe the current contracts.
- `Locking`: Replace the opt-in native lock and its cutover tooling with one directory guard; the extension ships no C code. If you ran the native-lock preparation in 0.59.3–0.62.x, stop all Pi processes and delete `<agent-dir>/telegram-kernel-cutover` and `<agent-dir>/tmp/pi-telegram/runtime/state.json.transaction` before connecting.
- `Threaded Mode`: Upgrade instances sharing a bot together: IPC v4 rejects v3 before provisioning. Guarded API calls require the original live registration; refusal text alone cannot authorize a retry. Companion typing follows the same authority. Directory Snake and Title require support on both peers. Resetting a manual name restores the live directory suffix and updates only the owner's newest connection notice; an unconfirmed reset retains the manual name.
- `Abort history`: Repeated `/abort` folding preserves earlier prompt text, including after an edit, so settling its receipt no longer silently drops that text from the next prompt.
- `Commands`: Use one definition for built-in reservation, dispatch and discovery. `/quit` is last among commands in the `/` catalogue, stays out of the native bot menu and still requires owner confirmation. Old `status:` buttons expire; current `menu:` buttons still open the same screens.
- `Agent tools`: Expose channel-post editing and listing as `telegram_channel_post_update` and `telegram_channel_post_list`; old names remain callable but are no longer declared to the model.
- `Video notes`: Receive round videos as MP4 without FFmpeg. Optional extraction attaches a first-frame PNG and, when there is audio, a WAV under the MP4 basename without replacing retained files. The frame also reaches the model as an image. Existing audio handlers put a transcript in `[outputs]` only; extraction failure never discards the original.
- `Agent guidance`: Show bridge, turn and media guidance in bracketed Markdown without exposing handler commands, paths or credentials. Distinguish declared transcription from generic audio processing and preserve explicitly unavailable capabilities across sessions; guidance never authorizes setup. Update the development `telegram-bot` reference and lookup index to Bot API 10.5.

## 0.62.1: Follow-up Reply Delivery Hotfix

- `Reply delivery`: When Pi starts a follow-up in the same run, the bridge now sends the completed Telegram answer instead of replacing it with the next answer. The first reply keeps its prompt, files and voice settings. The follow-up uses the current companion target without quoting the old prompt, even if the first answer was empty.
- `Guest replies`: Guest Mode sends the answer through the guest query rather than also posting it in the connected companion chat.

## 0.62.0: Live Rebind and Runtime Maintenance

- `Thread transfer`: Live Rebind is the only tab-transfer protocol. It leaves input pending when authority cannot be confirmed. Before upgrading from legacy Workspace Restore, stop all writers and run the offline retirement check. Unresolved legacy records block activation without reset or migration. Remembered tabs for the same Pi session and temporary Forward/Cancel remain supported.
- `Runtime maintenance`: Share selection declaration and journal segment processing without merging publication, recovery, or custody rules. Keep unpublished Attachment Request wiring inactive.
- `CI`: Build the package once per Validate shard before typechecking and tests. Share native fixture setup without reducing platform coverage or extending deadlines.
- `Recovery docs`: Document the offline preparation and refusal rules for a damaged transaction guard separately from the read-only Workspace Restore retirement check.

## 0.61.3: Routing Cleanup Hotfix

- `Routing cleanup`: After Forward, a temporary tab can finish cleaning up if the recipient briefly queued the message during the final deletion check. The bridge checks again only when it can prove the delete request never left. A lost Telegram reply never causes a second deletion or a replay of the forwarded message.

## 0.61.2: Connected Thread Name Hotfix

- `Thread naming`: A confirmed manual name from `/telegram-connect --name` now reaches the `Instance … connected` notice as well as the tab. The bridge edits the current notice in place, including when rename finishes before the notice is acknowledged. Failed renames and notices from earlier runtimes are not rewritten.

## 0.61.1: Session Restore And Thread Routing Hotfix

- `Inbound routing`: A passing update handler can no longer turn a private Thread message into All by changing its view. Forwarded slash text is a prompt with source attribution, not a bridge command. Grouped prompts reject mixed chat/Thread addresses; newly prepared routing tabs record a body-free missing-address diagnostic.
- `Session restore`: Reopening a remembered session can restore its Thread even when the selected profile has no transport owner or its previous leader exited in a different directory. The same tab survives a change from leader to follower or vice versa when the former owner is proven gone. Automatic registration no longer borrows a neighbouring session’s tab. A retained binding cannot overwrite another session’s binding during transfer.

## 0.61.0: Forward Cleanup And Thread Naming

- `Routing cleanup`: A successfully forwarded temporary Thread can clean itself up when older retained inputs are proven unrelated to that tab. Unknown or same-tab inputs still block removal. Recovery of an invalid final v1 journal segment now preserves previously confirmed cancellations. Archives stay intact and no queued work is replayed.
- `Setup docs`: Document how to run different bots with named profiles or isolate Telegram settings and runtime data with separate Pi agent directories. Clarify that `PI_TELEGRAM_CONFIG` is not a supported file override.
- `Thread naming`: `/telegram-connect [profile] --name <Thread name>` connects and then applies a manual display name to this instance's Threaded Mode tab through the same leader/follower rename path as Telegram `/name`. The name is validated before connecting and kept until `/name` reset. Classic mode and a 30-second wait without a Thread give a notice. A superseded attempt cannot start a rename or announce a stale result; requests already sent are not recalled.

## 0.60.1: Named Profile Continuity Hotfix

- `Profiles`: A same-process `/new`, `/fork`, or `/reload` with an exact successor session file reconnects the active named profile. The successor selects that profile before restoring transport and its Thread, and confirms a Telegram `/new` only after reconnecting. It does not fall back to another bot if the carried profile is unavailable. Default startup and explicit profile selection in a fresh process are unchanged. Closes #388.

## 0.60.0: Companion Delivery To Telegram Groups

- `Delivery`: Companion extensions can send Markdown through the connected bot to exact, opt-in groups and forum topics. Reply and proactive-send permissions are separate; replies require the original live operator update, while new messages do not. Both report confirmed parts without granting edit, delete, or replay authority, and never fall back to another chat or topic.

## 0.59.4: Profile Selection Hotfix

- `Profiles`: Pi completes saved profile names for `/telegram-setup` and `/telegram-connect`. With no usable default, interactive connect selects a lone saved named profile or offers a choice when multiple profiles are saved. Cancelling the chooser leaves the current connection in place; headless connect still prints the saved names. Closes #373.

## 0.59.3: Connection Recovery And Routing Cleanup

- `Connect recovery`: After one coordinated offline preparation on a supported x64 host, `/telegram-connect` can recover from a damaged shared-state guard and reports success only once transport starts. Concurrent attempts share one reset and one poller. Healthy state stays intact; incomplete preparation refuses. Recovery can discard runtime continuity across profiles but does not touch credentials, Pi history or Telegram tabs.
- `Routing cleanup`: The last Cancel removes an eligible unbound tab once, whether it formerly belonged to a leader or follower. Remaining inputs and protected work keep the tab. Callback answers and debug diagnostics distinguish cancellation from blocked cleanup or unconfirmed removal. An issued delete with unknown outcome is not repeated; cancelled originals remain private.
- `Native packaging`: npm and Git layouts bundle verified x64 lock images for Linux, Windows and Intel macOS, with no install-time download or compilation. Source and compiled loaders share one image outside the replaceable JavaScript tree, so rebuilding does not try to remove a mapped Windows DLL. Native-image replacement still requires coordinated process drain.
- `macOS admission`: Reuses a successful birth proof for the current process instead of invoking `ps` repeatedly inside Workspace and journal admission. Peer processes still require fresh proof, and inaccessible evidence grants no new authority.
- `Validation`: Native process and worker checks cover lock exclusion and lifetime, concurrent reconnect, and one-shot routing cleanup. Failures retain their original results and bounded phase diagnostics; fixture teardown joins original work rather than widening deadlines or replaying effects.

## 0.59.2: Managed Host Settings Hotfix

- `Host compatibility`: Restores `/start` and model settings for managed npm/git installations without local Pi peers by supplying the loader-mapped host SettingsManager at the package entrypoint. Cold domain imports remain SDK-lazy; no duplicate host dependency or private loader path is introduced. Addresses #380's blocking settings-import defect; its separate Threaded Mode observations remain under investigation.
- `Workspace observations`: Serializes follower retained-intent and live-binding observations with atomic envelope publishers through the existing canonical guard. Each synchronous recipient assertion uses one frame with the same original reader and revision history; strict damaged-state refusal, publication-frame checks and source-removal authority are unchanged. Read scopes grant neither recovery nor replay.
- `Validation`: Isolates Restore fixtures and drains sessions/native close before cleanup. Public read/load and bootstrap checkpoints preserve outcomes without granting late readiness after failure. Reporter tests accept timeout before parent observation. ACK observation shares the existing native execution/drain budget instead of a five-second sub-limit; native/parent caps remain unchanged. Historical stalls remain unattributed.
- `Headless validation`: Separates cold CLI startup/work from natural exit: 30 seconds before the original SDK agent-end event, five seconds after it, and a 35-second hard total. Delayed-start and actual retained-handle controls prove that startup allowance and repeated checkpoints cannot conceal post-work liveness failures. This replaces a twenty-second whole-process latency check; it does not establish historical stall causes.
- `CI installation`: Bounds dependency installation to five minutes in validation, recovery and publication jobs and enables npm timing diagnostics. Installation failure remains blocking without retries or suppression; its independent phase does not borrow from test budgets. The original missing-log install-stage cancellation remains unattributed.

## 0.59.1: Explicit Attachment Targets

- `Attachments`: Rejects explicit `chat_id` or `thread_id` during an active Telegram turn before reading files or changing its attachment queue, instead of silently attaching to the current reply. Untargeted current-turn attachments and immediate delivery outside a Telegram turn remain unchanged.
- `Compaction checks`: Adds native SDK regressions for observer expiry during manual and automatic overflow compaction, preserving queued receipts and the session until native completion, then admitting each input once. Local SDK 1.0.0 and 1.3.0 checks do not reproduce the reported historical reset; the five-minute timeout and runtime policy remain unchanged.

## 0.59.0: Composable Interactions And Fenced Recovery

- `Interactions`: Adds producer-requested `openTelegramConfirm()` and document delivery through `sendTelegramArtifact()`. Original direct/follower bindings, descriptor-captured bytes and typed receipts keep approval and uncertain publication separate; producers retain business execution and cancellation authority. Collector Cancel stays neutral until pressed, then turns red. No accepting Input/Attachment collector or universal dialog factory is added.
- `Question lifetimes`: Agent Confirm/Choice and ordinary/app buttons default to 24 hours; earlier explicit deadlines, bounded predecessor tails and separate capacities remain. Native first-publication evidence pins publisher, bot, target and methods. Single-message edits preserve original ancestry; descendants cannot renew it. Completion spends related controls before effects, and owner loss revokes stale callbacks.
- `Controls`: Adds owner-confirmed hidden `/quit`; exact durable source removal precedes cancellation and public Pi SDK shutdown, without force-kill. `/new` and `/compact` share confirmation. Bare `/` and unknown commands return the public catalogue; hidden gateways stay unlisted. New installations preserve Threads on quit by default; existing cleanup settings and the legacy implicit default remain unchanged.
- `Connection recovery`: Explicit default/named connect prepares fenced damaged-envelope recovery before old-profile teardown and refreshes retained views only after a confirmed reset. Reset forgets every profile's shared runtime continuity, not `telegram.json`, Pi history or retired storage. Permission errors and unknown ownership still refuse. Warm custody-preserving Restore recovery remains unfinished.
- `Follower readiness`: Connect shares one eight-second budget across unknown Thread mode and native-proven unissued IPC waiting. Original Workspace loads serialize with canonical publishers without guard recovery or a new reader; retained/frame reads stay unchanged. Receiver publication keeps its registration scope. Issued registration is never replayed and retains independent ACK/legacy timeout policy. Context/profile/endpoint/transport loss refuses late work without takeover.
- `Admission and delivery`: Same-process source execution remains excluded across Root reconstruction until the actual handler settles; reference refusal blocks worker source I/O. Unmarked follower API calls capture original transport authority through native HTTP. Shutdown fences its original generation across asynchronous drain; logical abort, source ACK and empty work counters do not certify physical publication or writer retirement.
- `Storage diagnostics`: Strict guards retain acquisition/release causes and fail closed on unusable evidence. Opened/post-read refusals expose a finite first failed condition, not physical identities or bodies. Loop-lag diagnostics use window-local CPU and lock-blocking measures. Reset, registration, dead-owner and unknown outcomes retain distinct evidence; none grants replay, journal erasure or recovery from unknown ownership.
- `Runtime and portability`: Native IPC start/stop pins generation, endpoint and publication callbacks, including occupied Windows pipes, and stale cleanup preserves successors. Pi settings SDK loads only when needed; portable asset copying preserves built resources. CI retains bounded native/build observations across Linux, Windows and macOS without expanding original execution clocks or substituting missing output with success. Heartbeats probe before re-registration and tolerate stale query replies.

## 0.59.0-rc.2: Runtime Recovery And Lifetime Fences

- `Admission lifetimes`: Same-process workers retain source-qualified execution exclusion across Root reconstruction until actual handler settlement. Waiter cancellation and DTO mutation cannot release or strand the original claim; profile/bot/journal namespaces remain independent. Root assembly now forwards existing source-reference admission to leader/follower lifecycles, so refused leases block before worker source I/O.
- `Follower API`: Plain unmarked follower calls now capture the configured leader's original transport and carry it to native HTTP for call/multipart. Reset or lost epoch refuses fresh effects even while an old IPC server and registry remain alive; issued outcomes stay separate from new authority. No wire capability or cache-reset grant is added.
- `Receiver scope`: Original registration scope and the same readiness budget now fence actual native receiver publication, not merely its later result. Config/session/locator/port loss, expiry and caught reentry leave no late endpoint or registration. Coalesced callers cannot adopt another guard; completed startup drops that guard without revoking independent receiver lifetime.
- `Readiness clocks`: Bounded native registration starts its ACK timeout at issuance, not while waiting for connect; legacy clients retain their old timeout policy. Expiry, scope/port loss and caught pre-write reentry refuse late issuance; native auth/protocol refusal cannot become retry or readiness proof. Connect readiness and issued ACK clocks remain independent.
- `IPC lifecycle`: Native starts pin generation, endpoint and publication callbacks across awaits. A two-second pre-publication wait now covers occupied Windows pipes as well as legacy Unix sockets; observation grants no takeover or publication. Stop, restart and scope loss refuse late endpoints and preserve successors; coalesced starts await actual publication. Cleanup touches only the captured listener/link.
- `Registration`: Connect shares one original eight-second budget across unknown Thread mode and native-proven unissued IPC waiting. Socket-origin evidence, not copied errno or absent delivery, permits another connect observation. Once issuance is marked, registration is never replayed and its ACK timeout stays independent. Original scope loss/expiry grants no takeover or readiness.
- `Diagnostics and CI`: Connect reports original Restore/guard/unknown-outcome, reset, wait and dead-owner facts without unsafe retry advice. CI retains body-free test/build/follower checkpoints and portable copies; Linux/macOS use eight integration shards with unchanged cases and deadlines. Follower fixtures separately bound cold imports and execution/drain. Root defers Pi's settings SDK until use. Diagnostics grant no replay/custody. RC automation uses npm next and GitHub prereleases, never latest.
- `Self-healing`: Default/named connect prepares fenced damaged-state recovery before old-profile teardown; only a known reset refreshes the selected view after transport drain. Shutdown captures its original generation before callback/diagnostic drain and fences late cleanup, so reused contexts cannot retire a successor. Warm custody-preserving Restore recovery remains unfinished.

## 0.59.0-rc.1: Composable Telegram Interactions

- `Release surface`: The unreleased binary-question API uses `openTelegramConfirm()` and `TelegramConfirm*` types, without a legacy alias. Slash discovery groups actual bot-menu entries in native order, then alphabetic public commands absent from that menu, then alphabetic prompt templates. Current contracts distinguish retained private prerequisites from archived Input/Attachment source foundations; loading, acceptance and publication remain separate.
- `Slash discovery`: A lone `/` replies with every public command, including shortcuts, companion commands and prompt templates; an unrecognized bot-command-shaped token gets the same list with an unknown-command notice instead of reaching the model. Pi commands, paths, `/skill:name`, hyphenated names, captions and media keep the ordinary prompt path. Hidden `/quit` and internal gateways are never listed. Local checks only; client rendering is not live-accepted.
- `Follower liveness`: Heartbeats probe before re-registration; slow taps release after ~1.5s and retries retain input. Expired-query errors are ignored; heartbeats relay Thread capability. Exact ACKs, wire owners, canonical IPC endpoints and native API IDs fence admission/replies; alone they grant no membership. Contradictory carriers stay unknown; business replies grant no bot-chat ownership. Default-profile sends work. Loop-lag reports CPU attribution and window-local lock-blocking totals/maxima.
- `Artifact delivery`: Adds unreleased `sendTelegramArtifact()` for one producer-authorized document, descriptor-captured bytes, exact direct/follower lifetimes and typed receipts/uncertainty. Shared native capacity survives logical abort; observers preserve original issuance/rejection and private causes. Incarnation-gated memoization retains digests, not payloads. Source, compiled socket fixtures and the full suite pass locally; platform/live acceptance and publication remain separate.
- `Runtime convergence`: `/new`/`compact`/`quit` keep source/UI; `/name` routing; owner loss retires Delivery. Same-CWD startup needs continuity; titles skip dormant slotless targets. Census tolerates runtime churn, not sources. V1 disposal audits without replay. Fresh Cancel replaces ended unissued intents; v2 cleanup issues once, unknown outcomes stay protected. Invalid guards refuse without contention waits; errors distinguish acquire/release. No journal reset; live/platform/release gates remain.
- `Delivery interactions`: Agent markup returns question/answer JSON; wizard/exact-N avoid intermediate turns. Ordinary/app buttons restore a 24h default; explicit deadlines and separate 60-entry budgets remain. Deadline expiry, capacity removal and unknown history have distinct refusal-only feedback. Completion spends groups before effects; app-owner loss revokes callbacks. Native UI work serializes/drains; diagnostics omit prompts/tokens. No new agent tools; live/platform/release gates remain.
- `Emergency exit`: Adds owner-confirmed hidden `/quit` for a Pi instance whose terminal is unavailable. The shared Confirm dialog offers 🚪 Yes, quit. Exact durable source removal precedes active-work cancellation and public SDK shutdown; new dispatch is fenced before normal shutdown cleanup. Stale/duplicate controls cannot quit another session. No force-kill, process-group termination or live acceptance is implied.
- `Question lifetimes`: Agent Confirm/Choice default to 24h. Bounded SDK/agent/app sends, parent/read-only edits and timed refreshes share original head/tail. Certified first wires pin publisher/bot/methods; one-use branded snapshots bind exact results. Certified question-free parents join mixed/pure refreshes through the original native edit Message, without dummy heads or replay. Public edit outcomes stay unchanged; later descendants cannot renew ancestry. Broader/Input/live gates remain.

## 0.58.3: Typing Cancellation Diagnostics

- `Typing diagnostics`: Ended typing loops no longer log cancellation-only authority refusals as API failures. Real HTTP/network failures retain their provenance and diagnostics even if authority expires before settlement. Requests remain rejected and single-attempt; callbacks stay local. Native late-success/failure and follower-ACK regressions cover this case, not the cause of the live report.
- `Prompt-cache acceptance`: Reporter-provided live Anthropic captures and connected-session measurements confirm the released fix across tool changes, resume, local/Telegram switches and reconnect, with no new thinking drops in the tested runs. The remaining live-confirmation gate is closed; connected wire capture and broader model/cache-expiry coverage remain outside this evidence. Already-lost thinking is not reconstructed.

## 0.58.2: Flexible Assistant Action Markup

- `HTML actions`: Complete button/voice comments activate by their delimiters and accepted payload regardless of whitespace or surrounding Markdown, including code fences. Adjacent same-line comments are independent; unfinished comments do not activate. Escape the opening delimiter as `&lt;!--` for literal examples.
- `In-body buttons`: Fenced `telegram_button` blocks tolerate horizontal indentation, whitespace before the exact name, and three or more backticks or tildes. Closures require the same marker and at least the opening length on a separate line. Enclosing fenced examples remain literal; incomplete blocks, malformed JSON/CML and invalid rows still register no callbacks.

## 0.58.1: Independent Thread Typing

- `Typing`: A pending activity request in one Thread no longer silently suppresses another Thread's typing. Exact chat/Thread/action calls still coalesce with their own minimum interval, while real Telegram 429 cooldowns remain shared across the chat, including late failures after a faster peer completes. Authority checks, one-attempt typing and bounded gate storage remain intact.
- `Process validation`: Passive-child checks distinguish cold startup from natural exit: a 15-second total cap retains the existing Windows bound, while a separate five-second guard starts after the event-loop checkpoint on every platform. Regressions reject both a missing checkpoint and retained post-checkpoint work; no polling assertions, natural-exit requirement or job budgets are weakened.

## 0.58.0: Unified Connect Gateway

- `Pi commands`: Removes the standalone `/telegram-internal` gateway. Runtime-armed session replacement now dispatches `/telegram-connect --internal new <token>` after exact durable update completion. Internal calls bypass profile activation and connection/recovery; malformed, unarmed and replayed calls fail closed. `internal` remains a valid profile name.

## 0.57.11: Follower Reply Target

- `Follower command replies`: Status/model/settings and text replies from an admitted follower command select its acknowledged Thread before publication, not the old input Thread. A changed Thread drops the reply anchor; delivery, menu state and ownership use one destination. The journaled original and explicit selected-menu grants stay intact; no refused-send recovery, handler replay or proxy widening is added.

## 0.57.10: Follower Request Identity

- `Follower request identity`: Follower API arguments use one JSON-wire snapshot before registration waits. Later caller mutation no longer changes the issued method/body or relabels a refused target and slow-call method. Ordinary and multipart calls retain wire JSON semantics and authority fences; refusal evidence still grants no resend or whole-command replay.
- `Windows CI diagnostics`: The Workspace-gate registration fixture records bounded gate and persistence stage timings, including them in failure context without paths or credentials. It also runs in the standalone Windows lifecycle probe before the full concurrent suite. Existing assertions, response deadline and job budgets are unchanged; instrumentation does not claim to solve the observed timeout.

## 0.57.9: Reply Safety and CI Recovery

- `Recipient safety`: Ships the containment prepared for unpublished 0.57.8: a refused follower reply no longer immediately reruns its whole command handler and repeats earlier effects. The original input stays unchanged in durable retry state, without silent completion. Automatic reply relocation remains withdrawn; stale-Thread commands may still retry and ordinary execution remains at-least-once.
- `Follower refusals`: Structured bus acknowledgements identify requests blocked before Telegram API delegation, without granting resend authority. Legacy error text, mismatched methods and lost acknowledgements cannot prove non-execution. Reply chunks keep their captured destination and ownership; refused chunks acquire no message ownership.
- `CI sharding`: macOS distributes its serialized test files across two deterministic jobs to avoid the measured whole-job overrun. A checked inventory includes every file exactly once, with real-process tests isolated and the local Pi CLI on PATH. Assertions, test deadlines and the 30-minute job budget are unchanged; publication requires every platform and shard to pass.
- `Process diagnostics`: Child-exit checks report bounded lifecycle timings and active resource types without logging fixture credentials or paths or adding referenced timers. Import, startup and natural-exit stages can now distinguish future failures. The original macOS child timeout remains unexplained; passing traces do not establish its cause.

## 0.57.8: Reply Recovery Safety

- `Recipient safety`: A refused follower reply no longer immediately re-runs the whole command handler, which could repeat changes made before the failed send. The original input stays unchanged in durable retry state, without silent completion. Automatic reply relocation is withdrawn pending transport-level safety proof; a stale-Thread command may still retry and ordinary execution remains at-least-once.
- `Follower refusals`: Structured bus acknowledgements distinguish requests blocked before Telegram API delegation from errors returned after execution. Legacy error text, mismatched methods and lost acknowledgements cannot certify non-execution or authorize a resend. Reply chunks retain their captured destination and ownership; refused chunks acquire no message ownership.
- `CI`: macOS runs real-process shutdown tests separately and the remaining test files one at a time, keeping the local Pi CLI on PATH. Assertions and deadlines are unchanged. This reduces observed runner-contention failures without claiming the process-exit flake is eliminated.

## 0.57.7: Routing Cleanup and Recipient Recovery

- `Recipient recovery`: A forwarded input journaled for a follower whose Thread was re-created no longer retries forever against the old Thread. After the leader refuses that reply, the input re-runs once against the follower's current Thread; a second refusal or any other failure keeps the durable retry state, and nothing is dropped.
- `Transit cleanup`: Cancel remains journal-first when its Telegram view is unavailable. A parsed exact-target deletion/absence response now finishes temporary-tab cleanup instead of retaining a stuck issued entry. Closed, denied, foreign, malformed and forged responses stay protected without retry. Native regressions also prove waiting-tab protection across cold reads and unavailable state, and refusal to cancel custody already handed to a queue.
- `Routing expiry`: Expired inputs now receive an explicit undelivered/unconfirmed notice even when the chooser message is gone. Cold expiry uses the journal's saved chooser; a disappearing or unavailable view falls back only to the leader's current owned Thread, never All. Selected/issued work is not falsely called undelivered, accepted recipient work continues, and stale authority or failed notices cannot replay input or authorize deletion.
- `Manual cleanup`: Leader Settings can review and separately confirm deletion of inactive Telegram tabs and their messages, including bindings without a letter. Pi history/project files and replacement letter holders stay untouched. Exact review, live-work protection, profile/session/leader fences and one-shot permits are rechecked; changed/protected tabs are skipped, unknown deletion never repeats and interrupted commits remain recoverable. Review and Back delete nothing.
- `Thread titles`: Reassigning a letter immediately attempts to retitle the displaced Thread with its retained name, preserving manual titles and all history/work. Slotless bindings participate in later display reconciliation without acquiring routing ownership. Failed or unacknowledged edits keep prior title evidence, record a diagnostic and never undo reuse or delete the Thread.

## 0.57.6: Stability Hotfix

- `Plain buttons`: A button without a Generative App binding stays an ordinary prompt unless it is a well-formed `app::method` for an installed app. Prompts containing `::` that fail that test (`std::map`, `cargo test a::b(c)`) no longer raise `Malformed Generative App bound action` or retry forever from the journal; bound buttons keep their fail-closed errors.
- `Unbound Cancel`: Cancelling the last unspent input in a tab that is bound to nothing now deletes that tab, like a routing tab, once no other chooser, queue, live owner, Restore record or retained journal arrival still names it. Missing proof or any failure keeps the tab with a diagnostic; the private original stays retained.

## 0.57.5: Workspace Slot Reuse

- `Slot reuse`: A full A–Z pool no longer refuses a new connection when every Thread is active or protected. After pressure retirement finds no candidate, the least recently used letter is reassigned as metadata: detached bindings first, live owners last. The previous holder keeps its Thread, history, journals and accepted work and only loses its letter label. Restore-only startup and background recovery never reassign a letter.

## 0.57.4: Prompt Cache Stability

- `Prompt composition`: Telegram guidance uses native Pi sections instead of forcing the request head, preserving its prefix across tool/context updates, connection changes and resume. Stable connection guidance is separate from hidden Telegram-turn messages; local/custom starts do not add new turn notes, while earlier notes remain in their original history. Refs #353.
- `Prompt compatibility`: An unchanged fallback produces no override. Hosts without structured sections, explicit custom hooks and an earlier extension-owned opaque prompt retain equality-guarded append/strip behavior for strings or ordered blocks without losing foreign instructions. Another extension's forced prompt remains outside the cache-stability guarantee.
- `CI`: macOS validation uses the supported macOS 26 Intel image to avoid hosted ARM runner-capacity failures, and runs its test files two at a time so wall-clock latency tests stop failing under contention. Full checks remain enabled on macOS, Linux and Windows, with unchanged test deadlines and assertions.

## 0.57.3: Session Thread Continuity

- `Session handoff`: A session replaced inside one Pi process now reuses its preserved Thread on every registration path, not only connect recovery. The successor re-keys onto the same tab and slot with the new session id, so `/new` no longer provisions a second tab and leaves the previous one without an owner.
- `Successor adoption`: A new session registering in a folder whose previous session is provably gone adopts that binding's exact target and slot, and the retained binding is re-keyed to the successor instead of leaving an orphan active row. A live predecessor, an ambiguous candidate set, an unknown runtime or a missing liveness probe keeps ordinary provisioning.

## 0.57.2: Connect Latency and Session Identity

- `Connect latency`: A new Thread no longer waits about 20 seconds when all 26 letter slots are occupied. Slot rotation read the complete journal namespace and every shared journal once per binding inside one synchronous pass, freezing the leader's event loop and staling healthy follower heartbeats. One occupancy snapshot now reads that binding-independent evidence once, and every fresh snapshot still re-reads it so post-fence checks see newly arrived work.
- `Session identity`: Follower promotion, Thread-name authority and in-flight registration now compare the session instead of the exact context object. A follower connected manually with `/telegram-connect` becomes leader when the old leader stops answering, instead of rescheduling promotion forever while registration retried a dead socket. Pi's fresh per-event context objects no longer change behavior; a follower with no live session still waits.
- `Bus retries`: A leader reload no longer logs a line for every follower bus attempt, and an absent leader no longer repeats identical heartbeat, capability-probe or typing-presence failures every interval or tick. Each request records its first failure, one `client-recovered` event when a later attempt succeeds, and its final failure; a repeated failure records once per run plus a recovery record with the suppressed count. Detection and recovery observation are unchanged.
- `Restore probe`: The follower restore probe now treats Telegram's `message thread not found` as its own expected answer instead of an API error. It still marks the target stale, re-creates the Thread and records one `topic-lifecycle` event with the old and new thread ids. Unexpected API failures keep their diagnostics.
- `Graceful shutdown`: Graceful cleanup in a private chat now deletes the Thread directly instead of first calling `closeForumTopic`, which Telegram rejects outside forums. Rebind protection still runs immediately before deletion, so a Thread re-bound during cleanup remains protected; forum cleanups still close before deleting.
- `Status diagnostics`: The connection status prints the state and log paths of the agent directory actually in use, so a second profile started with `PI_CODING_AGENT_DIR` no longer points at the default profile's files. Stored paths resolve through symlinked home directories before they are abbreviated. Fixes #349.
- `Slow-call diagnostics`: Follower API calls slower than 1.5 seconds record one diagnostic with the method, the elapsed time and the split between waiting for registration and transport. A late reply can now be attributed to recovery waiting or to delivery instead of staying unexplained. This is observation only.
- `Delivery coverage`: Automated checks now assert that commentary is delivered while its tool call is still running and that a final answer is delivered before automatic compaction completes, for every activity mode with draft previews on and off. Both paths already behaved this way; the coverage prevents regressions.


## 0.57.1: Guest Media and Routing Cleanup

- `Guest attachments`: Queued photos, documents and MP3 audio now replace the acknowledged Guest Mode placeholder instead of being silently skipped. Upload failures and confirmed edit rejections report errors; uncertain edits are not replayed or overwritten. OGG/Opus attachments are rejected before queueing on this path, and voice markup explains the limitation. Live-client media acceptance remains a deferred follow-up. Fixes #346.
- `Routing cleanup`: Exhausted Reroute tabs and a restored instance's old tab are no longer blocked by unrelated creation attempts with unknown targets. Uncertain creation records stay intact; binding, slot, owner and concrete or recovered target conflicts still protect. Temporary cleanup can recover whole historical receipts from proven-dead owners; live/unverifiable owners, handoff offers and damaged sources remain protected. Idle leader Reroute and Restore passed operator live checks.
- `Command ordering`: Fresh local menu Reroute waits for exact source removal and a temporary-tab cleanup attempt before rendering. Restore confirms the new binding, decides old-tab cleanup, then releases held input. Busy work retains protection, and uncertain deletion never repeats. Other Reroute commands, follower delivery and sources without fresh completion readiness retain their existing paths.

## 0.57.0: Thread Continuity and Shared Settings

- `Config`: Thread display now lives in shared top-level `threads.displayMode`, beside the other Settings preferences; profiles hold only bot identity and the paired owner. The old `profiles.<name>.threadDisplayMode` key is not migrated and is ignored, so configs without the new key use the Letters default until Settings saves a choice.
- `Session replacement`: A follower's `/new` or `/fork` in the same Pi process now keeps its Thread silently. It keeps the same tab, letter slot and acknowledged display title, with no second connected notice. A connected notice for a handoff from another process now shows the acknowledged title instead of the generated dictionary name.

## 0.56.4: Typing Keepalive Continuity

- `Typing continuity`: Streaming updates keep the current work's pending presence request alive instead of cancelling it through repeated loop replacement. Explicit starts, session or transport changes, Thread changes and stopping still revoke the previous action; compaction cannot claim an existing agent loop.
- `Windows validation`: Grouped Restore fixtures control album debounce after both originals are admitted and await chooser publication, so slow filesystem work cannot accidentally split their input group. Exact source, receipt and readiness assertions remain intact; production debounce and routing behavior are unchanged.

## 0.56.3: Button Matrices and Custom-Message Starts

- `Button grammar`: Adjacent complete JSON/CML cells and matrices now compose one button surface in source order instead of dropping fenced controls or truncating footer controls. Each matrix contributes its existing rows; horizontal grouping, disabled controls and callback semantics remain unchanged. Invalid fenced groups register no callbacks. This extends button syntax only; rendering mode and voice syntax are unchanged.
- `Pi compatibility`: Extension-triggered runs on Pi 1.2 no longer fail when `before_agent_start` carries a custom message without a user prompt. Custom starts retain connected bridge guidance without being mistaken for fresh Telegram user input; legacy user events, unavailable-transport filtering and ordered system-prompt blocks remain supported.

## 0.56.2: Canonical Queue Reactions

- `Queue reactions`: Only thumbs-up selects Priority, thumbs-down selects Skip, and fire selects Steer. Heart, dove, ghost, broken-heart, poop and wastebasket aliases are no longer controls. Unsupported reactions neither flush waiting input nor change queue intent; removing a supported reaction does not fall back to a retired alias. Only thumbs-down cancels a waiting standalone Continue.
- `Queue display`: Priority and Skip badges use thumbs-up and thumbs-down even for retained older metadata. Existing lane, disposition, source and receipt authority remain unchanged; Control keeps its lightning label, not a reaction shortcut.

## 0.56.1: Recover interrupted connections

- `Connection recovery`: Explicit `/telegram-connect` can abandon matching unknown Thread-creation attempts and connect afresh without deleting tabs or clearing accepted work. Known pending targets keep their Workspace key and slot; unique creation IDs prevent late replies from attaching to a new attempt. Follower recovery requires `explicit-connect-recovery-v1` on both peers. A lost API reply may leave an extra tab; automatic startup and Restore-only registration never reset it.
- `Restore`: Reconnecting followers verify retained tabs with a connected message rather than typing, replacing a proven deleted tab. Negotiated `held-menu-aliases-v1` lets `/start` and `/help` restore a follower and open its restricted menu without pairing or bootstrap. A leader Restore waits briefly for the exact command-removal ACK on the original click, independently of menu delivery; lost ACKs never replay input, and old-tab cleanup remains separately fenced.
- `Windows validation`: Follower control fixtures use fresh registration timestamps and the production Live Restore deadline; a delayed apply case retains exact command and receipt assertions. Commentary/Next integration tests await observed progress under a shared test deadline and always stop their runtime before restoring fixtures, including on failure. Runtime authority and retry policy are unchanged.

## 0.56.0: Steer from Telegram

- `Thread recovery`: A startup Telegram API timeout can leave the owner without a local bus despite retained Threaded Mode. A fresh positive capability probe now starts that owner's Threaded transport instead of treating the unchanged saved mode as readiness. Healthy buses stay running and followers cannot acquire leadership through this recovery.
- `Steer`: Send corrections into a busy Pi run with a fire reaction or the queue menu. Ready whole prompts form FIFO packets at public model-step boundaries; idle Steer starts one ordinary task. Waiting input stays in Telegram's queue, not Pi's native steering/follow-up queues. Native pending input and compaction defer attempts; delivery is not a transactional model-use acknowledgement, and uncertain attempts never automatically replay.
- `Queue controls`: Normal/Priority/Steer and independent Keep/Skip share menu and reaction state. Fire dominates Priority reactions; changing lanes appends at the destination tail. Blue Normal, purple Priority and yellow Steer selectors accompany one yellow terminal waiting-work count. Dispatched/frozen prompts are read-only; a dispatched guest cannot be removed by stale Skip controls or lose its reply owner.
- `Queue transfer`: Negotiated `queue-steer-v1` support preserves unspent Steer prompts, ordering, attachments and whole receipts across live handoff. Donor, leader and recipient must all support it alongside base queue handoff; incompatible peers, attempted work and pending packets refuse transfer before custody changes.
- `Session lifetime`: Queue startup/shutdown and follower refresh preserve captured session generations across asynchronous preparation and teardown. Reused context objects cannot let an obsolete operation discard a successor queue, publish stale registration success or start its monitors. Failed durable disposal retains work without replay.
- `Validation scope`: Operator smoke tests confirmed native and Telegram Steer, ordered text batching, voice-derived input and Normal work after completion. Broader live idle/native-pending, media/transfer/Restore, interruption and native-Windows scenarios remain follow-up acceptance work, not verified release guarantees.

## 0.55.1: Visible Reroute and follower cleanup

- `Reroute visibility`: Temporary Reroute forwards text, voice, files and albums into the selected Thread before local/follower admission, then anchors replies to confirmed copies. Source/recipient/generation fences reach HTTP and IPC write/ACK boundaries; one native grant prevents replay after partial/lost ACKs. Unknown cold All copies stay held with Cancel; real native-source recovery remains supported. Journal originals, receipt/group cleanup protections, Restore and cleanup timing are unchanged.
- `Reroute cleanup`: A follower ACK no longer strands a resolved Routing tab when recipient queue custody blocks its first cleanup check. Metadata-only rechecks and existing delivery-drain wakes wait for fresh source/receipt protection to clear, including retained completed membership after runtime replacement. New input, live bindings, authority loss and unverifiable evidence remain protective; issued or unknown deletion never repeats.

## 0.55.0: Native Restore and fenced lifecycles

- `Restore cleanup`: Live Restore binds the new tab and decides old-tab cleanup before native leader/follower inputs run. Protected work defers cleanup; session replacement carries no deletion grant, and unknown deletion never repeats. Follower execution targets the rebound tab without rewriting journal originals or quoting the former tab. Exact donor ACKs seal routing clocks and retire the menu. Reader/execution capabilities, source custody and detached replies stay separate; busy hints coalesce.
- `Runtime state`: In-memory lifecycles now use isolated pure TypeScript transitions and domain-owned effect shells. A shared leaf runner drives preview, typing, model switching, grouped input, compaction and follower recovery without adding a runtime dependency; durable admission, custody, Workspace and IPC retain their existing transactional owners.
- `Preview ordering`: A publication waits only for its preceding draft and publications, never a later draft that waits for it. New turns and sessions detach old preview dependencies, and late draft, timer or publication settlements cannot unblock or overwrite replacement work. Final replies still drain their own issued draft without post-final clearing.
- `Model switching`: Restarting or clearing a switch now consumes its staged model and continuation together, preventing an old tool settlement from aborting the continuation again. Synchronous nested controller calls retain the outer continuation context and abort handler.
- `Grouped input`: Albums and split text share one fenced pending-group lifecycle. Separate text batches end at a message identity rather than a mutable count, and a synchronous dispatcher failure retains the input and schedules retry instead of leaving the group permanently dispatching.
- `Typing ownership`: Queue dispatch preserves its exact Thread; Threaded Mode refuses missing targets and stops Classic chat-only loops on mode changes. Context/generation and loop-owner fences guard starts, queued HTTP/IPC issuance, ticks and awaited lifecycle continuations without letting stale work claim replacement typing. Typing never replays HTTP or transport fallback after failure; follower callbacks stay local. Compaction retains its own loop and preserves agent-owned activity.
- `Reconnect lifecycle`: Follower startup restores its exact session's retained Thread after proving the former runtime PID absent and no registered peer owns it; live/unknown predecessors stay protected. Connect notices use acknowledged display titles, not provisional generated names. Manual Connect/Restore retain prepared context, read-only checks, committed slots and journal history. Stale recovery cannot change a replacement connection; stopped leader startup cannot poll or publish its endpoint.
- `Thread surfaces`: All is input-only: sends, drafts, media, forwards and activity require a concrete Thread; implicit fallback and aggregate output are refused. Routing failures retain input, not All notices. Voice/files/albums enter one routing tab. Exact Linux/macOS home displays as Home/home with normal suffixes; manual names and other modes stay unchanged. Restore publishes acknowledged titles to heartbeat/TUI without changing generated identity; late old-target title ACKs are ignored.

## 0.54.4: Restored tabs take their Pi's name

- `Restore title`: Restoring a Pi into a routing tab ("move Pi into this tab") now renames the tab to that Pi's Thread display title, as Workspace Restore already did; previously a live-rebind Restore left the tab named `🚦 Routing`. A failed rename is recorded and never blocks the Restore.
- `Native routing tabs`: An `All` input now also adopts a generically named native tab (desktop `New Chat`) that its client created immediately before it, not only a tab named after the input (mobile). Desktop and Android clients, with user topic creation allowed or not, each end with exactly one routing tab; a client's own brief native name before the rename cannot be prevented.
- `Reclaimed leader tab`: When the leader's own tab is gone (for example after deleting every tab) and a new tab from `All` is reclaimed for it, the leader's Workspace binding now moves to that tab with its slot and name instead of gaining a second slot, and the tab is renamed to its display title instead of staying `New Chat`. Restore and labels no longer point at the deleted tab.
- `Display titles`: A Thread whose tab has no acknowledged title yet (fresh, moved or reclaimed) now shows its display-mode title, such as the directory title, in the Restore menu and after Restore, instead of falling back to its generated slot name.
- `One-shot routing menus`: Every final routing choice now deletes its menu. A live-rebind Restore left the chooser in the tab, a Workspace Restore kept it until old-Thread cleanup, which may never come, and Cancel replaced it with a notice. A restored tab stays as the Pi's Thread; a routing tab with nothing left to route is still removed. A delivered Workspace Restore answers `Restored`, not `Restore unconfirmed`, and the Restore submenu now reads `🔁 Restore a Pi into this tab:`.
- `Restore history`: An input sent from `All` now moves into the routing tab opened for it, on desktop and mobile alike: the tab starts with a silent forward of the input, its menu replies to it, and the original leaves `All` once the copy is confirmed. A Thread restored into that tab keeps the prompt it answers instead of losing it, since the Bot API files such inputs in `All` even when mobile first draws them in the tab.
- `Old tab cleanup`: After a live-rebind Restore, the old tab is deleted right after Pi finishes answering the moved input, instead of at the next paced retry, which could add up to about 30 seconds and later a full minute. Cleanup still waits for an idle session; a settled agent only wakes the waiting retry early.

## 0.54.3: One routing tab on mobile

- `Mobile routing tab`: Sending a command or prompt from `All` in mobile Telegram no longer leaves an extra tab named after the input. The mobile client creates that native tab itself before delivering the input to `All`; the bridge now adopts it as the routing tab and renames it, instead of creating a second tab beside it. Desktop behavior is unchanged.

## 0.54.2: Diagnosable ownership checks and safe app cancellation

- `Ownership checks`: An ownership check that cannot be verified no longer silently stops a live transport. Each such miss is recorded (`ownership-check-failed`) and polling stands down only after two consecutive tolerated misses; a confirmed loss is recorded as `ownership-lost` and stands down at once (#319).
- `Generative Apps`: A cancelled app method can no longer start a process: an abort that arrives before the method calls `run` previously let the worker spawn a child that its own termination could orphan.

## 0.54.1: Followers go offline when Threaded Mode is turned off

- `Threaded Mode downgrade`: Turning Threaded Mode off in BotFather now takes followers offline instead of looping between `electing` and `disconnected` (and filling the log) against a leader that switched to classic polling; reconnect with `/telegram-connect` after turning it back on. `/telegram-disconnect` on a follower without a live leader now disconnects locally and reports the Thread as kept, and a pending recovery retry no longer re-registers a disconnected follower.
- `Ownership reads`: A lock-free ownership check that races a concurrent `state.json` replacement is now retried and confirmed through the serialized path before the leader stops polling, so a transient read miss (seen on slow Windows runners) is no longer mistaken for lost ownership. The integration test for a revoked follower provisioning now waits for its asynchronous lease release.

## 0.54.0: No periodic disk writes while idle

- `Journal serialization`: The update journal no longer borrows the `telegram.json` lock. Journal operations serialize on their own `tmp/pi-telegram/runtime/journals.transaction`, so receiving messages and repairing journals never touch the config file or its guard; only config writes and sender admission still take it. Bus protocol moves to v3 so 0.53.x peers, which serialize on the old lock, cannot register alongside 0.54 writers.
- `Idle status writes`: The persisted runtime status no longer stores poll-cycle timestamps, so an idle connected session stops rewriting `state.json` after every long-poll response.
- `Leader liveness`: The leader no longer rewrites `state.json` every two seconds. A dead PID is taken over at once; a live but frozen Threaded Mode leader is replaced only after an authenticated `bus.probe` proves it unresponsive, bound to that exact owner. Classic mode never takes over a live PID silently: `/telegram-connect` asks first. An idle connected session now makes no periodic disk writes.

## 0.53.2: Idle runtime without lock churn

- `Idle disk load`: Polling-cursor and status reads of the update journal no longer open config and journal transactions, so a connected idle session stops creating `telegram.json.transaction.staged.*` and `inbox.json.transaction.staged.*` guard folders; only reads that need repair take the serialized path. Unchanged runtime status snapshots are compared before locking and skip their `state.json` transaction.

## 0.53.1: Text replies without false voice errors

- `Voice artifacts`: A reply plan without voice content no longer reaches outbound voice artifact delivery, so plain text replies stop recording "every voice synthesis provider failed" delivery errors; explicit `telegram_voice` markup and genuine synthesis failures keep their existing fallback behavior (#318).

## 0.53.0: Live Thread rebinding, routing tabs and Windows support

- `Live-rebind state`: Atomic same-session Workspace binding/operation publication, fenced recipient application and bounded one-shot cleanup scheduling. Failed/unknown cleanup keeps the new binding without blocking the next attempt; chooser retirement keeps saved inputs. Shared-state retries recheck captured authority before every rename, so a revoked grant cannot overwrite retained state.
- `Live-input preparation`: Fresh recipients hold groups before append; leaders reuse unsettled originals without copy or reexecution. Saved singleton readiness binds only its genuine warm carrier; cold/replaced/discarded sources cannot mint ACKs. Both roles use exact queue scopes, receipt/readiness publication and native completion observation. Caller/worker authority gates release; failed copies use fenced disposal. Queue acceptance is never removal, replay or another queue grant.
- `Live-rebind peers`: Both-role local wiring preserves exact donor CAS and detached recipient delivery. Non-ordering Commands work protects held rendering/API and unknown effects after disposal/rebinding; cleanup refuses pending/unknown work. Only the explicitly marked, read-only recipient work observation may outlive source custody; generic observation cannot revive it. Authenticated IPC and both-role cleanup witnesses stay distinct from activation and actual Pi/client acceptance.
- `Staged live routing`: Prompt and supported command selections share save/apply/release through native owners. Albums preserve grouped receipts and unrelated input across busy work/lost replies. Binding/claim conflicts and journal/profile-key drift refuse without replay or rollback; other bindings/profiles stay exact. Templates and `/continue` retain no-fold admission.
- `Command authority`: Registry plans retain both-role custody, template identity, exact ACKs, no-fold receipts, donor CAS and independent delivery. Retired facades are removed; inspection is private behind `settle`, and ordinary command/prompt dispatch returns one owned function. Control assembly uses Queue contracts/controller and preserves append → report → dispatch. Target projection preserves field absence. Native abort retires heavy receipt-index records to refusal markers, never fallback.
- `Handler and menu fixes`: Command-template `when` skips a falsy handler (selection falls through) and guarded steps, including enclosing-node guards; `recover` runs only between failed retries. Thinking-menu buttons refuse during voice replies. Every All-tab input, albums included, gets a 🚦 Routing tab; Cancel shows a notice and removes it right away, even if slow or other tabs wait; a consumed menu-picked command also leaves All. Route menus list 🧵 threads; restart revives a waiting chooser.
- `UI and coverage`: Toasts are plain text without emoji or a final period, sent as written; menu and routing-tab navigation answers silently; list items use `<code>-</code>`. TUI status keeps acknowledged Thread-name casing. Real Pi SDK fixtures cover queued prompts/buttons across held tools and compaction; damaged-state fixtures cover invalid admission and outbound delivery. Unsupported extension selection preserves originals and bindings. Stale downgrade and Thread-store measurement scripts are removed.
- `Windows`: Restore, live rebinding, cleanup census and scoped queue ACKs run on Windows through the same strict journal reads, guarded by handle identity where no-follow opens are missing. Process birth is proven from creation ticks, so reused PIDs no longer pin dead owners' work. Workspace and app file replacement retries sharing violations, follower control replies get the 8-second liveness window, and CI runs every suite on Windows.

## 0.52.2: Polling recovery, safe disconnect and Windows downloads

- `Polling recovery`: Non-conflict poll/admission failures back off from 1 to 30 seconds and keep retrying, allowing recovery after prolonged outages without manual reconnect. Backoff resets only after durable admission succeeds; persistent competing-client conflicts retain their existing terminal stand-down.
- `Disconnect safety`: Failed or unavailable Thread cleanup still attempts one captured local transport stop without bypassing Workspace fences. Reconnect revokes stale cleanup/stop continuations; delayed teardown cannot release replacement ownership. Unconfirmed cleanup is reported without claiming it was skipped, while uncertain stop/release outcomes remain incomplete and are never blindly retried ([#310](https://github.com/llblab/pi-telegram/pull/310)).
- `Windows downloads`: Publishing a complete attachment retries transient Windows `EPERM`/`EACCES` sharing failures for at most six rename attempts, without replaying HTTP. Cancellation stops the bounded wait; permanent/non-sharing failures still propagate and remove the private partial file. Concurrent downloads retain deterministic names and complete-file publication.

## 0.52.1: Finite chooser lifetime, continue cancellation and callback copy

- `Chooser expiry`: Fixed 60-minute clocks end unselected/unacknowledged donor routing without archives or replay. Fully resolved disposable tabs use fenced one-shot cleanup; accepted queues, independent work and restored Threads survive. Confirmed expiry clears worker custody even if cleanup fails; metadata retries use body-free proof and never repeat an issued delete. Cold startup preserves deadlines, and queue admission retains selected lifetime metadata.
- `Continue cancellation`: Negative reactions to an original standalone `/continue` now settle and remove its exact waiting continuation, even while other work runs. Other prompts, the Pi-owned dispatched head, active work and synthetic model continuations remain untouched. Positive reactions preserve the control lane; failed receipt settlement keeps the item waiting, and duplicate reactions cannot cancel twice.
- `Callback copy`: Shared typed callback toasts omit a terminal sentence period on direct and follower delivery. Questions, exclamations, ellipses, in-chat notices and explicit raw API payloads keep their punctuation.

## 0.52.0: Workspace Restore, routing lifetime and resilient runtime storage

- `Restore foundation`: One snapshot owns binding, slot, targets and one-shot grants. Publication and late creation receipts share a transaction; unnamed owners round-trip. Unknown or contradictory creation evidence blocks new Restore; absence and expiry never prove availability. Loading validates receipts before replacing working state, preserving disk, memory and source protection on conflict. Recovered targets survive expiry; conflicting creation stays blocked.
- `Follower routing`: Readiness binds the acknowledged session ID; stale registrations refuse. Originals settle only after exact durable ACK; chooser callbacks keep their publisher. Forward issuance is never repeated, cancelled or restored after restart. A follower acknowledges a repeated delivery within 24 h/4,096 deliveries without re-running it, even after completion. Full-slot lost apply/inspect replies resume by fresh inspection, preserving siblings and accepted work.
- `Restore composition`: `workspace-restore-v1` replaces legacy Restore/replacement IPC. Acceptance precedes scoped disposal; cold forwarded, command and queued ACKs recover without replay. Confirmed whole-receipt origin supports subset scopes without ordinary sibling markers. Lost replies read proof, never dispatch; issued disposal closes readiness. Queued admission cannot grant cleanup. Scoped ACKs use bounded immutable retention. Missing proof and unknown cleanup stay protected.
- `Restore protection`: Restart forgets unfinished Restore without rollback; unsupported historical originals stay retain-only, including on bound Threads. Cleanup unions predecessor/current references; absent or shared custody blocks it. Interrupted close, pre-disposal interruption and lost-ACK successor readback never repeat apply, delivery or disposal; missing proof, context or canonical identity holds settlement. Without POSIX no-follow journal handles (Windows), Restore fails closed.
- `Pi lifecycle and UI`: Requires Pi ≥1.0.0. Compaction observer expiry preserves late native success/failure/cancellation notices and Activity correlation. Thinking stays in its chooser; Main returns to root. `/next` keeps HTML/order/target. Video `.webm` / `video/webm` and animated `.tgs` / `application/x-tgsticker` stickers never enter image payloads; static WebP is unchanged, formats follow Bot API flags ([#311](https://github.com/llblab/pi-telegram/issues/311)).
- `Storage`: Runtime state moves to `tmp/pi-telegram` with only shared `state.json` and `logs.jsonl` root files, under the canonical agent directory even if symlinked; released `tmp/telegram` is never read, migrated or deleted. `/telegram-connect` replaces a damaged shared state with a fresh empty one and continues, forgetting every profile's runtime continuity; access errors still refuse. Owner/epoch and follower context/generation races block stale writes; a fresh connect reuses the remote binding.
- `Unbound routing lifetime`: Confirmed prompt choosers get one durable 60-minute choice deadline; refresh/restart never renew it. Valid selection within the hour freezes expiry before effects. Unselected originals are retained privately before journal removal, even without a visible tab. TTL never deletes Threads, stops Pi or cancels accepted/uncertain work ([#307](https://github.com/llblab/pi-telegram/issues/307)).
- `Retained input cancellation`: Commands and prompts share Reroute/Restore/Cancel. Titles: `/command` or `New chat`; Back restores original text, root-only Cancel retains originals. Fresh owner-authenticated implicit Telegram tabs use the same temporary lifecycle; titles and historical signals grant nothing. Last Cancel tries one delete after 1 quiet second; positive ACK is required, uncertainty never retries ([#307](https://github.com/llblab/pi-telegram/issues/307)).

.

## 0.51.6: Connection resume and Workspace recovery hotfix

- `Workspace slot recovery`: Confirmed pressure-retirement deletion invalidates the exact stale active-target record before binding removal. Same-process and successor retries finish a retained `commit-ready` fence without repeating Telegram deletion, preventing exhausted A–Z slots from deadlocking on `protection-changed`. Includes [#305](https://github.com/llblab/pi-telegram/pull/305).
- `Connect lifecycle`: `/telegram-connect` checks plain session generation before reading Pi context getters after awaited work. Replaced commands cannot publish stale connection notices or retry startup against the old session; config, startup, recovery and takeover confirmation discard obsolete results.
- `Resume connection`: In-flight `/telegram-connect` or an already connected bridge carries bounded same-process intent into the resumed session, retaining the selected profile but not the source Thread. Startup restores the destination's exact binding or provisions its own slot; cancellation, expiry and late completion cannot revive obsolete work.
- `Thread binding isolation`: Session-aware startup no longer reuses another session's active target or legacy instance binding. Pending Thread creation records its Workspace binding key; unproven or foreign-session recovery is blocked without consuming evidence or repeating creation.
- `Connection feedback`: Manual/resumed connection failures use compact cause-and-action notices rather than raw exception guidance. Detailed errors remain in redacted diagnostics; recovery success produces one short notice, and failed disconnect keeps Pi open without a duplicate exception banner. Delayed disconnect completion cannot touch a replaced Pi context.
- `Model continuation`: In-flight model switching injects one compact line with the resume instruction, selected model and optional thinking level, preserving the control lane and exact reply target.
- `Lifecycle ownership`: Connect intent and resume scheduling belong to the existing session lifecycle domain; compact failure formatting belongs to status. Transport authority, durable bindings and queue custody keep their existing owners, without introducing a separate connection domain.

## 0.51.5: Follower Thread new-session hotfix

- `Follower Thread /new`: Telegram `/new` now starts a new session in a follower's Pi process and preserves its Thread binding. The leader publishes and later claims the durable replacement intent through capability-gated, generation-fenced bus requests, validating its own live registration and Workspace binding before accepting the follower's request. Incompatible or stale leaders fail closed rather than silently switching sessions.
- `Follower restore diagnostics`: Session startup now records when automatic follower restore lacks a session binding, Threaded Mode, or leader-side Workspace authority, or finishes without connecting. Restore-only refusal still cannot create a new Thread; `/telegram-connect` remains the explicit recovery path.

## 0.51.4: Resolver-owned Skills and drift-safe Git installs

- `Resolver-owned Skills`: Auto-discovered user/project checkouts now contribute source Skills even when Pi selects their compiled entrypoint, while manifest-loaded npm, Git, and Pi Kit packages retain `pi.skills` filters and package provenance. Resolver regressions cover checkout and filtered-package behavior; unsupported source manifest aliases are removed.
- `Drift-safe distributive`: The compiled runtime and Skill tree are now committed for self-contained Git installs. Builds compile into a temporary candidate and use a rollback-safe swap; validation rejects stale committed output without silently repairing it.

## 0.51.3: Follower recovery and filterable Skills

- `Follower slot reconciliation`: Re-registration now treats the exact Workspace claim as canonical when a retained follower record carries a different slot. It repairs the record before binding commit, preserves the unrelated binding that owns the stale letter, and makes repeated registration idempotent instead of returning `Telegram Workspace binding claim changed.` forever.
- `Filterable packaged Skills`: Compiled npm/git installations now leave bundled Skill discovery to the `pi.skills` manifest, so Pi package filters can select or disable individual Skills. A raw TypeScript checkout under Pi's `extensions` directory still contributes its source Skill root through `resources_discover`, preserving local-repository development without double-owning installed resources.

## 0.51.2: Model switching and typing continuity

- `In-flight model switching`: Telegram model selection can again stop, switch, and continue any interruptible agent run in the current Pi session, including local/TUI work without an active Telegram prompt. The exact model-menu chat/Thread/message supplies fallback continuation ownership, active tools defer abort until settlement, and cancellation/session boundaries clear both selection and target state instead of returning a false busy response.
- `Typing continuity`: Native presence now refreshes only the assigned Thread every three seconds instead of duplicating each action into aggregate `All`. The leader admits at most one concurrent action per chat and shares Telegram 429 cooldown across that chat's Thread keys. Compaction preserves a pre-existing agent typing loop instead of claiming and stopping it, addressing both multi-instance flicker and lifecycle gaps.
- `Typing status truthfulness`: Failed `sendChatAction(typing)` calls remain bounded structured diagnostics but no longer replace a healthy connected/leader/follower status with `error`. Optional presence failures therefore cannot misreport transport health after the actual turn and delivery continue successfully.

## 0.51.1: Queue transitions and follower heartbeat stability

- `/next lifecycle notices`: Target command composition now forwards request, exact-turn marker, and cancellation ports. Busy `/next` orders abort then selected-prompt dispatch notices; failures cannot block dispatch, and `/abort`/`/stop` cancel stale notices. A successful dispatch notice keeps first-reply ownership through agent start, so later answer messages do not repeat the queued-prompt reply. Rapid ordinary messages remain distinct turns.
- `Follower heartbeat stability`: Follower heartbeats now use a dedicated eight-second response deadline aligned with leader stale-liveness policy instead of the generic one-second local-RPC default. Ordinary multi-second TUI/event-loop stalls therefore retain registration and stable `follower` status rather than destroying the socket, producing leader EPIPE noise, and entering repeated reconnect cycles.

## 0.51.0: Safe Workspace rotation and follower readiness

- `Workspace slot rotation`: Fresh allocation reclaims the oldest proven inactive slot only at full A–Z pressure. Exact grouped receipts may be journal-CAS discarded only after complete source inspection proves every process-birth owner dead. Live/unknown owners, partial groups, handoffs and unrelated work stay protected. Fresh protection precedes Thread/history deletion and slot reuse. Pi sessions/files/memory/journals remain; restore-only never evicts; ambiguous deletion never replays.
- `Workspace ownership`: Verified detachment records first inactivity without clearing work; preserved Threads retain binding and letter. Quit requires quiescence and excludes reload/new/resume/fork. Dead-follower proof is registration/profile/epoch fenced; replacement cancels it. Leader startup waits one follower-staleness window before contracting directory suffixes, preventing election/re-registration flicker while still removing a suffix after the roster settles.
- `Workspace rejection recovery`: Proven Telegram rejection now cancels pressure retirement without deleting its binding or permanently blocking admission. Durable rejection survives interrupted intent withdrawal and fence release; recovery finishes cancellation without another delete. Fresh attempts use distinct authority, while network/5xx/malformed or mismatched outcomes remain fenced without replay.
- `Storage path authority`: Exact-path preflight rejects aliases without repair. Bounded inventory covered every current/retained CWD hint and the sole known profile; no defective-path source was present. Dedicated profile-only polling/admission resolvers now bind the configured agent directory, preventing profile names from becoming CWD-relative roots. Composition invariants reject the former callback shape; retained canonical v1 queues remain untouched.
- `Worker, follower and answer readiness`: Prepared workers renew expired capabilities; retained access holds references. Follower admission requires current registration, context and session preparation; stale replies cannot restore stopped work or erase newer authority. Post-await fences protect completion and media enqueue. An exact Telegram intermediate answer now suppresses identical final settlement, preventing duplicate persistent replies. Production custody stays disabled.
- `Receipt and handoff authority`: V3 dispatch and owner lookup validate current custody; settlement requires an exact completion ACK, not lost readiness. Confirmed receipts allow local cleanup without replay. Control reconciliation uses the serial payload boundary rather than cloning executable callbacks, preserving recipient-local execution and donor retention on rejection/lost ACK. Native tests cover the actual reconciler and wire codec; custody activation stays gated.
- `Pending queue safety`: Default routing ignores Business deletions outside the bot-chat namespace; raw handlers still observe them. Workers retain newer wakes without clearing later failures or replaying unknown outcomes. Only immutable exclusions bypass mutation guards. Accepted work progresses after transport loss; prepared v3 workers drain excluded pending input after restoration/restart through veto-only removal, never raw completion. Custody activation stays gated.
- `Installation and session docs`: Aligns the documented Pi minimum with package peers and describes the supported Telegram `/new` path without implying general remote session navigation.

## 0.50.1: Queue, lifecycle, and Workspace hotfixes

- `Workspace slot recovery`: Uses the canonical binding returned by target-deduplicating Workspace commit for the live leader record and connection result, preventing a provisional recovery slot from consuming a second letter and falsely blocking follower registration at A–Z capacity.
- `Guest queue Skip`: Lets the leader discard a waiting Guest Mode prompt directly from the queue menu while other work is active. Guest callbacks use stable queue identity, settle durable admission before removal, stop placeholder rotation, and visually clear the inline globe placeholder without starting a model turn.
- `Internal lifecycle safety`: Binds each armed `/telegram-internal` lifecycle action to an unpredictable one-use token, so manual, mismatched, and replayed calls cannot consume or execute it.
- `Command surface`: Uses Pi-style argument-first autocomplete hints, keeps descriptions concise and punctuation-consistent, uses `profile` consistently, describes `/telegram-internal` as a manual-use warning, and removes Workspace Thread naming from `/telegram-connect`; Thread names remain configurable from Telegram.

## 0.50.0: Internal lifecycle gateway and thinking cadence

- `Internal lifecycle gateway`: Replaces the session-specific technical command with one `/telegram-internal` gateway for runtime-armed typed actions. Manual invocation performs no action and explains that the command cannot be run manually; settled `/new` replacement retains the same lifecycle and terminal-result guarantees.
- `Thinking cadence`: Thinking now follows the same cadence as answer drafts: it accumulates the opening frame for two seconds, then updates at most once every two seconds while still flushing buffered reasoning when the block completes.

## 0.49.0: Unified fresh-session continuity

- `/new`: Classic and Threaded Mode now share one confirmed fresh-session flow. The settled callback deletes its dialog and publishes an expiring exact-target intent; a same- or cross-process successor preserves the classic chat or re-keys the Thread/slot/name, atomically claims once, then sends one terminal result. Identity mismatches fail closed.
- `Command menus`: Both Telegram command menus now keep the primary sequence `/start`, `/compact`, `/new`, `/continue`, `/next`; the niche `/name` command remains available but moves out of menus into the Thread display Settings guidance.
- `Classic Settings`: Hides both Thread display and Thread cleanup controls when Threaded Mode is unavailable, rather than exposing only half of the Thread-specific surface.
- `Thread display`: A current Thread with a manual `/name` override now appears as `custom` on the Settings row and detail heading; choosing any automatic mode clears the current Thread's override, reapplies that projection, and selects it again. Successful interactive rename/reset now settles its source before asynchronously publishing the result, so immediate `/new` cannot replay the consumed name after replacement; cancellation reports only its completed result.

## 0.48.3: Assistant publication identity hotfix

- `Thread restore display identity`: Restoring or reclaiming a Thread now renames the destination from its current Workspace display title when available, rather than leaking the internal baked slot name such as `Moss` into directory-title mode.
- `Assistant publication identity`: An empty terminal assistant message may recover an earlier preserved answer, but it no longer republishes that text when the same Telegram intermediate output was already admitted; the pre-send turn fence also prevents lost-acknowledgement retries while allowing later turns.

## 0.48.2: Follower promotion recovery

- `Follower promotion recovery`: A failed follower-to-leader promotion, including unavailable Thread slot authority, is now contained as a retryable bus recovery event instead of escaping a detached heartbeat recovery promise and terminating Pi.

## 0.48.1: Truthful terminal queue count hotfix

- `Terminal queue status`: The yellow `+N` suffix now counts only executable prompts still waiting in the Telegram queue. The current agent run never contributes—whether it started from Telegram, the terminal, or autonomous continuation—and a dispatched Telegram prompt leaves the visible count before its run settles.

## 0.48.0: Unified activity and Thread display

- `Unified activity`: The terminal keeps its stable `connected`, `leader`, or `follower` identity while work runs. Active work uses the same green Queue count as queued items, while Telegram typing projects every agent run—including local or autonomous work—into the assigned Thread and aggregate `All` target.
- `Thread display`: Settings now present the exact profile configuration values `letters`, `names`, `directory-title`, and `directory-snake`, place title case first, and omit the redundant live-preview block. Concurrent `directory-title` slot suffixes use one plain space instead of a middle-dot separator.
- `Session-aware Thread binding`: Operator live smoke confirmed same-session restoration and distinct concurrent sessions in one directory without duplicate Threads or letter slots, completing the remaining acceptance gate.

## 0.47.0: Built runtime and live surfaces

- `Startup`: npm installs now load a compiled JavaScript extension from a nested `dist/pi-telegram` entrypoint while source checkouts retain `index.ts`. Stable public subpath exports ship compiled JavaScript plus declarations, packaged Skills follow the distributive root, and validation checks the built extension import.
- `Button authoring`: Native `telegram_button` fences now accept adjacent top-level JSON/CML objects without an outer array or commas as vertical singleton rows. Explicit outer matrices remain equivalent, nested arrays still own horizontal layout, and malformed sequences activate no controls.
- `Activity`: Native typing remains continuously re-armed during agent/message work, pauses only for local UI prompts, resumes for unsettled agent or compaction work, and retargets queued turns without leaking keepalive ticks across Threads; transport and session fences still suppress stale actions.
- `Live views`: Validated `refreshAfterMs` drives non-overlapping timers after hinted `telegram_bind` delivery. Refreshes and current-surface actions edit one generation-fenced Delivery handle through the Markdown/button planner across classic, leader, and follower targets; hints reschedule and omission closes. Retryable failures retain one frame; unavailable messages invalidate with a bounded diagnostic. Take, shutdown, and replacement fence late refreshes and cancel memory-only surfaces.
- `Thread display`: Adds `directory-snake` and `directory-title` with Unicode-aware path tokenization, uppercase-abbreviation preservation, live previews, title projection, and peer capability fencing. Slot suffixes now follow authenticated concurrent same-directory ownership; dormant bindings and sticky legacy metadata are ignored. The retired `directories` key resolves to Letters and is omitted from Settings, leaving exactly Letters, Names, Directory Snake, and Directory Title.

## 0.46.0: Session-aware Workspace Threads

- `Session-aware Thread binding`: Workspace identity restored session-qualified bindings from Pi's stable public session identity, so reopening, resuming, or replacing a process reclaims the same Telegram Thread and letter while distinct sessions in one directory keep independent targets. Strict legacy cwd-only records remain inert and coexist safely; protocol v2 rejects mixed 0.45.x peers before provisioning, and exact-session cleanup, displacement, rename, promotion, and slot-pressure fences are preserved.

## 0.45.11: Consumer-owned companion semantics

- `Extension boundaries`: Removes consumer-specific state-scope emoji from the Telegram UI registry. The bridge continues to own generic Rich Message headings and inspection semantics, while companion extensions independently own their domain labels, composition rules, and presentation through the public section API.

## 0.45.10: Rich headings and state-scope markers

- `Rich section headings`: Public Rich Message block types now include native headings, allowing companion sections to place a fixed title above sibling disclosures instead of wrapping the entire view in another collapsible block.
- `State-scope markers`: Registers 🌐 Global, 📂 CWD, 💬 Session, and 🧬 Effective as canonical state-scope semantics for chooser buttons and selected-scope headings, with composition flowing Global → CWD → Session → Effective.

## 0.45.9: Rich sections and exact queue continuation

- `Extension Sections`: Public section contexts now expose `openRich(message)` for one standalone Telegram Native Rich Message routed to the exact callback chat/thread with normal message-ownership recording and scoped callback diagnostics. Companion extensions can reuse native `details`/`pre` disclosure without raw bot access; `👁` is the canonical read-only inspection marker.
- `/next` ordering: Active interruption settles before continuation is announced. The notice is bound to the exact selected queued item and revalidates queue identity, readiness, admission, pending mutations, and transport authority before dispatch; removal, clear, reordering, concurrent append, or transport loss cannot transfer stale intent to unrelated work.

## 0.45.8: Follower Forwarding Hotfix

- `Follower Forwarding`: Message-ownership lookups now project the matching live registration's protocol identity before forwarding. Voice/message and edit retries, message-only callbacks, and reactions no longer stall on an incomplete cached owner after a rejection or re-registration. Exact generation, binding, protocol, and durable-receipt checks remain enforced.

## 0.45.7: Queue Enqueue Race Hotfix

- `Queue Enqueue`: Asynchronous voice/file preparation no longer restores consumed prompts or overwrites newer queue changes, preventing a settled phantom head from blocking accepted work. Final assembly uses current queue state and allocates order at commit; abort-history folding retains only surviving intended prompts and receipts while preserving a handed-off head until `agent_start`.

## 0.45.6: Guest Placeholder And Delivery Hotfix

- `Guest Placeholder`: The guest ACK answers with the first bold globe frame (`🌎 Working on it.`) and rotates `🌍`/`🌏` once per second with the dots growing every two seconds. Rotation now completes whole 6-frame cycles and stops only after the 20 s minimum, so a pending answer holds the cycle's final frame (`🌏 Working on it...`) instead of cutting mid-step; a 26 s safety bound stays clear of the ~28 s Telegram flood-control wall, and error backoff and pre-replacement cancellation are unchanged.
- `Guest Answer Delivery`: The guest replacement now falls back to the run's latest completed assistant text when Pi's final assistant message is empty, so an answer preserved by a companion extension's fallback turn (for example State Flow's suppressed final:true patch turn) is still edited into the guest message instead of being skipped as "no editable text".
- `Rate-Limit Visibility`: A `429` retry wait now records an `api` runtime event with the method, wait duration, attempt, and server `retry_after`, so a silent flood-control pause before the final guest replacement is visible in the runtime log instead of appearing only as a frozen frame.
- `Thread Display Hint`: The Thread display settings card no longer carries the manual `/name Name` override hint; the current-value line, the three mode descriptions, and the live chooser are unchanged.
- `Queue Empty Headings`: The default empty-queue line and every rotating refresh title drop the trailing period, so the fully bold queue headings read as headings; wording, emoji, rotation order, callbacks, and refresh behavior are unchanged.

## 0.45.5: Queue Refresh Icon Hotfix

- `Queue Refresh Icon`: The queue menu's Refresh row now uses `🔄`, the canonical refresh glyph, reserving `🌀` for the State Flow Telegram identity. The button label is the only change; queue refresh behavior, callbacks, and the rotating empty-queue notices are unchanged.

## 0.45.4: Draft Cadence Hotfix

- `Draft Cadence`: Each preview segment now holds its first frame for one full two-second interval from its first visible text, so the opening draft is an accumulated passage instead of a single streamed word. Later frames keep the trailing cadence, message/turn rollover preserves the remaining interval and reopens the window, and sealing or final publication still cancels the pending timer; first frames no longer ship immediately.

## 0.45.3: Thread Display Names Hotfix

- `Thread Display Names`: Settings again offers the dictionary naming mode as the second chooser between Letters and Directories. Names shows each Workspace's generated slot-letter palette word, such as `Anchor` for slot `A`; switching renames live tabs and fresh tabs start under the active projection. `profiles.<name>.threadDisplayMode` persists all three values, absent or invalid ones resolve to Letters, and Names works with legacy followers that predate `thread-display-mode-v1`.

## 0.45.2: Provider-Compatible Bind Schema Hotfix

- `Provider-Compatible Bind Argument`: Serializes the `telegram_bind` `argument` schema as an inline builder-made JSON-value union bounded to four container levels, with no `$ref`/`$defs` recursion or raw TypeBox marker leakage; OpenAI no longer rejects every request with "Recursive JSON schemas are not currently supported" (#273) and Gemini no longer rejects the unknown `~optional` field (#269) while the tool is registered.

## 0.45.1: Guest Mode And Channel Media Hotfixes

- `Environment-backed bot tokens`: `telegram.json` profiles may store an exact `$NAME`/`${NAME}` reference instead of a copied token. Resolution happens only at validation/activation boundaries, including pairing identity hashing; setup prefills the first supported alias, validates the resolved value, and persists the alias; literals stay compatible; unresolved references fail closed with a redacted named-variable diagnostic in setup, connect, and status.
- `Guest Mode`: Records a failed guest answer as a delivery runtime event instead of rejecting the agent-end hook, so an expired guest query no longer surfaces as a Pi extension error or skips the next queued turn; the Pi-failure notice answer is contained identically. Every guest query now receives a bold `⚙️` ACK and later replaces it through `editMessageText` with the returned `inline_message_id`; an owner-run live acceptance confirmed this update path.
- `Guest Speed`: Guest turns never emit streaming draft previews, because one guest query allows exactly one answer and cannot be patched afterward. Their prompt ends with the compact transport hint `[guest] delivery: answer quickly with one concise, self-contained reply`, aligned with the existing `[voice] delivery: …` context style.
- `Channel Media`: `telegram_message` channel delivery uploads one .jpg/.jpeg/.png/.webp photo or .mp4 video with `text` as its HTML caption, validating kind, size (photo ≤ 10 MiB, video ≤ 50 MiB), and 1024 visible caption characters; unsupported types and albums are rejected. The channel-post journal binds kind/file name/size/SHA-256 plus caption, so duplicates and lost acknowledgements never re-upload, and media edits replace captions via `editMessageCaption`. Markdown spoilers render as `<tg-spoiler>`; live image publication passed.

## 0.45.0: Durable Workspace Threads

- `Workspace Admission`: Preserves saved names over follower hints during dormant recovery and target replacement. Explicit same-directory connection skips live peer bindings and allocates the next identity without copying their targets; startup restore remains allocation-free. Regressions cover competing names and concurrent claims. No-op snapshots ignore object-key ordering and skip filesystem writes while retaining fresh disk comparison and exact-owner commits.
- `Durable Authority`: V3 custody owns acquire/start/settle, recovery, handoff, and grouped queues. Durable source IDs replace raw tokens. Workers consume settled custody; unknown/legacy-retry state quarantines. Gated v3 binds identities, rejects legacy mutation, and accepts retry-safe queued handoff; cancellation clears blocking. Tail drains behind blocked custody. Mutually capable bus peers wake one accepted source claim without copying execution. Production stays disconnected.
- `Workspace Recovery`: Dormant targets require visibility proof; cold recovery follows opening order. Cleanup retains names/slots, and followers restore exact-directory Threads without fresh allocation. Letters is the automatic default; `/name` applies a target-fenced manual display name and reset preserves recovery identity. A published unbound-command chooser completes its source, so untouched `/start` commands do not replay after restart; failed publication retains retry authority.
- `Pairing Publication`: Grants publish before authorization and preserve competing owners and later unpair/revocation. Reactions require the configured human owner; grouping follows admission. Opt-in v2 retains exclusion through replay/retry/compaction, and workers veto excluded effects. Paired-only follower v1 admission and opt-in serialization of journal-store operations are locally tested. Production stays v1/automatic first contact; migration, factory activation and confirmation UI remain gated.
- `Mobile Explanations`: Bundles the portable Show Me Skill with phone-width Markdown or HTML and distinguishes local, validated, released, and live state without inferring client behavior from source shape. `telegram_bind` now emits an explicit recursive JSON-value schema instead of an unconstrained subschema, preserving nested arguments while avoiding boolean-schema lowering that llama-server rejects. Root `index.ts` is now a thin re-export; composition lives in `lib/extension.ts`.
- `Thread UX`: Cleanup requires exact profile/binding identity, clear protection, and no competing work. One ledger separates destructive kinds; a strict work-set records permits and unknowns. **Review inactive tabs** persists candidates but deletes nothing. Retained exact identity closes absent-binding commits without re-delete; live-owner takeover fails closed. Cross-process races and binding/work-set commit faults call transport once. Settings reports redacted recovery state; production omits Clean.
- `Output UX`: Attachments precede text; Rich media comes first. Activity pairs `thinking`/`tools`. Channel sends journal verified username/numeric identity and title; listing/edit/delete tools use exact own records. Lost ACK/outcome retries across direct reconnect never resend; cross-process races grant once. Strict reads reject links, loose files, races, oversized or unknown schemas; downgrade preserves the inert file. Failures redact content, token, path, and transport detail.
- `Follower Availability`: Keeps delayed followers routable for 15 seconds, reports unregistered peers as reconnecting, and preserves the Thread while asking operators to retry. Local IPC consumes buffered acknowledgements before timeout, avoiding false peer-reset recovery while silent peers remain bounded. Thread-capability timers invalidate replaced generations before context access and catch synchronous stale-context ownership failures, preventing uncaught process exits.

## 0.44.0: Reliable Draft Previews

- `Draft Experience`: Enables previews when no current or legacy preference is configured, preserving explicit opt-outs without migration and identifying on as the default in Settings. A two-second leading/trailing throttle sends the first eligible frame immediately and then only the latest accumulated text, producing an operator-accepted rhythm on short and long answers while reducing Telegram rate-limit pressure.
- `Preview Completion`: Seals draft updates when an assistant message ends, cancels pending throttle timers, and waits only for an already-issued request. Retryable failures defer fresh frames without replaying stale bodies or delaying the final; queued, late, failed, cancelled, and replacement drafts cannot append an obsolete tail.
- `Publication Ownership`: Gives intermediate and final text one permanent publication owner, eliminating rollover duplication. Background finals capture their originating preview before admission, so delayed work cannot seal, overwrite, await, or deadlock a replacement turn. Rollover barriers remain outside Pi lifecycle hooks and release on failure or cancellation.
- `Prompt Anchors`: Preserves once-per-turn quoting across delayed text, voice, ordinary uploads, Rich media, and operational delivery. The first successfully delivered permanent response carries the originating prompt anchor; known rejection preserves it for fallback, unknown ACK avoids unsafe replay, and later responses omit the repeated quote.

## 0.43.2: Command Lifetime And Publication Order

- `All-Tab Command Expiry`: Uses the original Telegram timestamp to expire unselected Threaded Mode command choosers after 60 minutes, settle their deferred source, and reject stale buttons; replay of an expired command creates no new chooser. Active dispatch pauses expiry; failed attempts retain the original deadline, and accepted queue receipts remain protected. Excludes `/thread`, bound threads, classic mode, and invalid timestamps; storage failures retain journal authority.
- `Selected All-Tab Commands`: Settles still-deferred sources after successful local command dispatch or confirmed follower acceptance, preventing replay after chooser cleanup. Failed follower transfers retain their sources. Background menu rendering remains non-blocking, and commands admitted to the Pi queue retain receipt-governed settlement.
- `Repeated All-Tab Starts`: A newly delivered chooser for an identical unselected `/start` supersedes older sources from the same user/chat and active admission worker. Different arguments, other commands, and previously selected intents remain separate; superseded callbacks become inert. Failed chooser sends discard their in-memory attempt without settling the journal source, so retries do not exhaust chooser capacity.
- `Causal Publication Order`: Serializes bridge-owned assistant blocks, activity disclosures, active-turn finals/artifacts, and automatic compaction notices through their existing activity domain before transport routing. Compaction notices cannot overtake delayed local finals; Pi hooks do not wait for their network delivery. Captures notice/activity target and authority at admission and fences queued publications across session replacement; independent handler queues remain separate.
- `Artifact Delivery Authority`: Rechecks active-turn/session authority after voice/file preparation and recording actions. Cancellation suppresses later uploads, provider/text fallbacks, and stale Rich-message ownership writes without discarding the attachment list. Already-issued requests and in-flight synthesis are not undone; ambiguous uploads never authorize replay.
- `Final Admission`: Reserves final/error publication at the terminal message boundary and transfers it only to the originating turn before asynchronous config loading. Compaction uses the same queue instead of a separate buffer. Empty outcomes reserve no slot; replacement, preparation failure, settlement, and session reset release unused reservations. Terminal preview cleanup is background and bound to the captured draft.
- `Compaction Observation`: Fences superseded timeout callbacks and stale-context terminal hooks so they cannot clear a newer observation. The five-minute fallback remains an observer timeout, not proof of Pi completion or cancellation.
- `Activity Replacement`: Fences late config refresh, thinking acknowledgements, tool edits, failures, and settlement cleanup before state mutation or HTML fallback. Old work can no longer overwrite a replacement target/message, erase new tool arguments, or block new thinking output; loss of transport authority also suppresses fallback without requiring a session reset.

## 0.43.1: Transport And Preview Continuity

- `Conflict Stand-Down`: Stops transport after ten consecutive competing getUpdates conflicts, including ownership checks, heartbeat, monitoring, and bus teardown. Releases only the exact local lock and revokes direct authority even if release fails, while preserving accepted local queue work. A persistent terminal status and one diagnostic distinguish lost ownership from a competing external client; cancelled reconnects and stale admission cannot supersede current lifecycle work.
- `Prompt And Preview Continuity`: Treats absent/null host system prompts as empty while retaining Telegram guidance, clears completed text from preview state after successful delivery, and rejects stale session/transport completions before they can clear a replacement preview. Receipt-conflict diagnostics now include the receipt and source update ids; durable handoff verification remains fail-closed.

## 0.43.0: Native Button Blocks

- `In-Body Controls`: Renders standalone `telegram_button` fences as native button rows between paragraphs using the same singleton/mixed JSON/CML grammar and callback ownership as footer comments. Invalid/incomplete blocks register nothing, previews hide action payloads, literal examples remain inert, and HTML mode moves controls to the footer. In-body clicks acknowledge without recoloring; operator-confirmed current-client smoke passed; cross-client/follower checks remain pending.
- `Bot API Reference`: Corrects the local `sendRichMessageDraft` table against Bot API 10.3 with generation-stop parameters and draft replacement semantics, updates affected Skill indexes, and checks parity of stop-control documentation across both draft methods. Runtime generation controls are unchanged.
- `Disabled Controls`: Adds boolean JSON disabled state and the fourth CML button atom (`1`/`true` disables, `0`/`false` enables), including label-only `{Next|||1}` and blank `{|||1}` cells with no prompt or selected style. Disabled buttons stay visible without callback registration, prompt admission, or app invocation; shared keyboard types, Generative Apps, and agent Skills follow the same contract.

## 0.42.4: Thread Recovery Hotfix

- `Thread Restore`: Retains validated source and chooser identity when callback messages omit thread metadata, hides Restore in threadless/All choosers and explains how to supply a destination, rejects conflicting Restore instead of forwarding to the old target, and treats confirmed already-deleted chooser cleanup as complete without redispatch.
- `Target Safety`: Rechecks cleanup ownership before close/delete and local retirement across restore, disconnect, and provisioning paths; a rebound target is not deleted, invalidated, or reserved by obsolete cleanup. Follower restore rechecks registration generation and expected target after IPC, store-load, and persistence waits.
- `Stale Delivery`: Direct replies, menus, activity, edits, and multipart sends capture exact stale-target authority; guarded invalidation rechecks generation, profile, binding, and snapshot revision at the synchronous durable commit without replaying failed sends or redirecting accepted work.
- `State Continuity`: Snapshot reads cannot overwrite bindings or cleanup intents admitted while disk I/O was pending; equivalent persisted records retain cleanup authority regardless of property order or omitted optional fields.

## 0.42.3: Agent Diagnostics Hotfix

- `Agent Diagnostics`: Identifies `/telegram-status` as a Pi TUI command and routes agents without command access directly to the redacted diagnostic files instead of attempting a shell executable; runtime behavior and STT fallback remain unchanged.
- `Local Architecture Guidance`: Consolidates the repository-local Domain DAG Skill around canonical protocols and removes redundant self-validation configuration and a legacy recipe wrapper; the validator remains available, and this development-only Skill is not included in the npm package.

## 0.42.2: Telegram Comment Membrane

- `Transport-Private HTML Comments`: Removes every assistant-authored `<!-- … -->` block from Telegram previews, active-turn finals, connected companion projections, direct sends, and Guest Mode regardless of Markdown position or owning extension; only recognized top-level comments activate actions, unclosed tails stay hidden, comment-only text plans send nothing, and the Pi terminal transcript remains unchanged.

## 0.42.1: Prompt-Only Button Cells

- `Prompt-Only CML Buttons`: Accepts `{|prompt}` and `{|prompt|selected_style}` as canonical button cells equivalent to prompt-only JSON, so established prompt fallback supplies both visible text and queued input without a separately authored label; empty one-atom cells, prompts, styles, and voice atoms still fail closed.

## 0.42.0: Compact Action Grammar

- `Adaptive Action Grammar`: Extracts the first semantically valid JSON or positional CML payload from noisy `telegram_button` and `telegram_voice` envelopes, tolerates bounded trailing commas and unmatched matrix noise, keeps malformed named JSON on the JSON path, and retains legacy attribute parsing as undocumented compatibility.
- `Voice Action Cells`: Adds compact `{text}`, `{text|lang}`, and `{text|lang|rate}` voice actions while preserving JSON for multiline, named, and escape-heavy payloads; each voice comment remains one independent artifact and matrix-shaped voice payloads fail closed.
- `Thread-Aware Buttons`: Tags prompts created by generated-button callbacks with the same resolved Telegram Thread label as ordinary inbound turns, preserving current local labels, persisted bindings, target routing, queue ordering, and callback selection behavior.
- `Focused Agent Guidance`: Makes generated control surfaces proactively emit useful emoji-led prompt buttons, keeps Telegram action syntax under the bridge owner, and moves specialized delivery, configuration, diagnosis, layout, state, and capability guidance behind conditional references to reduce default context without dropping safety constraints.

## 0.41.1: Focused Operator Status Hotfix

- `Next Turn Feedback`: Replies one Pi-aligned fully bold abort notice to the aborted Telegram turn, falls back to the `/next` command for local work, preserves completed intermediate output, and suppresses pending aborted assistant text so one forced transition no longer produces a contradictory second reply.
- `Status Telemetry`: Keeps the Tokens row compact with input/output totals and moves cache read/write plus the latest cache-hit rate into a dedicated Cache row.
- `Reply Transcription`: Runs replied voice and other media through the inbound handler/provider pipeline and appends provenance-scoped outputs inside the reply context, including Guest Mode, instead of leaving quoted audio as an untranscribed attachment.
- `Information Hierarchy`: Brings access-denial and Threaded Mode chooser headings back under the common fully bold emoji-led sentence/colon contract.

## 0.41.0: Connected Companion Presence

- `Always-On Projection`: Treats authorized Telegram connection as the public-output boundary for local, autonomous, and unclassified Pi work, always delivering completed visible blocks in order instead of exposing an independent proactive-push opt-out.
- `Configuration`: Removes Proactive Push from Telegram Settings and the public config contract, atomically drops retired `assistant.proactivePush` values during normalization, and routes stale pre-upgrade callbacks back to the current Settings surface with an explanatory notice.
- `Work Presence`: Keeps native Telegram typing aligned with unsettled agent and compaction work, pauses it only while extension-owned local UI prompts await the operator, and resumes it after those prompts even when compaction begins after low-level `agent_end`.
- `Compaction Notices`: Preserves observed `Compaction started` and terminal notices across Pi 0.84.4's post-`agent_end` automatic-compaction order, flushing them after the final-answer delivery tail at `agent_settled`.
- `Generated Controls`: Requires semantic emoji-led human-readable labels and defaults non-spatial controls to full-width vertical cells, reserving nested horizontal rows for unmistakably compact peers while retaining reasoned no-marker and genuine spatial-grammar exceptions.
- `Thread Presence`: Aligns the Threaded Mode instance-connected notice with the common information hierarchy by bolding the complete emoji-led sentence while adding nested bold-italic emphasis to the instance name.
- `Status Parity`: Renames the ambiguous Usage row to Tokens and mirrors Pi's compact terminal telemetry in one line, including inline `R`/`W` cache tokens and `CH` for the latest request's cache-hit rate rather than a cumulative-session approximation.
- `Voice Setup`: Links maintained Groq Whisper, Mistral Voxtral, and keyless Edge TTS Skills from the voice guide, documenting their environment requirements and direct `telegram.json` command-template path without a companion extension or local speech model.

## 0.40.0: Pi 0.84.4 Lifecycle Alignment

- `Pi Compatibility`: Requires `@earendil-works/pi-coding-agent`, `pi-agent-core`, and `pi-ai` 0.84.4 or newer, aligning the bridge and its validation runtime with native compaction-failure, mid-run compaction, message-finalization, and UI-prompt lifecycle contracts.
- `Compaction Failure`: Handles `session_compact_failed` immediately by clearing compacting state, stopping observer-owned typing, releasing deferred queue work, abandoning stale activity, and reporting automatic failure or cancellation without duplicating manual `/compact` errors.
- `Compaction Chronology`: Distinguishes terminal assistant output awaiting Telegram delivery from mid-run tool continuation. Post-answer notices remain ordered after the final reply, while tool-result threshold compaction is reported in place before the next assistant response.
- `Local UI Waiting`: Pauses Telegram typing while Pi waits on extension-owned local select, confirm, input, editor, or custom prompts and emits coalesced `ui-prompt-start` / `ui-prompt-end` Activity boundaries before resuming active-turn typing.
- `Inbound Context`: Raises successful inbound handler and built-in text attachment output from 12,000 to 24,000 characters while retaining the 1 MB built-in file admission ceiling and explicit truncation evidence.

## 0.39.5: Auto-Compaction Notice Chronology Hotfix

- `Turn Chronology`: Defers observed automatic-compaction notices while a Telegram turn is still active, preserving the same causal order shown by the terminal: final answer, compaction started, then compaction completed. Abandoned compactions and session shutdown discard deferred notices instead of leaking them into a later turn.

## 0.39.4: Headless Status Bar Hotfix

- `Headless Hosts`: Skips status-bar rendering when a print, RPC, ACP, or other non-interactive host has not initialized its theme, preventing repeated extension errors during lifecycle status refreshes while preserving normal interactive status updates and error propagation.

## 0.39.3: Windows IPC And Outbound Voice Hotfix

- `Windows IPC Replacement`: Replaces an older same-process Named Pipe server before a new session generation listens on the stable endpoint, preventing `EADDRINUSE` during reload while keeping a late stop from invalidating its successor.
- `Windows IPC Fencing`: Applies the ownership commit fence before publishing a Named Pipe, so a stale generation that loses authority cannot expose an endpoint or block its replacement.
- `Windows Voice Commands`: Executes trusted `.cmd` and `.bat` outbound-handler wrappers through escaped `%ComSpec%` adaptation while preserving direct shell-free execution for native executables, bounded process controls, npm command-shim argument isolation, and paths containing spaces.
- `Windows Template Paths`: Preserves backslashes in quoted and unquoted Windows executable and artifact paths without breaking intentional escaped whitespace or quotes, allowing configured TTS handlers to produce and upload OGG/Opus voice replies through direct and follower transport.

## 0.39.2: Deleted Thread Receipt Hotfix

- `Deleted Thread Receipt`: Terminally settles the currently executing durable update when Telegram returns exact HTTP 400 stale/deleted-thread evidence for its `{chatId, threadId}`, including leader-first shared-store invalidation followed by follower settlement. Transient, ambiguous, unrelated, and stale-looking HTTP 5xx failures retain indefinite retry authority; persisted follower records remain restart hints rather than speculative live registrations.

## 0.39.1: Compaction Failure Formatting Hotfix

- `Compaction Failure Formatting`: Preserves the HTML parse mode when a confirmed `/compact` callback reports asynchronous failure, preventing bold standalone failure headings from appearing as literal `<b>…</b>` markup in Telegram.

## 0.39.0: Session-Owned Queue Lifecycle

- `Queue Counters`: Excludes Skip-marked prompts immediately from the shared executable queue count used by the Pi status bar and Telegram main menu while preserving physical queue position, deferred drop semantics, and reversible Keep behavior.
- `Skip Settlement`: Preserves durable receipts while a skipped prompt waits, then settles them atomically when that prompt reaches dispatch before dropping it without inference; settlement failure retains the head instead of creating replay ambiguity.
- `Session-Owned Queue`: Graceful shutdown discards all remaining queue receipts before clearing memory, while startup atomically discards receipts whose former process is proven dead instead of replaying them; replacement and unrelated sessions therefore start without inherited work.
- `Consistent Information Headings`: Standardizes standalone progress, success, empty, busy, unavailable, cancellation, and failure notices as fully bold emoji-led headings, while callback alerts retain equivalent plain text and automatic compaction waits for the preceding final answer before announcing its start.
- `Queue Menu`: Keeps skipped prompts visible in place with their physical ordinal struck through in list and detail views, so deferred removal is legible without renumbering or moving later work.
- `Agent Context`: Routes connected and Telegram-turn guidance across `telegram-bridge`, `generated-control-surface`, and `generative-apps` by activation role, asks the agent to load only missing Skill instructions, and removes Telegram tool context while transport is unavailable.
- `Bot API Reference`: Updates the vendored Telegram Bot API reference and lookup Skill through Bot API 10.3 while retaining the 10.0–10.3 freshness history and validated symbol, anchor, and line indexes.

## 0.38.0: Coherent Voice Reply Policy

- `Voice Reply Policy`: Renames the default user-facing `hidden` mode to `manual` while retaining `hidden` as a read-only configuration and callback compatibility alias. `manual`, `mirror`, and `always` remain the complete policy set: explicit `telegram_voice`, modality mirroring, or automatic voice replacement.
- `Voice Provider Contract`: Removes the redundant `voice.sendTranscript` configuration, `getTelegramVoiceSendTranscript()` public helper, provider-returned `transcriptText`, and voice-caption path. Synthesis providers now return only an OGG/Opus path or `undefined`; text-plus-voice remains an explicit agent composition rather than a parallel automatic policy.

## 0.37.2: Follower Recovery Delivery Hotfix

- `Follower Recovery Delivery`: Holds follower Bot API calls behind a bounded registration wait when heartbeat recovery temporarily clears local authority, then sends once with the restored exact generation. Calls still fail closed if registration is not restored, and acknowledgement ambiguity remains non-retryable.

## 0.37.1: Settings Manager Compatibility Hotfix

- `Menu Compatibility`: Keeps `/start`, model, and queue menu rendering compatible with Pi settings-manager implementations that do not expose `reload()`. Hosts with reload retain explicit refresh behavior; other hosts use the freshly constructed settings snapshot instead of failing with `settingsManager.reload is not a function`.

## 0.37.0: Journal-Owned Telegram Admission

- `Configuration-Only State`: Moves the per-profile polling cursor out of `telegram.json` into atomic durable journal revisions, including cursor-only initial sync, compaction, reconstruction, and recovery. A journal-first one-shot cutover removes legacy config state idempotently, exact bot/profile fences remain enforced, status reads journal authority, and unsafe downgrade now fails closed.

## 0.36.11: At-Most-Once Prompt Dispatch Hotfix

- `At-Most-Once Prompt Dispatch`: Commits each exact durable Telegram receipt synchronously before Pi model admission and blocks dispatch when that commit fails, closing the session/process-replacement replay window that could deliver an already-processed old prompt again; the narrow commit-before-admission crash boundary now favors no duplicate over retry.

## 0.36.10: Transport-Fenced Typing Hotfix

- `Typing Authority Fence`: Starts and continues Telegram typing activity only while the Pi instance has direct ownership or a live follower registration, stopping quietly when authority disappears so classic takeover cannot re-arm a stale loop or flood diagnostics with expected follower-registration errors.

## 0.36.9: Telegram Status And Generated Controls Hotfix

- `Classic Takeover Status`: Keeps a classic-mode client visibly `disconnected` after another Pi instance takes Telegram ownership, preventing stale transport-side activity errors from overriding the authoritative connection state.
- `Generated Button Surfaces`: Makes vertical full-width controls the phone-readable default, earns multi-column rows only for compact labels or emoji-only spatial controls, encourages concise semantic labels, and requires safe 2–6 button controls whenever a Telegram reply asks a bounded blocking confirmation or choice instead of leaving an avoidable prose-only feedback step.

## 0.36.8: Durable Journal Recovery

- `Durable Journal Recovery`: Restricts age cleanup to UUID-prefixed downloads, repairs missing or revisionless snapshots from validated segment evidence, and otherwise quarantines the snapshot plus segments before publishing a fresh journal, keeping `/telegram-connect` operational with informational recovery evidence instead of manual JSON repair.

## 0.36.7: Context-Aware Proactive Controls

- `Proactive Prompt Buttons`: Plans valid top-level `telegram_button` comments before local/autonomous assistant segments enter Rich or HTML proactive delivery, preserving the ordinary callback store and renderer path instead of silently hiding correct controls.
- `Connection-Aware Agent Context`: Successful setup/connect and disconnect commands queue a hidden connection-state note for delivery with the next agent turn without triggering one. Connected system guidance and Telegram Skills now distinguish transport capability from user intent, reserving proactive Telegram controls for Telegram-originated turns or explicit requests.

## 0.36.6: Orphan Journal Guard

- `Orphan Journal Guard`: Rejects a missing journal snapshot when immutable revision segments still exist, preventing later admission from replacing uncertain durable authority with a new revisionless snapshot while preserving snapshot-first compaction and fail-closed recovery.
- `Voice Configuration Guidance`: Guides agents from voice-configuration requests to provider-neutral `telegram.json` command templates, ordered STT fallbacks, OGG/Opus validation, and companion-provider alternatives while preserving `hidden` as the useful default for explicit `telegram_voice` delivery.

## 0.36.5: Separated Tool Errors

- `Separated Tool Errors`: Prefixes Telegram attachment and direct-message Tool failures with one normalized leading newline so Pi renders error evidence on a visually separated line beneath the Tool name without changing the underlying diagnostic text.

## 0.36.4: Async Host Settings Compatibility

- `Async Host Settings`: Normalizes synchronous or asynchronous settings construction plus legacy enabled-model methods or generic `get` / `set` services at the Pi adapter boundary before model-menu reads and scoped-model persistence, improving compatible-host interoperability without changing native Pi behavior or weakening required `agent_settled` semantics.

## 0.36.3: Ordered Prompt Compatibility

- `Prompt Compatibility`: Preserves plain and ordered-block system prompts across Pi-compatible runtimes; Telegram guidance remains a distinct block when the host supplies blocks, while unavailable transport strips only Telegram tool metadata without collapsing unrelated prompt context.

## 0.36.2: Provider-Compatible Controls

- `Provider-Compatible Bind Schema`: Exposes `telegram_bind` through one top-level JSON object schema while retaining runtime enforcement of mutually exclusive install and invocation forms, avoiding providers that reject top-level union schemas before any tool call can run.
- `Reaction Shortcut Naming`: Removes obsolete reaction-action labels from setup guidance now that queue reaction semantics use their current naming.
- `Compact Thinking Picker`: Keeps `off` on a distinct full-width row and groups the six ordered reasoning intensities into two three-button rows, reducing menu height without changing thinking-level values or callbacks.

## 0.36.1: Adaptive Control Surfaces

- `Adaptive Button Literal`: Replaces binary JSON-or-CML parsing with one strict-JSON-first matrix grammar over a shared button AST. Named JSON objects and positional CML cells may coexist in one matrix or row, commas are optional only between completed elements, every compression step preserves semantics, and malformed comments reject atomically without registering partial callbacks.
- `Trusted Release Publication`: Makes tag releases depend on reusable full validation, exact tag/package/lock/changelog identity, npm Trusted Publisher provenance, idempotent existing-version checks, public package and tarball verification, and one workflow-owned GitHub Release path without npm tokens.
- `Consistent Access Denial`: Centralizes unauthorized copy so Guest Mode and private messages render `🚫 Access denied.` with equivalent explicit bold emphasis through HTML-capable surfaces, while callback popups use the same emoji and plain copy without pretending to support rich text.
- `Destructive Skip State`: Changes the active queue Skip selector from yellow to red and records the indicator in the UI registry, making deferred prompt removal visually distinct from Priority, Scoped, and other elevated but non-destructive states.
- `Worker Cancellation Fence`: Makes Generative App workers acknowledge child-process abort handling before parent termination, with a bounded forced fallback for synchronously blocked methods, preventing Linux CI load from orphaning a cancelled process long enough to commit its delayed side effect.
- `Capability App Routing`: Telegram interaction now prefers an already-advertised capability-owned Generative App for repeated controls before synthesizing one-shot prompt buttons, while the bridge remains generic and neither discovers capability-specific apps nor owns their state or identities.
- `Hybrid Surface Routing`: Generated Control Surface and Generative Apps now cross-route over one logical button matrix and shared JSON/CML runtime notation: ephemeral agent composition stays separate from reusable scripts, while one app view may combine deterministic bound methods with ordinary model-mediated prompts and no third button Skill is introduced.

## 0.36.0: Generative Apps

- `Generative App Kernel`: Adds `telegram_bind` for canonical `.mjs` install/replace/invoke with mandatory `init`, strict JSON, bounded output/processes, transactional snapshots, repaired partial-tail recovery, non-symlink root/app/module/source containment, and worker-isolated terminable methods. Lifecycle cancellation stops child processes and fences state commit; failed staging or `init` preserves the installed app.
- `Inference Bypass`: Parses complete `app::method` and strict-JSON argument prompts after one-shot `tgbtn` resolution, invokes the installed app before Pi queue admission, plans returned Markdown/buttons through the current outbound surface, preserves native callbacks and ordinary prompts, marks successful controls, and fails malformed or unsuccessful bound actions without model fallback.
- `Transition Fencing`: Serializes transitions with stable locks outside replaceable app directories, reclaims dead owners, reconciles current state from the last complete snapshot, and carries immutable installation generation plus revision on buttons. Replacement, stale callbacks, and lifecycle loss fail before method effects, state commit, or Telegram delivery.
- `Compact Queue Controls`: Adds strict CML selected styles with atomic validation. Queue detail replaces Delete with independent Priority/Normal and Keep/Skip. Lane transitions append at the destination FIFO tail; Keep/Skip preserves position. Positive and negative reaction categories may coexist; Skip stays reversible, shows only its emoji, and wins at dispatch by dropping the marked head without inference and continuing.
- `Generated Music Player`: Validates a capability-owned Generative App over the public Actor control surface while `pi-telegram` ships only the generic runtime. Live `ffplay` checks confirmed no-model-turn navigation, pause/play, seek, absolute volume, status, and stop with exact terminal Controls and no pending backlog. The app reports Actor availability and uses symmetric seven-button progress and volume scales.
- `Dual Action Views`: Keeps fresh-message delivery as the simple default so prior interfaces and selected buttons remain visible, while `viewMode: "edit"` opts a method into replacing its callback message and keyboard. An explicit edit failure records diagnostics and sends one fresh view; automatic refresh remains a separate lifecycle slice.
- `Direct Initial View`: During an active Telegram turn, `telegram_bind` plans and delivers successful output to the exact target, marks it displayed so the model does not repeat it, and supports `display: false`. Outside turns it returns exact output; delivery failure preserves the app result. Tool success, direct-display, and error text use one leading line break, and failed old-message restyling cannot turn a completed action into failure.
- `Generative Apps Skill`: Adds an operating Skill for compiling repeated interaction into reusable standalone apps or bounded adapters with generated JSON button views. One surface may mix deterministic bound methods with ordinary model prompts; the Skill covers authorship, review, install/replace/invoke, stale actions, and validation while Generated Control Surface retains ephemeral model-mediated interfaces.

## 0.35.2: Independent Surface Dimensions

- `Horizontal Boundary`: Establishes eight controls as the Generated Control Surface phone-width UX maximum regardless of the parser's uncapped row grammar; nine or more controls must regroup, and six-to-eight remains limited to minimal position-bearing labels.
- `Vertical Continuity`: Treats height independently from width so true spatial surfaces may preserve substantially more rows—including an `8×16` field—when coordinates and topology matter, while non-spatial button walls still yield to semantic grouping, progressive disclosure, or pagination.

## 0.35.1: Semantic Ragged Control Layouts

- `Row Composition`: Teaches Generated Control Surface to model Telegram controls as an ordered ragged sequence of independently sized semantic rows rather than filling a rectangular matrix: compact rows hold genuine peers, singleton rows isolate independent actions, and symmetry is admitted only when equal relationships or real spatial topology provide evidence for it.
- `Layout Catalog`: Adds an adaptable shape vocabulary for singleton, binary peer, asymmetric staged, navigation-plus-collection, repeated text-pair, and true rectangular surfaces; agents infer task relationships first and must not force work into a preset shape.
- `Layout Hierarchy`: Limits word-, phrase-, and icon-plus-text controls to two columns and moves additional choices into more semantic rows; denser rows remain reserved for short position-bearing glyphs or codes. Row widths vary intentionally, preserve structural reading order, forbid uniformity padding, and use rectangular grids only when spatial topology carries real meaning.

## 0.35.0: Compact Matrix Literal

- `Compact Wire Format`: Adds portable Compact Matrix Literal alongside JSON and attributes: `{value}` copies label to prompt, `{label|prompt}` separates them, top-level cells remain full-width, nested rows preserve horizontal grouping, and atom boundaries trim automatically.
- `Literal Fidelity`: Preserves non-structural printable Unicode—including brackets, quotes, commas, colons, paths, and spaces—while decoding only `\|`, `\}`, and `\\`; unknown/trailing escapes, empty values, repeated separators, controls, malformed delimiters, empty rows, and deeper nesting fail closed before callback registration.
- `Renderer-Owned Width`: Removes the artificial parser-level row-width cap because Telegram documents none, while bundled Skills keep five columns as the proven default, admit six through eight only for very short position-bearing labels, and direct wider surfaces toward regrouping. A dedicated portable standard owns grammar, JSON-first routing, conformance, and versioning.

## 0.34.1: Compact Stateful Control Surfaces

- `Prompt Compression`: Teaches Generated Control Surface to encode the smallest sufficient action delta—such as a coordinate, symbol, identifier, or short verb—when visible conversation establishes unambiguous state, while retaining stable identity when delivery or routing could separate action from context.
- `Interaction State`: Keeps trivial state conversational, moves large or error-prone state to deterministic task-owned Markdown artifacts, delegates correctness-sensitive rules to small domain-owned transition implementations, and handles repeated clicks as current-state no-ops or selections without assuming transport-level disabled buttons.
- `Five-Wide UX`: Treats five-column matrices as useful for position-bearing interaction only with short distinct labels, falls back to fewer columns when readability degrades, and proactively offers interactive surfaces when they materially reduce user effort rather than merely decorating a reply.

## 0.34.0: Five-Wide Matrix Controls

- `Button Matrix`: Expands compact nested JSON rows from one-to-three to one-to-five buttons for grids, keypads, palettes, games, and other position-bearing controls while preserving full-width top-level rows and existing object, attribute, flat-array, and plural-alias compatibility.
- `Matrix Boundaries`: Keeps empty rows, rows of six or more buttons, malformed payloads, and deeper nesting fail closed before callback registration; published docs and bundled Skills now expose the five-button boundary.
- `Interactive Surfaces`: Teaches Generated Control Surface to use five-wide position-bearing matrices for keypads, palettes, calendars, seat maps, directional controls, small games, and runnable demonstrations while keeping each continuation self-contained instead of inventing hidden application state.

## 0.33.2: Structured Filesystem Surfaces

- `Filesystem Ordering`: Sorts generated directory surfaces by visible directories, hidden directories, visible files, then hidden files, with alphabetical ordering inside each category before fixed ten-entry pagination.
- `Surface Metadata`: Reuses compact status-style key-value rows for filesystem path and range metadata, with bold labels and inline-code values instead of middle-dot section separators or duplicated entry listings.

## 0.33.1: Rendered Command Replies And Visible Compaction

- `Command Rendering`: Restored the `/next` empty-queue emphasis by preserving its HTML source and forwarding `parseMode: "HTML"` through the command reply adapter, so command helpers select the renderer explicitly instead of leaking HTML or Markdown syntax as plain text.
- `Compaction Visibility`: Reports `compacting` ahead of generic active or pending status and sends the same start/completion notices for observed automatic compaction as for manually requested compaction, while retaining queue blocking and deferred dispatch.

## 0.33.0: Matrix Controls And Pinned Filesystem Navigation

- `Button Matrix`: Extended `telegram_button` and its plural alias from flat arrays to JSON matrices: top-level objects remain full-width rows, while nested arrays intentionally group one to three peer controls horizontally; empty, oversized, or deeper rows fail closed without changing existing object, attribute, or flat-array behavior.
- `Filesystem Navigation`: Stabilized Generated Control Surface directory layout: parent traversal is pinned as the first full-width row outside root, available Previous/Next controls share the next compact row, ten-entry pages follow as full-width rows, one JSON-matrix action carries the surface, visible text avoids duplicate plain or monospaced inventories unless user preference overrides it, Refresh is omitted by default, and numbered fallback preserves navigation when buttons are unavailable.
- `Command Rendering`: Replaced the `/next` empty-queue response's leaked HTML tag with native Rich Markdown so Telegram renders emphasis instead of displaying `<b>` literally.

## 0.32.0: Compact Button Arrays And Filesystem Surfaces

- `Button Arrays`: Added JSON-array payloads to the canonical colon-free `telegram_button` action so one hidden comment can declare many ordered button rows; `telegram_buttons` is an exact plural alias, while existing single-object and double-quoted attribute forms remain valid.
- `Filesystem Surface`: Made bare filesystem paths—including `/`—legitimate Generated Control Surface intents. Directory surfaces resolve fresh metadata, paginate large listings, preserve secret boundaries, and may use exact path-only button prompts with compact semantic file/folder labels.

## 0.31.0: State-Derived Generated Control Surfaces

- `Generated Control Surface`: Renamed the optional `control-surface` Skill to `generated-control-surface`, aligned its identity with the architectural primitive, and made Telegram routing evaluate it proactively when controls can materially shorten likely feedback without waiting for an explicit button request; decorative UI still resolves to zero controls.
- `Late-Bound Interface`: Defined generated surfaces as `interface = f(state, capabilities, intent)`: ephemeral renderer projections that expose domain-owned state and agency under constitutional constraints without absorbing parallel state. Telegram remains the first renderer rather than the capability boundary.

## 0.30.1: Priority Button Queue Hotfix

- `Priority Queue`: Assistant-authored button callbacks now enter the sorted priority lane ahead of already queued default prompts, aligning the visible lightning marker with actual dispatch order while preserving callback deduplication and FIFO ordering within each lane.

## 0.30.0: Generated Control Surfaces

- `Generated Control Surface`: Replaced the CLI-bound Button Console with a transport-aware Control Surface Skill that proactively generates truthful contextual controls when they shorten feedback for workflows, stateful systems, navigation, Actor supervision, and decisions while preserving domain ownership, ordinary prompt authority, confirmation boundaries, and stateless regeneration.
- `Action Markup`: Standardized `telegram_button` and `telegram_voice` on one colon-free action marker for both JSON and attribute payloads. Colon-prefixed forms are rejected instead of remaining a redundant compatibility syntax.

## 0.29.0: Skill-First Agent Operation

- `Bundled Skills`: Added discoverable `telegram-bridge` and `button-console` Skills through package metadata and source-checkout resource discovery. Stable turn, delivery, action, Threaded Mode, formatting, handler, and diagnosis guidance now lives in the bridge Skill, while Button Console provides optional evidence-backed CLI navigation.
- `Model Context Contraction`: Removed the redundant `telegram_help` model tool and its repeated guidance implementation. Compact authority-aware prompts route agents to the bundled Skill, while disconnect/recovery now suppresses and restores only the two delivery tools without affecting foreign tools.

## 0.28.0: Durable Inbound And Protocol Reconstruction

- `Owned Polling Request`: Only `getUpdates` gets an automatic budget: Telegram long-poll timeout plus 10 seconds. Poller abort settles requests and API retry waits; broad ordinary, media, and follower budgets were removed.
- `Polling Diagnostics`: Polling now reports exact phases, timestamps, current update, last response, and stop reason. `pollingActive` remains lifecycle evidence rather than a health heuristic.
- `Inbound Command Admission`: Menu commands finish required local mutation before fenced best-effort rendering and command sync. Unsettled `/start` effects and unauthorized capability probes no longer retain polling.
- `Durable Inbound Admission`: Polling journals before offset commit and drains independently. Queue ownership, handoff, single-flight, and fences prevent loss or stale effects. Failures retry forever with a 60-second cap; tri-state proof recovers only proven-dead owners. Revision snapshots survive crashes and downgrade preflight fails closed. Duplicate transitions skip serialization/projection; grouped receipt matching and bounded worker eligibility/retry/failure/diagnostics use indexed or single-pass scans.
- `Local Protocol Identity`: Registration exchanges protocol v1, build, and capabilities; compatible builds may skew. A non-owner refreshes owner mode before connect: enabled registers without takeover, disabled uses classic confirmation. Durable forwarding uses stable binding/source IDs and explicit settlement; only an authenticated exact receipt completes leader authority. Missing, negative, stale, or mismatched ACKs stay durable and replay idempotently across registration replacement.
- `Queue Scheduling`: One disposition mutation serves reactions and queue-menu priority while publishing sorted state once. Removal and dispatch partition in one pass; admission dedupe indexes receipt identity once. Exact receipt replays and repeated no-op reaction snapshots no longer clone or republish unchanged queue state. Removal suppresses, priority promotes, neither restores default, and removal wins when both exist. Suppressed turns retain authority and survive handoff.
- `Async Ownership And Composition`: Long-lived owners serialize in-flight acts and retained reruns. Journal/admission/polling, queue dispatch/handoff, activity, thread/status/cleanup, and agent-message assembly moved from `index.ts` into owning domains. The entrypoint retains visible construction, cross-domain port wiring, and registration without local mutable adapters.
- `Restart-Preserving Quit`: Graceful quit separates durable restart ownership from Telegram tab cleanup: the owner slot remains reclaimable by a reopened same-directory session even when automatic cleanup deletes the tab. Confirmed `/telegram-disconnect` still clears both. Full-suite concurrency is capped at four so process/timer integration evidence is not starved by unrelated test files.

## 0.27.12: Windows Log Serialization Hotfix

- `Windows Log Serialization`: Retried transient guard-publication errors even when a competing path vanished, preserving exactly-once transaction execution and complete concurrent JSONL batches.

## 0.27.11: Follower Connection Notice Hotfix

- `Follower Handoff`: Immediate session handoff verifies the carried target with a chat action instead of repeating the connection notice, while stale-target recovery remains covered.

## 0.27.10: Leader Thread Rebind Hotfix

- `Leader Rebind`: Reclaiming or replacing the leader thread updates live identity after durable commit, keeping agent routing aligned before old-thread cleanup.

## 0.27.9: Symmetric Agent-Turn Metadata Hotfix

- `Agent-Turn Metadata`: Cross-instance prompts use one trusted Telegram prefix with source-thread attribution, preserved through serialized bus forwarding without enabling user impersonation.

## 0.27.8: Bidirectional Thread Routing Hotfix

- `Directional Ownership`: Agent turns bypass ownership only for the already-sent source message while retaining destination-thread routing and exact follower generation checks.

## 0.27.7: Bidirectional Thread Messaging Hotfix

- `Follower-to-Leader Turns`: Follower-originated agent turns retain reply context but bypass source-message ownership, reaching the leader instead of bouncing back to the sender.

## 0.27.6: Autonomous Follow-Up Delivery Hotfix

- `Follow-Up Finals`: Unclassified completed assistant blocks now use Proactive Push with fresh authority, while Telegram-originated finals remain exclusively owned by active-turn settlement.

## 0.27.5: Cross-Instance Agent Turns

- `Live Thread Addressing`: `telegram_message` accepts a live thread name or id and rejects unknown, ambiguous, same, offline, or cross-chat targets before visible mutation.
- `Agent Turn Routing`: Targeted sends route one attributed turn through authenticated generation-fenced IPC while preserving the existing visible message and default `chat_id` behavior.

## 0.27.4: Disconnect Leadership Release Hotfix

- `Leadership Release`: Disconnect persists cleanup intent, attempts fenced thread cleanup, then releases polling and ownership even when Telegram cleanup fails or the epoch changes.
- `Successor Recovery`: Incomplete cleanup remains exact-generation recovery work for the next leader; manual followers still require authenticated live-leader teardown.

## 0.27.3: Follower Cross-Thread Delivery Hotfix

- `Follower Cross-Thread Delivery`: A scoped internal marker permits follower sends only to a different thread in the paired chat, then is stripped before Bot API transport; arbitrary cross-chat access remains denied.

## 0.27.2: Target-Aware Direct Message Guard

- `Direct Message Guard`: `telegram_message` rejects implicit or active-turn targets to prevent duplicate replies, while explicit different targets, local sends, and Proactive Push remain available.

## 0.27.1: Humanized Tool Labels Hotfix

- `Tool Labels`: Tool roots replace underscores with spaces and capitalize words while preserving recognizable uppercase prefixes such as `FF`.

## 0.27.0: Telegram Commentary Delivery

- `Telegram Commentary`: Completed intermediate assistant segments arrive once on the immutable originating target before the final, with ordering, rendering, authority, and no-replay guarantees.
- `Delivery Ordering`: Final delivery waits for admitted activity and commentary inside background delivery without blocking Pi lifecycle completion.

## 0.26.16: Follower Edit Normalization Hotfix

- `Follower Edits`: Bus-routed `editMessageText` treats “message is not modified” as unchanged, matching direct transport and preventing false activity failure.

## 0.26.15: Follower Bus Timeout Hotfix

- `Follower Bus Timeout`: Restored the shared 30-second follower-client default after a one-second fallback caused forwarded updates to time out and replay under load.

## 0.26.14: Reasoning Activity Throttle

- `Reasoning Throttle`: Reasoning edits now wait at least 1.2 seconds and 160 characters after the first frame; terminal flushes and the 24-frame cap remain unchanged.

## 0.26.13: Entrypoint Compression And BotFather Prerequisites

- `Entrypoint Compression`: Moved constants, generation policy, capability answers, and follower/lifecycle assembly into owning domains, leaving `index.ts` as named port wiring.
- `Setup Documentation`: Documented BotFather prerequisites for Guest Mode, private-chat Threaded Mode, and queue-reaction administration.

## 0.26.12: Monospaced Tool Evidence Keys

- `Tool Evidence Typography`: Nested `arguments`, `update`, `result`, and `error` summaries render as lowercase inline code without changing disclosure or delivery behavior.

## 0.26.11: Compact Tool Hierarchy And Ordered Settings Copy

- `Tool Hierarchy`: Evidence children use plain lowercase labels; roots preserve recognizable uppercase prefixes while retaining sentence casing elsewhere.
- `Settings Copy`: Detail descriptions now follow visible control order, including Draft previews `on` before `off (default)`.
- `Windows Gates`: Narrow test budgets cover queued model-menu completion and graceful child shutdown while retaining bounded failure detection.

## 0.26.10: Windows Graceful Disconnect Test Budget

- `Windows CI`: Raised only graceful follower-disconnect test response time from 500 ms to 5 s; production transport and cleanup semantics are unchanged.

## 0.26.9: Windows Filesystem And Timer Resilience

- `Config Persistence`: Atomic config replacement retries bounded transient Windows sharing errors and removes failed temporary files without non-atomic fallback.
- `Ownership Regression`: Test scheduling headroom changed without altering one-second ownership checks or heartbeat behavior.

## 0.26.8: Windows Process-Startup Timing

- `Windows CI`: Raised full-Pi child readiness to 10 seconds and its watchdog to 15 seconds while still rejecting leaked polling and genuine hangs.

## 0.26.7: macOS Follower Reload Identity

- `macOS Identity`: Darwin follower identity derives from parent process start time, preserving a stable durable profile across extension reloads.
- `Follower Handoff`: Registration carries prior runtime and target until acknowledged, preventing refresh races from provisioning duplicate threads.

## 0.26.6: Windows Poll-Wait Boundary Fix

- `Windows CI`: Rechecks the final marker at the polling deadline so boundary-time success passes while genuinely missing evidence still fails.

## 0.26.5: Quieter Scoped Model Labels

- `Model Microcopy`: Scoped model buttons show optional thinking metadata as `provider/model (level)` instead of a middle-dot segment.

## 0.26.4: Quieter Update Omission Labels

- `Tool Microcopy`: Retained tool updates now show omission evidence as `Update N (K earlier omitted)`.

## 0.26.3: One-Tap Tool Arguments

- `Tool Inspection`: Opening a tool root now reveals Arguments immediately; secondary updates and results remain collapsed.

## 0.26.2: Iconless Tool Roots

- `Tool Density`: Removed redundant tool-root emoji while preserving native chevrons, labels, evidence nesting, bounds, redaction, fencing, fallback, and no-replay behavior.

## 0.26.1: Compact Activity Trees

- `Thinking Density`: Removed the standalone thinking header so persistent reasoning uses only its bounded expandable quote.
- `Tool Density`: Each tool is one closed Rich root with nested arguments, retained updates, and result or error evidence.
- `Safety`: Coalescing, bounds, redaction, ordering, fencing, fallback, and ambiguous-send no-replay guarantees remain unchanged.

## 0.26.0: Rich Tool Activity

- `Tool Presentation`: Completed tool batches use native Rich details with separate Arguments, Update, and Result/Error JSON nodes; thinking remains an HTML expandable quote.
- `Activity Safety`: Preserved ordering, coalescing, redaction, bounds, fencing, final ordering, and one safe fallback from Rich rejection to HTML.
- `Defaults`: Fresh installs default Activity to `verbose` and time injection to `interval`; explicit stored settings are unchanged.

## 0.25.7: Multi-Instance Activity Isolation Hotfix

- `Activity Config`: Every process reloads file-backed Activity at agent start and fails closed for that run on refresh failure, preventing stale mode leakage across instances.
- `Activity Labels`: Thinking and tool headers use sentence-case operator labels.

## 0.25.6: Same-Profile Thread Reuse Hotfix

- `Leader Restart`: A replacement with the same stable profile restores the reusable leader binding before cancelling superseded cleanup, avoiding needless thread recreation.

## 0.25.5: Thinking HTML Rendering Hotfix

- `Thinking Presentation`: Provider reasoning renders Markdown emphasis and code as safe Telegram HTML while links remain inert and URL previews stay suppressed.

## 0.25.4: Technical Link Preview Hotfix

- `Activity Evidence`: Thinking and tool sends disable previews and neutralize HTTP(S) auto-linking, preventing technical URLs from creating cards.

## 0.25.3: Thinking Density Header Hotfix

- `Thinking Activity`: Thinking headers show the active Pi thinking level instead of `running` or `done`, and current disclosures skip no-op completion edits.

## 0.25.2: Persistent Thinking Activity Hotfix

- `Activity Modes`: Added `quiet`, `thinking`, `tools`, and `verbose`; thinking became persistent bounded HTML evidence while tools retained their disclosures and previews stayed disabled.

## 0.25.1: Config And Activity Presentation

- `Time Injection Config`: Moved the mode to `assistant.timeInjection`; `time.interval` remains independent and legacy `time.injectionMode` is ignored without migration.
- `Tool Evidence`: Compacted multi-entry JSON evidence while preserving fields, ordering, redaction, truncation, and delivery bounds.

## 0.25.0: Configurable Activity

- `Activity`: Added persisted Activity controls for fenced reasoning drafts and bounded executed-tool evidence, with ordered coalescing and final delivery behind admitted activity. Legacy verbosity is read only when canonical config is absent.
- `Settings Ordering`: Built-in Settings are grouped by operator meaning; extension settings retain explicit order and stable id tie-breaks.

## 0.24.11: Assistant Action Markup Hotfix

- `Action Markup`: Standardized button and voice actions on JSON or double-quoted attributes with optional colons. Removed shorthand, body, paired-comment, unquoted, and single-quoted variants.
- `Composition Root`: Moved bus identity defaults and generated-button edits into owning domains and removed a dormant bus callback.

## 0.24.10: Compact Thread Role Hotfix

- `Status`: Threaded Mode status again appends only `@leader` or `@follower`, avoiding a duplicate visible thread-name row.
- `Validation`: Graceful cleanup accepts committed removal or the safe fenced state retaining exact target plus cleanup intent.

## 0.24.9: Button-Only Heading Hotfix

- `Prompt Buttons`: Automatic button-only parent text now follows dialog grammar as `☑️ **Choose an option:**`.

## 0.24.8: Prompt Button Reliability Hotfix

- `Prompt Buttons`: Button-only replies gain visible fallback text; accepted choices support `primary`, `success`, or `danger` styles while preserving labels and prompt admission.
- `Status`: Threaded identity moved to a dedicated thread-and-role row, keeping execution status unambiguous.

## 0.24.7: Thread Cleanup Hotfix

- `Thread Cleanup`: Graceful teardown persists exact cleanup intent before deletion; successors retry only with stale, dead-process, generation, endpoint, and replacement checks. The setting remains `threads.automaticCleanup`.
- `Button Feedback`: Only the selected prompt button turns green after admission; follower ownership permits the non-fatal markup update.
- `Audit Boundary`: Release audit covers shipped dependencies; host-selected Pi peers remain visible through a separate full-host audit.

## 0.24.6: README Positioning Hotfix

- `README`: Removed duplicate thread-cleanup prose while retaining the canonical lifecycle and configuration explanation.

## 0.24.5: Unclean-Shutdown Recovery Hotfix

- `Shutdown Recovery`: Connect can quarantine only unverifiable disposable ownership artifacts, retry once, and preserve config and diagnostics; blocked recovery gives one restart instruction.
- `Composition Root`: Follower auth and election state moved into one testable follower-control runtime.

## 0.24.4: Context And Thread Lifecycle Hotfix

- `Capability Context`: Telegram tools and prompt metadata now follow effective owner or registered-follower authority and restore the operator’s prior tool subset after reconnect.
- `Graceful Teardown`: Normal Pi quit performs fenced cleanup when enabled; manual disconnect still confirms, session replacement preserves bindings, and hard kills remain recoverable.
- `Temporary Routing`: Unbound temporary threads support forward, replace, restore, and cleanup-only retry without redispatching already delivered work.

## 0.24.3: Queue And Typing Reliability Hotfix

- `Typing Backpressure`: Serialized chat actions and shared 429 suppression prevent direct/follower activity from amplifying Telegram throttling.
- `Queue Lifecycle`: Stale status cleanup is isolated and control settlement is fenced to its originating dispatch generation.
- `Dependency Audit`: Added a fail-closed, expiring exception for two exact upstream shrinkwrap advisories; unknown or drifting findings still fail.

## 0.24.2: Context Compression Hotfix

- `Project Context`: Consolidated release context, reduced open work, and made minimum-Node Ubuntu, macOS, and Windows CI a durable contract.

## 0.24.1: Persistence I/O And Cross-Platform Validation Hotfix

- `Cross-Platform Validation`: Added minimum-Node Ubuntu, macOS, and Windows CI for typecheck, tests, package shape, and one Ubuntu audit.
- `Test Cooling`: Shared bounded process fixtures and timing controls reduced lock-suite cost; 19 unreachable exports were removed after reachability proof.
- `Config Concurrency`: Transactional recursive deltas preserve unrelated writes and monotonic offsets; same-leaf conflicts follow serialized commit order.
- `Diagnostics I/O`: Same-turn JSONL batches preserve order and bounded rotation while isolating failures and respecting owner-only reset authority.
- `State I/O`: Snapshot writes coalesce for 100 ms and skip observationally equivalent replacements while retaining exact-owner fencing.
- `Ownership I/O`: One-second owner checks remain; durable heartbeat writes occur every two seconds with an eight-second stale boundary.
- `Release History`: Consolidated historical chronology while preserving versions, contracts, migrations, limitations, and material outcomes.

## 0.24.0: Canonical Profiles And Extension-Local Ownership

- `Canonical Profiles`: Bot/session identity moved under `profiles.default` and named siblings; unambiguous legacy root identity migrates atomically and conflicts fail closed.
- `Transport Ownership`: Ownership moved from shared `locks.json` to profile-scoped `tmp/telegram/owners.json`. Breaking: legacy ownership is not migrated, so upgrade may require reconnect.

## 0.23.3: Thread-Scoped Settings Hotfix

- `Settings Rehydration`: Expired or reloaded Settings state preserves `message_thread_id`, so callbacks reopen on the exact Threaded Mode target.

## 0.23.2: Voice Policy And Turn Delivery Hotfix

- `Settings Race`: Polling now persists only monotonic offset deltas into the live config snapshot, preventing stale polling state from erasing newer Settings writes.
- `Forward Pairing`: One adjacent owner annotation and forward coalesce in either order while preserving separate owner, source, caption, and media attribution.
- `Voice Policy`: Removed redundant `manual`; absent config is `hidden`, `mirror` follows voice input, and `always` covers every turn. Legacy `manual` resolves to `hidden`.
- `Provider Retry`: Active turns survive retryable low-level agent errors until successful result or settlement, delivering one final outcome to the original target.
- `Status`: TUI error projection is compact; full provider and transport details remain in diagnostics.

## 0.23.1: Context Budget And Runtime Simplification

- `Bus Simplification`: Removed dormant follower recovery helpers and duplicate prune callbacks while retaining accurate heartbeat diagnostics and durable bindings.
- `Reconciliation Safety`: Removed unreachable destructive cleanup paths; explicit deletion paths retain confirmation and epoch fencing.
- `Destination Resolution`: Unified proactive and activity targets on active turn, assigned thread, then paired chat.
- `Agent Context`: Added compact validation, bounded log inspection, search-first large-file rules, and stable-gate validation guidance.

## 0.23.0: Telegram Bot API 10.2 Rich Output And Proactive Projection

- `Follower Recovery`: Visibility probes, exact generations, serialized lifecycle, and bounded promotion preserve recognizable targets without routing to absent or replaced followers.
- `Inbound Attribution`: Adjacent owner comments, forwarded Rich media, attachments, replies, and transcription retain distinct ordered provenance.
- `Proactive Projection`: Default-enabled `assistant.proactivePush` sends deduplicated local/autonomous public blocks through fenced ordered delivery, excluding Telegram turns and technical deltas.
- `Rich Results`: Bot API 10.2 can combine final Markdown, reply/thread metadata, keyboard, and one supported photo, video, or audio artifact with safe fallback and no replay after ambiguity.
- `Rendering And Reference`: Rich normalization preserves structured Markdown; local Bot API 10.2 references and capability docs define the supported surface.
- `Architecture`: Config reads avoid transaction churn; concurrent writes remain guarded and projection, config, and sync adapters moved to owners.
- `Verification`: Deterministic and live multi-instance evidence covered restoration, promotion, attribution, proactive ordering, and composite results.

## 0.22.1: Termux-Compatible Filesystem Transactions

- `Filesystem Transactions`: Replaced hard-link guards with private staged directories and generation files published by atomic rename, preserving exactly-one ownership on Android/Termux.
- `Diagnostics`: JSONL persistence failures remain contained and do not poison later queued records.

## 0.22.0: Concurrency And Runtime Ownership Hardening

- `Architecture`: Moved runtime policy from `index.ts` into flat owners and added structural guards for cycles, entrypoint logic, Pi imports, and leaf drift.
- `Lock Fencing`: Cross-process transactions, collision-resistant epochs, and monotonic generations fence ownership, refresh, release, takeover, transport, and reload handoff.
- `Leader And Followers`: Immediate heartbeat, cleanup-on-start-failure, exact lease checks, atomic promotion, and re-registration prevent split-brain polling and stranded followers.
- `Reconciliation`: Epoch checks guard destructive calls and persistence; recoverable provisioning intents let successors adopt created targets without duplicate creation.
- `Shared State`: Transactional config, immutable profile stamps, revisioned snapshots, serialized logs, and process-birth identity prevent stale writers and PID reuse.
- `Session And Delivery`: Session, target, message, and transport generations fence callbacks, continuations, handles, edits, deletes, and final delivery.
- `Retry Safety`: Inbound admission stays idempotent through offset failure, while method-aware memoization prevents unsafe replay. Live reload and Guest smoke confirmed recovery, attribution, voice, and attachment delivery.

## 0.21.1: Runtime And Session Semantics Hotfix

- `Runtime Semantics`: Telegram targets follow running Pi instances and their active session; the bridge is not a remote terminal or permanent session-file binding.
- `Session Controls`: Telegram can compact but cannot create, resume, fork, browse, or switch sessions until Pi exposes safe public APIs.
- `Context Cost`: Telegram turns use the active session context and do not promise isolation or token cost proportional only to the new mobile message.
- `Prompt Guidance`: Current prompts use a small transient suffix plus on-demand help; older session history may still contain legacy large guidance.
- `Diagnostics Identity`: Pi session JSONL and shared Telegram diagnostics are distinct; connect never launches hidden Pi processes.

## 0.21.0: Activity And Delivery Extension Platform

- `Activity API`: Added ordered, failure-isolated public lifecycle/activity signals with evidence-based identities and fresh Delivery contexts, without exposing Pi contexts or raw provider messages.
- `Activity Lifecycle`: Session generations fence registrations and compaction; adjacent deltas may coalesce, but queue telemetry and broad drop policy are not promised.
- `Delivery API`: Added ownership-gated target delivery with per-target ordering, chunk handles, follower routing, generation invalidation, and partial-failure recovery.
- `Platform Boundary`: Sections own managed callbacks, Activity stays non-interactive, and raw updates remain the low-level escape hatch.
- `Compatibility`: Raised Pi/core/AI floor to `0.80.6`, consumed typed settlement, and added `max` thinking support.
- `Guest Identity`: Private Guest Mode prefers strong remote-peer evidence and keeps reply-source attribution separate.
- `Verification`: Public-boundary and full-runtime tests cover roles, targets, authorization, stale generations, ordering, recovery, cleanup, and non-blocking lifecycle hooks.

## 0.20.6: Guest Attribution And Voice Action Hotfix

- `Voice Syntax`: Added paired voice comments alongside inline forms while preserving visible prose; generated audio still uses the established delivery path.
- `Guest Attribution`: Private Guest Mode identifies the remote peer rather than the paired owner, with username, display-name, and numeric fallbacks.

## 0.20.5: Guest Media And Runtime Recovery Hotfix

- `Setup Persistence`: Validated bot identity enters live config before atomic persistence and rolls back on failure, preventing unsaved-success states.
- `Guest Media`: Guest answers support one bounded cached media result with caption, staging cleanup, and no replay after ambiguous one-shot delivery.
- `Guest Voice`: Explicit or policy-selected TTS uses the provider chain and returns one cached voice result with visible text as caption.
- `Leader Endpoint Recovery`: A live leader can recreate an externally unlinked Unix socket without changing epoch, polling, or bindings; forced takeover stays denied.
- `Profile Diagnostics`: Profile logs use unambiguous current and `_prev` paths; profile names are lowercase alphanumeric.
- `Compaction Presence`: Native typing represents compaction across assigned and aggregate targets; Pi remains the terminal status owner.

## 0.20.4: Thread State Ownership Hotfix

- `State Ownership`: Only the active transport owner writes profile-shared state; followers read until promotion and status writes refresh disk bindings first.
- `Follower Recovery`: Re-registration carries exact target, slot, and name so missing local state can recover the live thread without duplicate provisioning.
- `Thread Identity`: One target-aware resolver aligns prompt tags and terminal status, preferring live leader/follower metadata over stale snapshots.
- `Live Evidence`: Multi-process Linux and deterministic regressions confirmed unique slots, denied stale writers, promotion authority, and identity convergence.

## 0.20.3: Persistent Threads And Activity

- `Follower Sessions`: Session replacement snapshots follower identity and automatically re-registers through the leader, preserving exact target, slot, and thread name.
- `Thread Identity`: Stable follower identity and refreshed recovery timestamps prevent reload overlap from rotating names or creating duplicate tabs.
- `Native Activity`: Every connected instance shows native typing for Telegram, local, and autonomous work on its assigned target and aggregate `All`.
- `Live Evidence`: Leader and follower reload/new paths preserved threads; test harness timing changed only to avoid loaded-suite false failures.

## 0.20.2: Live Thread Reality

- `Profile Activation`: Validate and start a named profile before committing the switch; cancellation, bad token, missing profile, or startup failure leaves healthy transport unchanged.
- `Profile Diagnostics`: Status and help show exact selected-profile state and log paths.
- `Bus Composition`: Profile IPC, follower lifecycle, leader provisioning, and reconciliation moved into cohesive owners with import guards.
- `Slot Ring`: Allocation now follows a true `A…Z → A` cursor from fresh reality without unrelated high-slot drift.
- `Reality Reconciliation`: After bounded grace, live roster and persisted bindings converge without deleting tabs or overriding pending and reserved guards.
- `Validation`: Live reload and deterministic recovery evidence passed; strict unused-local and unused-parameter checks joined typecheck.

## 0.20.1: Profile IPC Isolation Hotfix

- `Runtime Isolation`: Unix sockets and Windows pipes are profile-scoped while default-profile endpoints remain compatible.
- `Profile Switching`: Servers, clients, diagnostics, and follower registration resolve endpoints from the active profile at operation time.

## 0.20.0: Pi-Compatible Multi-Profile Runtime

- `Profiles`: Added named bot/session profiles while preserving top-level default identity and paths; activation is session-local and shared bridge settings remain global.
- `Runtime Isolation`: Locks, owner keys, logs, previous logs, and Threaded Mode state are profile-scoped.
- `Pi Compatibility`: Centralized agent-dir resolution with `PI_CODING_AGENT_DIR`; queued prompts again enter Pi as normal scheduled turns.
- `Prompt Context`: Telegram surface, reply, forward, and attachment provenance use distinct compact metadata layers.
- `Threaded Mode`: Reload, reconnect, disconnect, and registration races now preserve explicit follower lifecycle without duplicate tabs.
- `Reliability`: Hardened Windows lock writes, virtual prompt-template filtering, and non-idempotent topic creation.
- `Validation`: Local and live evidence covered profile isolation, OMP-style dispatch, follower churn, status, and slot wraparound.

## 0.19.2: Draft And Rendering Isolation Hotfix

- `Config`: Assistant rendering and draft previews moved under `assistant`, with legacy keys read and cleaned for compatibility.
- `Preview`: Disabled previews create no state; enabled previews use the selected Rich or HTML renderer consistently.
- `Rendering`: Thread-anchored final replies now respect explicit Rich versus HTML selection instead of forcing HTML.

## 0.19.1: Settings Layer Hotfix

- `Settings`: Split Draft previews from Assistant rendering so operators control streaming visibility independently from final format.
- `Rendering`: Native Rich Markdown is the default; persisted HTML remains the explicit compatibility path and legacy preview config still loads.

## 0.19.0: Telegram Companion Hub

- `Rendering Boundary`: Model and Guest answers use Rich Markdown; bridge-owned menus, status, controls, diagnostics, and technical UI retain HTML or plain rendering.
- `Draft Preview`: Added opt-in Rich drafts without changing final native rendering.
- `Product Entrypoint`: Reframed README around the companion runtime, operating model, feature catalogue, safety boundary, extension platform, and docs.
- `Guest Mode`: Unauthorized guest queries now include the standard denied-action marker.

## 0.18.6: Threaded Mode parity hotfix

- `Follower Ownership`: Target evidence routes edits, reactions, callbacks, queue controls, and menu cleanup to the correct follower even when thread identity is absent.
- `Follower Parity`: Followers can register commands and publish bounded thread plus aggregate activity with accurate active/compacting precedence.
- `Promotion And Reload`: Snapshotted bindings and exact profile conversion preserve visible threads across election and replacement.
- `Restoration`: Reused follower targets require a visibility probe; only explicit stale evidence authorizes recreation.
- `Unbound Routing`: One current-roster chooser can replace or restore any live instance target.
- `Evidence`: Capability matrix, deterministic tests, and live Linux smoke established leader/follower parity.

## 0.18.5: Windows Threaded Mode stabilization hotfix

- `Bus Transport`: Added transport-owned endpoint, retry, timeout, reachability, event, and handler-ACK policy for Unix sockets and Windows pipes.
- `Windows IPC`: Deterministic follower endpoints and a longer prune window reduce false disconnects; debug status identifies pipes versus sockets.
- `Capability Switching`: Hot downgrade preserves the current leader as classic poller and disconnects followers only after confirmed capability loss.
- `Diagnostics`: Log reset preserves the prior session as `logs.previous.jsonl`.
- `Previews`: Native previews suppress syntax-only prefixes and removed dormant throttle/clear branches.
- `Validation`: Native Windows smoke covered classic ownership, hot upgrade, follower delivery, and hot downgrade.

## 0.18.4: Windows Threaded Mode hotfix

- `Windows IPC`: Follower registration retries transient local endpoint startup failures.
- `Queue`: A session-bound watchdog retries dispatch while Telegram work remains queued.

## 0.18.3: Threaded Mode live hotfix

- `Dispatch`: Inbound prompts request immediate and deferred dispatch so readiness gaps do not require reload.
- `Thread Lifecycle`: Reconciliation avoids cosmetic renames and refuses to auto-claim unknown threads while another live target exists.
- `Follower API`: Safe identity reads and chat-level activity are allowed while thread-scoped writes remain restricted.
- `Status And Menus`: Leader names persist in status; one-page model pagination and empty scope tabs stay hidden.

## 0.18.2: Setup pairing start hotfix

- `Setup`: Live config updates after token persistence and before polling, so first setup can receive `/start` without restarting Pi.

## 0.18.1: Windows setup transport hotfix

- `Setup Transport`: Token validation uses normal fallback-aware transport and reports retryable connectivity failures as setup notifications.
- `Terminology`: Docs consistently reserve Threaded Mode for the runtime mode, threads for the client surface, and BotFather for bot configuration.

## 0.18.0: Threaded Mode

- `Mode`: Added private-chat threads as the automatic multi-instance mode; one leader owns polling and Bot API transport, followers join explicitly, and Telegram never spawns Pi.
- `Capability And Recovery`: Evidence-driven hot switching and lifecycle recovery preserve bindings across reload, reconnect, election, disconnect, and stale cleanup.
- `Thread State`: Explicit owners, slots, names, reservations, reroute/restore, notices, and proof-before-delete reconciliation avoid duplicate or uncertain cleanup.
- `Target Runtime`: `{ chatId, threadId? }` now scopes routing, queues, models, replies, previews, media, controls, and follower API calls.
- `Delivery`: Native activity, first-block reply anchoring, asynchronous side effects, and proactive follower delivery preserve responsiveness and target identity.
- `Transport Security`: Redacted network fallback, leader secrets, private endpoints, owner checks, target allowlists, Unix sockets, and Windows pipes secure local IPC. Windows live smoke remained pending.
- `Diagnostics`: Status, state, and logs expose role, roster, capability, reconciliation, and health without becoming routing authority.

## 0.17.5: Screenshot Refresh

- `Docs`: Refreshed the package screenshot.

## 0.17.4: Native Rich Markdown Splitter Hotfix

- `Rich Markdown`: Oversized code, display-math, and wrapped inline blocks are rewrapped at transport splits so each chunk stays structurally valid.

## 0.17.3: Native Draft Preview Hotfix

- `Rich Markdown`: Multiline `$$` math normalizes to supported math fences while literal delimiters inside code remain untouched.
- `Preview`: Removed plain fallback bubbles and emits only structurally closed native Markdown prefixes; invalid intermediate frames wait for a safe boundary.
- `Validation`: Live smoke covered drafts and finals with lists, code, links, display math, and buttons.

## 0.17.2: Indented List Rich Markdown Hotfix

- `Rich Markdown`: Indented list markers are neutralized consistently across drafts, edits, and finals while top-level lists remain native.
- `Validation`: Regression fixtures preserve formatting and payload tails through splitting and send delivery.

## 0.17.1: Rich Markdown Parser Hotfix

- `Rich Markdown`: Normalized fragile blockquotes and dollar-prefixed atoms, preferred Rich reply plaintext, and kept copyability guidance generic.

## 0.17.0: Native Rich Markdown Delivery

- `Rich Markdown`: Assistant and Guest answers use Telegram Rich Message APIs for finals, drafts, edits, and guest content instead of legacy HTML conversion.
- `Preview UX`: Rich Draft lifecycle uses serialized flushes without default debounce, rendering dependency, or post-final clearing.
- `UI Boundary`: Bridge-owned UI remains HTML/plain, while companion sections may choose Markdown, HTML, or plain text.
- `Limits`: Typed Rich helpers disable entity detection and split at character/block limits, keeping replies on the first and keyboards on the last chunk.
- `Docs And Tests`: Documented and covered native delivery, guest replies, preview lifecycle, splitting, formulas, and UI compatibility.

## 0.16.6: Telegram Review Hardening Hotfix

- `Guest Pairing`: Guest updates are rejected until an owner pairs through DM.
- `Lifecycle`: Shutdown ordering, unrefed compaction fallback, retained poll abort state, and contained typing cleanup prevent leaked or reordered teardown.
- `Reply And Button Safety`: Reply dedupe is chat-scoped; button actions are one-shot and callback byte limits fail locally.
- `Diagnostics`: Callback acknowledgement failures are non-fatal and visible in runtime evidence.
- `Verification`: Focused boundary tests cover shutdown, Settings, Markdown, and outbound retry behavior.

## 0.16.5: Context-Aware Prompt Guidance Hotfix

- `Prompt Guidance`: Unconfigured sessions get no bridge suffix, local turns get direct-delivery guidance, and Telegram turns retain the full mobile contract.
- `Product Boundary`: The bridge is a companion for a live Pi session, not a terminal or process launcher; session replacement awaits a supported Pi API.

## 0.16.4: Follow-Up And Runtime Mode Hotfix

- `Runtime`: `print` and `json` modes remain passive when detectable; `tui`, `rpc`, and older Pi runtimes preserve polling behavior.
- `Queue`: Telegram prompts and unknown callbacks use explicit follow-up delivery semantics during busy Pi runs.

## 0.16.3: Ownership And Shutdown Hotfix

- `Ownership`: Only the current connect owner can proactively push non-Telegram finals; accepted Telegram turns still finish session-locally after ownership moves.
- `Shutdown`: Retry waits are abort-aware, non-critical timers are unrefed, and composed lifecycle cleanup clears direct-delivery context.
- `Status`: A configured token without username reports bot identity as `unknown`, not `not configured`.
- `Verification`: Process, lock, queue, ownership, abort, shutdown, and headless regressions protect the boundary.

## 0.16.2: Screenshot Refresh Hotfix

- `Docs`: Refreshed the package screenshot without runtime changes.

## 0.16.1: Disconnected Queue Status Hotfix

- `Status`: Local queue count remains visible after polling ownership moves to another Pi instance.

## 0.16.0: Telegram Extension Commands

- `Command API`: Added public `registerTelegramCommand()` with reserved built-ins, safe names, duplicate rejection, optional menu visibility, required emoji for visible commands, isolated handlers, and defined routing precedence.

## 0.15.1: Typing Keepalive Cadence

- `Typing Status`: Set native typing keepalive to 2.5 seconds with a 250 ms idle-drain cap.

## 0.15.0: Companion Status Lines

- `Status API`: Added synchronous, model-aware, failure-isolated `registerTelegramStatusLineProvider()` rows for companion extensions without transport ownership.
- `Docs`: Documented the provider through an abstract example and listed the concrete quota companion separately.

## 0.14.0: Direct Telegram Delivery, Queue Semantics, And Section Diagnostics

- `Prompt Guidance`: Agents use visible Markdown plus top-level button comments, avoiding standalone actions and comments inside code or nested structures.
- `Command Templates`: Synced the local portable template standard with risk labels, recipe context, short-flag detection, and trusted-executable guidance.
- `Tools`: `telegram_attach` and `telegram_message` support explicit local delivery with ownership checks; active-turn replies remain on normal final delivery.
- `Status`: Compaction reads as active; typing cleanup gives the last in-flight action a bounded drain before final delivery.
- `Queue`: Queue and replies remain per Pi instance when transport ownership moves; abort-history applies only to Telegram-owned runs.
- `Sections`: Section failures are source-scoped, recover independently, and keep Settings-level navigation.

## 0.13.2: Config Recovery And Inbound Output Bounds Hotfix

- `Config`: Invalid config is renamed to a recovery file on startup, safe defaults load, and diagnostics remain available for setup repair.
- `Inbound Bounds`: Handler, transcription, and built-in text outputs are bounded before entering prompts.
- `Diagnostics Bounds`: Event details and handler stdout/stderr are truncated with explicit evidence.

## 0.13.1: Rendering, Typing, And Continue Queue Hotfix

- `Rendering`: Markdown emphasis spanning soft line breaks now renders as Telegram HTML instead of raw markers.
- `Typing`: Preview and provider transport failures no longer break active-turn typing keepalive.
- `Continue Queue`: `/continue` enters the control lane, clears abort history, and runs before waiting prompt work.

## 0.13.0: Command Template Standard, Voice Hardening, And Domain Cleanup

- `Command Templates`: Breaking 0.x update adopted portable parallel, condition, duration, retry, fallback, flag, and failure semantics, replacing local `mode`, `critical`, and `pipe` shapes.
- `Voice Providers`: Monotonic generated ids, registry probing, and exact-instance disposers preserve provider lifecycle and re-registration.
- `Outbound Actions`: Voice markup, button planning, and delivery moved into acyclic owners while public behavior remained compatible.
- `Menus And Diagnostics`: Direct domain tests cover menu/setup contracts and status category summaries.
- `Architecture And Security`: Restored acyclic imports, centralized Pi SDK access, clarified Bot API naming, and enforced private temp and ownership modes.
- `Public Guidance`: Stable membranes now own extension examples and callback/navigation contracts; internal `/lib` imports were removed from guidance.
- `Verification`: Long-session queue, model-switch, markup, split-text, provider, menu, setup, and migration risks received focused coverage.

## 0.12.0: Public API Membranes, Telegram UX Safety, And Extension Interop

- `Breaking API`: Replaced published `./lib/*.ts` paths with stable sections, updates, inbound, outbound, voice, and keyboard membranes.
- `Interop`: Named the low-level update registry, defined stable versus id-less identities, rejected duplicate section ids, and enforced callback byte limits.
- `Architecture`: Separated updates from polling and Pi bindings from runtime domains; public API and ownership docs map the boundaries.
- `Compaction`: Manual compaction confirms first and uses native typing with settlement, timeout, and shutdown cleanup.
- `UI Standard`: Standardized toggle, tab, option, navigation, and confirmation language.
- `Config Defaults`: Hidden Time Injection removes its key, matching absent-key Voice defaults.

## 0.11.2: Queue Continuation, Compaction Safety, And Settings Polish

- `Settings`: Disabled time injection became absent-key `hidden`; legacy values remain readable and details show current state.
- `Continue Queue`: `/continue` adds one priority prompt without folding waiting prompts into hidden history.
- `Compaction Safety`: Dispatch pauses across native compaction hooks and resumes after settlement.
- `Command Templates`: Added typed/index placeholders, repeat fanout, failure/recover, unbounded default timeout, and trusted-command warnings.
- `Public Boundary`: Removed root API re-exports so `index.ts` remains default-only composition.
- `Documentation`: Split oversized architecture material and aligned operator labels and reactions.

## 0.11.1: Time Context And Settings Polish

- `Time Context`: Added optional `off`, `always`, or per-chat `interval` time context after attachments, outputs, and voice metadata.
- `Settings UI`: Proactive push, time, and voice controls gained aligned emoji labels and state text.

## 0.11.0: Voice Provider Platform

- `Provider APIs`: Added provider-owned STT/TTS registration and explicit precedence behind configured and programmatic handlers.
- `Voice Policy`: Added bridge-owned `manual`, `mirror`, and `always` reply policy with compact prompt context and explicit-action priority.
- `Settings Interop`: Built-in controls and a narrow live-config port let providers reflect policy without owning it.
- `Native Delivery`: OGG/Opus voice uses native delivery and falls back to markup-stripped text when safe.
- `Handler Matrix`: Programmatic inbound handlers joined configured commands and provider fallback in one precedence model.
- `Lifecycle`: Registries own independent globals and cleanup; session shutdown cannot erase unrelated extension registrations.
- `Docs And Tests`: Added native-format, policy, provider, fallback, prompt, and lifecycle contracts.

## 0.10.8: Compact Typing Timing Hotfix

- `Compaction`: `/compact` starts typing only after its start notice and stops on completion or failure.

## 0.10.7: Stale Context Hardening Hotfix

- `Session Reloads`: Context-sensitive paths ignore only recognized stale-context failures; unrelated errors remain visible.
- `Runtime Status`: Status failures propagate to existing safety wrappers for structured diagnostics.
- `Release`: Tag-triggered GitHub Actions verifies version parity and publishes the matching changelog section.

## 0.10.6: Native Typing Keepalive Hotfix

- `Typing`: Native typing refresh moved from 4 seconds to 2.5 seconds for better visibility during long work.
- `Queue Menu`: Empty queue refresh rotates through additional compact status phrases.

## 0.10.5: Queue Continuity And Input Resilience Hotfix

- `Compaction`: Completion and failure schedule deferred queue dispatch after Pi state settles.
- `Text Groups`: Long-text coalescing keeps a conservative start threshold but tolerates wider message-id drift across likely Telegram chunks.
- `Runtime Status`: Typing and dispatch status are best-effort with structured stale-context diagnostics.

## 0.10.4: Polling Status Resilience Hotfix

- `Polling`: Stale-context status updates cannot crash polling; failures record `phase: status-update` without changing API or config behavior.

## 0.10.3: Dependency Audit Hotfix

- `Dependencies`: Refreshed transitive development dependencies to clear current protobuf audit findings without runtime API changes.

## 0.10.2: Delete Message Port Hotfix

- `Section API`: Added `ctx.deleteMessage()` for callback-triggered cleanup, backed by Bot API deletion and error recording.
- `Docs And Demo`: Interactive confirmation examples now delete their dialog and open a follow-up result.

## 0.10.1: Navigation Abstraction Hotfix

- `ctx.open()`: New chat messages no longer receive an automatic Back row; `ctx.edit()` retains context-aware menu navigation.
- `Platform Docs`: Added interactive out-of-menu confirmation and approval patterns.

## 0.10.0: Extension Sections Platform

- `Sections API`: Added tokenized extension views and narrow callback contexts for answer, edit, open, prompt enqueue, callback creation, and diagnostics.
- `Menu Integration`: Extension rows and Settings compose before built-ins; stale tokens fail safely and unclaimed callbacks retain fallback behavior.
- `Navigation`: Context-correct Main menu and Back rows are deduplicated automatically.
- `Companion Demo`: Published a standalone example extension with Explorer, prompt enqueueing, and Settings state.
- `Operator UI`: Standardized model labels and removed redundant terminal `/telegram-settings` while retaining Telegram `/settings`.
- `Verification`: Registry, ordering, parsing, fallback, stale token, open/edit, and navigation contracts gained direct coverage.

## 0.9.9: Guest Mode HTML Rendering

- `Guest Rendering`: Guest replies use the normal Markdown-to-HTML renderer, matching DM formatting.
- `Reply Domain`: Guest Markdown delivery moved behind a replies-domain sender.
- `Guest API`: Answer titles are fixed and keyboards are omitted because inline callback routing lacks chat/message identity.

## 0.9.8: Guest Mode Context

- `Guest Context`: Prompt prefixes identify sender and source group, replies preserve author attribution, and media uses the normal attachment/output turn builder.
- `Prompt Guidance`: Added compact explanation of Guest Mode source and reply metadata.

## 0.9.7: Bot API 10.0 Alignment

- `Runtime Baseline`: Migrated Pi peers to `@earendil-works/*` and declared Node `>=22.0.0`.
- `Guest Mode`: Added authorized `guest_message` routing and Bot API 10.0 `answerGuestQuery` delivery without joining the source chat.
- `Draft API`: Drafts accept empty text, entities, parse mode, and optional thread id.
- `Presence And Tests`: Guest sentinel targets suppress typing; focused coverage protects guest and draft boundaries.

## 0.9.6: Runtime Adapter Positioning

- `Package`: Repositioned the project as a Telegram runtime adapter for Pi.
- `Telegram API`: Added configurable API base and documented native environment-proxy support; SOCKS5 remains outside zero-dependency core.
- `Dependencies`: Refreshed transitive packages to restore a clean audit.
- `README And Context`: Rebuilt the install-to-operation entrypoint and made its runtime-adapter, `/start`, and env-config rhythm durable.

## 0.9.5: Telegram Delivery Resilience Hotfix

- `Preview And Final Delivery`: Telegram transport failures are recorded and contained so cleanup, attachments, and queue dispatch continue.
- `Diagnostics`: Preview and final errors carry compact phase metadata.
- `Sections Draft`: Reserved the future Sections namespace and documented the shared Telegram-shell direction without exposing an API.
- `Docs`: Normalized Markdown shape and tightened proactive-push copy.

## 0.9.4: Temp Dir And Command Template Hotfix

- `Temp Dir`: API temporary files honor `PI_CODING_AGENT_DIR` with the standard agent-dir fallback.
- `Command Templates`: Documented portable mode, delay, repeat, placeholder, padding, and limited arithmetic semantics.
- `Queue Menu`: Refresh remains in a stable position and empty states rotate through compact headings.

## 0.9.3: External Handlers Rename

- `External Handlers`: Renamed the domain and docs from `external-update-handlers` to `external-handlers`.
- `Breaking`: Removed old module paths and aliases; consumers must use the new path and `TelegramExternalHandler*` names.

## 0.9.2: External Update Interceptors

- `Update Interceptors`: Added a validated versioned global registry for same-process extensions to observe or consume updates before default routing without another poller.
- `Queue Menu`: Non-empty queue lists retain a Refresh row below items.
- `Security`: Refreshed the lockfile to clear a transitive audit advisory.

## 0.9.1: Model Detail Hotfix

- `Model Menu`: Detail activation preserves scoped thinking and reapplies it even when selecting the already active model.
- `Proactive Push`: Removed an unused reply-target store; proactive local results send without reply anchoring.
- `Queue Reactions`: Added fire priority and wastebasket removal gestures.

## 0.9.0: Hidden Settings And Proactive Push

- `Settings`: Added hidden Telegram Settings and terminal controls for proactive push.
- `Proactive Push`: Optional successful local finals reach the paired chat only under current ownership; local prompt text is never mirrored.
- `Queue UI`: Refined empty/non-empty icons, item position, priority tabs, reaction markers, and active status after queue mutation.
- `Model Menu`: Model details provide activation and scoped/all membership controls.
- `Status And Guidance`: Compaction appears in the menu and prompt guidance targets narrow mobile layouts.

## 0.8.2: Lock-Safe Delivery

- `Lock Safety`: Active turns recheck singleton ownership before preview and final delivery, silencing displaced owners.
- `Inbound Handlers`: First composition steps receive the full configured timeout before elapsed accounting.
- `Menu UI`: Model and Thinking headings gained matching icons.

## 0.8.1: Outbound Voice Translation Hotfix

- `Outbound Voice`: The first voice pipeline step receives original hidden text on stdin, enabling translation before TTS.
- `Queue Menu`: Raw bounded prompt previews, clearer waiting icons, explicit deletion confirmation, and preserved priority emoji improve queue control.
- `Configuration Docs`: Advanced config remains agent-assisted rather than gaining premature UI.
- `Handler Docs`: Voice pipelines and the portable command-template standard now describe retry, critical failure, and default timeouts accurately.
- `Lock Docs`: Synchronized the extension-neutral lock standard.

## 0.8.0: Handler Bus

- `Inbound Bus`: Added provider-neutral text/media transformations with selector matching, stdin/placeholders, ordered fallback, and output replacement.
- `Text Attachments`: Built-in fail-open UTF-8 reading makes ordinary text files available without custom handlers.
- `Domain Names`: Renamed inbound and outbound attachment modules to match their unified responsibilities.
- `Compatibility`: Deprecated `attachmentHandlers` remains appended after canonical `inboundHandlers`.
- `Outbound Text`: Added final text transformations, including preview finalization, without changing button callback prompts.
- `Docs`: Consolidated inbound handler documentation and added translation and composed voice examples.

## 0.7.2: Split Text Coalescing Hotfix

- `Text Coalescing`: Likely near-limit Telegram chunks from one sender are short-debounced into one prompt; commands, media, captions, bots, and normal follow-ups bypass it.
- `Callback Namespaces`: Current navigation emits `menu:` while legacy `status:` remains reserved but no longer generated.
- `Runtime Tests`: Removed timing races in media-group and reaction-priority coverage.

## 0.7.1: Layered Callback Interop

- `Callback Interop`: Unowned callback namespaces fall back to Pi as `[callback] <data>` after bridge handlers decline them, enabling layered extensions without another poller.
- `Prompt Templates`: Template aliases remain in `/start` but no longer clutter Telegram’s global command menu.

## 0.7.0: Unified App Menu & Command Template Hardening

- `Commands`: Reduced visible commands while keeping compatibility shortcuts; start, help, and status share one operator surface and continue enters priority control flow.
- `Queue Controls`: Added queue inspection, item actions, reactions, refresh, and direct entry with control-safe ordering.
- `Prompt Templates`: Discovered conflict-safe aliases and expanded template files plus arguments before queueing.
- `Menu Domains`: Split queue, model, thinking, and status views into owners with consistent navigation and paging.
- `Runtime Safety`: Atomic config, first-block reply anchoring, typing diagnostics, and typed preview markup harden delivery.
- `Command Templates`: Standardized 30-second timeout and fail-open composition with optional critical abort.
- `Verification`: Focused coverage protects menus, queue mutation, continuation, templates, replies, composition, and preview markup.

## 0.6.3: Outbound Action Syntax & Prompt Guidance

- `Action Syntax`: Added label-only buttons and explicit one-line voice/button attributes; hidden bodies remain attached inside parser recovery windows.
- `Prompt Guidance`: Reorganized Telegram guidance around inbound context, visible output, and native actions with less duplication.
- `Architecture`: Named major runtime collaborators before entrypoint registration.
- `Config`: Missing config now uses an explicit existence check instead of read exceptions as normal flow.

## 0.6.2: Reload-Stale Queue Dispatch Hotfix

- `Queue Dispatch`: Deferred dispatch is session-bound and cancelled on shutdown.
- `Timer Safety`: Typing, lock watchers, and media-group timers no longer retain stale live contexts; diagnostics and controller state own late work.

## 0.6.1: Outbound Action & Command Timeout Hardening

- `Command Runtime`: Timed-out child commands escalate from `SIGTERM` to `SIGKILL`.
- `Outbound Buttons`: Button bodies are optional when prompt and label are equal.
- `Comment Parsing`: Native actions after valid closing code fences are recognized without executing code examples.
- `Template Docs`: Documented the strict `timeout` and string-array `args` contract; legacy shapes are not presented as supported.

## 0.6.0: Command Templates & Assistant-Authored Outbound Actions

- `Outbound Actions`: Hidden voice and button comments create native audio or queued prompts while visible Markdown remains the answer.
- `Outbound Semantics`: One owner plans voice, buttons, artifacts, callback prompts, reply metadata, and post-result delivery.
- `Command Templates`: Added a shell-free portable contract for strings/sequences, declarations, defaults, timeout, piping, and artifact output.
- `Domain Boundaries`: Split inbound preprocessing, outbound actions, and reusable template mechanics into mirrored owners.
- `Docs`: Replaced host-local commands with portable placeholders and consolidated template guidance.

## 0.5.2: Telegram Reply Context

- `Reply Context`: Normal prompts include bounded replied text or caption, while slash-command parsing still uses only the new message.
- `Docs And Tests`: Documented and covered truncation, queued edits, command safety, and reply forwarding.

## 0.5.1: Stop Queue Reset Hotfix

- `Queue Safety`: `/stop` clears waiting prompt/control work, model-switch and abort-history state, then aborts the active run when possible.
- `Docs And Tests`: Updated the high-risk stop and queue contract.

## 0.5.0: Command Templates, Domain Boundaries & Queue UX

- `Queue UX`: Immediate controls, settled-idle retry, specific busy labels, and local reaction priority keep text and attachment turns ordered.
- `Attachment Handlers`: Portable templates, defaults, and fallback chains support configured preprocessing without private tool registries.
- `Domain Boundaries`: Registration responsibilities moved to attachment, command, lifecycle, and prompt owners.
- `telegram_attach`: Outbound staging, limits, failure events, and tool results moved into the attachment owner.
- `Docs And Validation`: User docs, architecture, focused coverage, and repository contents aligned with the new domains.

## 0.4.0: Singleton Locks & Attachment Handlers

- `Locks`: Added shared singleton ownership with stale replacement, confirmed takeover, explicit disconnect, session suspension, and same-directory resume, separate from bot config.
- `Attachment Handlers`: Added MIME/type preprocessing with safe placeholders, compact attachment/output prompt sections, and fail-open empty results.
- `Routing`: Extracted cohesive inbound route composition from `index.ts` while preserving paired updates, controls, media, queueing, and edits.

## 0.3.0: Modular Runtime, Queue Controls, Diagnostics

- `Domain DAG`: Established one composition root over flat acyclic owners; session coordination remains in runtime instead of absorbing domain policy.
- `Queue Lifecycle`: Added typed lanes, active-turn state, readiness, abort and compaction guards, immediate controls, serialized control work, and reaction priority.
- `Controls`: Unified model, thinking, command, menu, callback, and in-flight model-switch policy; removed Telegram `/debug` in favor of local diagnostics.
- `Rendering`: Consolidated safe narrow-client HTML/Markdown rendering, splitting, tables, lists, quotes, code, previews, finals, and reply metadata.
- `Files And Setup`: Separated API retries/downloads, media grouping, attachment staging, config, pairing, authorization, and token setup.
- `Diagnostics`: Added grouped status plus a redacted runtime/API event ring across transport, dispatch, controls, typing, setup, and files.
- `Packaging`: Added package allowlists, lockfile, validation scripts, CI, broad regressions, and structural architecture guards.

## 0.2.x: Fork Genesis

- `Fork Identity`: Established the maintained package metadata and predictable saved-token, environment-token, then placeholder setup flow.
- `Domain Runtime`: Split the monolith into flat queue, replies, polling, updates, media, controls, API, setup, and status owners with mirrored tests.
- `Queue Lifecycle`: Added typed lanes, delayed admission, reactions, media groups, abort history, attachment-preserving edits, and compaction gates.
- `Polling And Updates`: Offsets follow successful handling, poisoned updates are bounded, and edits update queued turns instead of duplicating them.
- `Telegram Transport`: Added structured errors, retry/backoff, bounded streaming downloads, file-backed uploads, safe temp names, and cleanup.
- `Rendering And Controls`: Added safe narrow-client rendering, serialized previews, status/model/thinking menus, scoped models, and tool-safe switching.
- `Regression Foundation`: Established focused coverage for architecture, transport, rendering, queueing, media, previews, setup, controls, and lifecycle.
