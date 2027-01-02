# pi-supercompact Reference

Commands, picker keys, settings, CLI flags, tools, and edge cases for `pi-supercompact`.

## Commands and options

| Command                                                           | Action                                                                              |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `/supercompact`                                                   | Open the interactive menu (prompts for optional instructions on `run` and `force`)  |
| `/supercompact abort`                                             | Cancel a compaction being prepared, picked, summarized, checked, or awaiting review |
| `/supercompact agent-driven allow\|allow-once\|deny`              | Control whether the agent may compact finished sections on its own                  |
| `/supercompact auto-when-full off\|on`                            | Turn automatic compaction on or off for this session                                |
| `/supercompact force [-c\|--continue\|-s\|--stop] [instructions]` | Summarize the full conversation now using Pi's compaction                           |
| `/supercompact run [-c\|--continue\|-s\|--stop] [instructions]`   | Wrap up, then summarize everything before the current topic in the background       |
| `/supercompact section [instructions]`                            | Pick a range of messages to replace with a checked summary                          |
| `/supercompact section --agent [hint]`                            | Let the agent pick finished parts to summarize                                      |
| `/supercompact status [hide\|show]`                               | Show current settings and activity, or hide/show the footer status                  |
| `/supercompact undo`                                              | Restore messages from the latest `run`, `section`, or agent-driven compaction       |

- Continuation flags (`-c`/`--continue`, `-s`/`--stop`) must appear before any instructions.
- Running `/supercompact agent-driven` or `/supercompact auto-when-full` with no option opens a picker.
- Live session choices (`agent-driven allow`/`deny`, `auto-when-full on`/`off`, `status hide`/`show`) survive `/reload`, but do not carry over to new, resumed, or forked sessions.
- `agent-driven allow-once` does not survive `/reload` and is cleared when the agent picks a section or when you run `run`, `force`, `abort`, `agent-driven allow`, or `agent-driven deny`.

## Section picker (`/supercompact section`)

The picker requires Pi's terminal interface (TUI) and an idle session.

| Key                                | Action                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `↑` / `↓`, `Page Up` / `Page Down` | Move through messages                                                                                                         |
| `Home` / `End`                     | Jump to the first or last message                                                                                             |
| `Enter`                            | Mark one end of the section, then confirm the other end (press twice without moving to compact one message and its responses) |
| `Tab`                              | Show or hide individual agent messages (to start or end inside a long response)                                               |
| `Escape`                           | Unmark the first end, or close the picker                                                                                     |

- Before marking, each row shows the estimated context size up to that message. After marking, each row shows the estimated size of the section ending there.
- Token counts are estimated as `characters / 4`, scaled to match the provider's last reported context size.
- Responses to your selected messages are included automatically unless `Tab` is active, in which case each listed message counts on its own.

### Review and confirmation

When a user-picked section remains disputed after three check rounds, or whenever `reviewSections` is `true` for a TUI `section`, `section --agent`, or `run` command, nothing is applied automatically. Run `/supercompact section` again to see the endpoints, estimated before/after size, and any remaining checker points, then choose:

- **Yes:** Apply the summary (refused if the summary is not smaller than the original section).
- **View or edit the summary:** Open the summary in Pi's editor before deciding.
- **Discard the summary:** Drop the summary without changing the session.
- **Escape:** Leave the summary pending to decide later.

## Compaction modes in detail

### `run`

1. The agent rereads applicable plans and docs, updates what became stale, finishes safe authorized work, and asks you if input is needed (pausing compaction until then).
2. It calls `supercompact_section` once to compact from message 1 up to the start of the current topic (or inside a long topic after a finished step, or everything if nothing is open). If nothing is worth compacting, nothing changes.
3. Side conversations write and check the summary in up to three rounds while you and the agent continue working. If they still disagree, the latest draft is applied with a warning, unless you review it (`reviewSections`, only for compactions that you started in the terminal interface).
4. When applied, if the agent has stopped and `--stop` was not set, it gets a turn: to continue unfinished work, or else to repeat what it needs from you or how things stand. After a summary that you confirmed with `reviewSections`, it waits for you.

### `section --agent` and agent-driven compaction

- The agent sees a numbered list of your messages (long responses are split about every 20k tokens) with estimated sizes.
- It can select multiple non-overlapping sections in one call; they are summarized in parallel and applied together.
- If a section fails, stays disputed after three rounds, or is not smaller than the original messages, that section is left untouched and you are warned; other sections in the same call still apply.
- With agent-driven permission, the agent cannot pick roughly the latest 20k tokens, `reviewSections` does not apply, and the agent can cancel its own in-progress compaction before it is applied by calling `supercompact_section` with `sections: []`.
- With each `supercompact_section` call that has `sections`, the agent must supply `compactNext` (when to compact next, or that it knows of no signal). That plan is returned to the agent after compaction, shown again as a reminder next time it compacts, and carried over across `force`.
- Permission changes are communicated to the agent via a hidden message attached to your next message (or the first message when enabled via settings or CLI flag).

### `force`

1. The agent records whether to continue or stop via `record_supercompact_decision` (unless fixed by `--continue`/`--stop`).
2. The agent writes a structured Markdown handoff directly in the session (hidden while streaming).
3. Unless `checkSummary` is `false`, side conversations check and refine the handoff in up to three rounds.
4. Pi's native compaction replaces earlier messages with the handoff, keeping recent tokens per Pi's `compaction.keepRecentTokens` setting.

- You cannot keep working during `force`. If you send a message during the check step, the agent handles your message first and `force` restarts automatically without a second check.
- If the checker still objects or fails, the latest version is used with a warning.
- If the handoff lacks a `Next action` section, Pi writes its own summary as well.
- Before Pi's compaction begins, `/supercompact abort` cancels at any point and `Escape` cancels during the decision or summary turns. Once Pi's compaction starts, cancel with `Escape` in the TUI.

### Automatic compaction

Disabled by default. After each completed agent turn, the extension checks reported context usage:

- At `prepareAtPercent` (default `80%`), it starts a `run` compaction.
- At `forceAtPercent` (default `90%`), it starts a `force` compaction, even if an automatic `run` is still preparing or a summary is awaiting review. A summary that awaits your review is dropped then. It does not interrupt a compaction that is still picking or summarizing.

Each threshold is attempted once until usage drops below `prepareAtPercent`. Automatic compaction does not require agent-driven permission and can be canceled with `/supercompact abort`. Pi's built-in automatic compaction remains active as a fallback unless you set `compaction.enabled` to `false` in Pi's settings.

## Configuration

Settings live under `pi-supercompact` in `~/.pi/agent/settings.json` (global) and `<project>/.pi/settings.json` (trusted projects override individual values).

| Setting                            | Type    | Default | Description                                                                                              |
| ---------------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `agentRequestsAllowed`             | boolean | `false` | Let the agent compact finished sections by itself                                                        |
| `agentRequestsRequireConfirmation` | boolean | `false` | Legacy setting; if `true`, disables agent-driven compaction regardless of `agentRequestsAllowed`         |
| `automatic.enabled`                | boolean | `false` | Enable automatic compaction (required whenever `automatic` is present)                                   |
| `automatic.prepareAtPercent`       | number  | `80`    | Context percentage that triggers `run` (`0 < prepareAtPercent < forceAtPercent < 100`)                   |
| `automatic.forceAtPercent`         | number  | `90`    | Context percentage that triggers `force` (`0 < prepareAtPercent < forceAtPercent < 100`)                 |
| `reviewSections`                   | boolean | `false` | Require confirmation before applying summaries from TUI `section`, `section --agent`, or `run` commands  |
| `checkSummary`                     | boolean | `true`  | Check `force` summaries in side conversations before compacting (`section` and `run` are always checked) |
| `showStatus`                       | boolean | `true`  | Show extension status in Pi's footer                                                                     |
| `hideCompacted`                    | boolean | `true`  | Collapse compacted sections to one line in the chat view                                                 |

If any setting is invalid, a warning is shown and the extension falls back to strict defaults (agent-driven and automatic compaction disabled, `reviewSections: true`).

### CLI flags

| Flag                         | Effect                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `--supercompact-agent-allow` | Allow agent-driven compaction for this Pi process                                |
| `--supercompact-auto`        | Enable automatic compaction for this Pi process                                  |
| `--no-supercompact-auto`     | Disable automatic compaction for this Pi process (wins if both flags are passed) |

Precedence: session commands override CLI flags, CLI flags override trusted project settings, and trusted project settings override global settings.

## Agent tools

The extension always registers two tools so the tool schema (and prompt cache) stays stable:

| Tool                           | Purpose                                                                                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supercompact_section`         | List pickable sections (called with no arguments), compact chosen `{ from, to, instructions? }` ranges with `compactNext`, or pass `sections: []` to compact nothing / cancel an agent-started compaction |
| `record_supercompact_decision` | Internal tool used during `force` to record `continue` or `stop`                                                                                                                                          |

Without permission (or an active command), `supercompact_section` refuses to run. If either tool is excluded from Pi's active tool selection, commands that need it report an error.

## Technical details and edge cases

- **Side conversations:** Writer and checker run on the session's current model and thinking level, reuse the session's prompt cache, cannot call tools, and record only their token usage in the session. They see the conversation as it stood when the section was picked; messages added afterwards stay untouched.
- **Session files and `/tree`:** Original messages remain in the session and in `/tree`. In saved sessions, each section replacement and `force` handoff points the agent to `$PI_SESSION_FILE` (and exact entry IDs for sections) to search only if a detail is missing. If `/tree` is open while a section is applied, choosing your old position reverts to before the compaction.
- **Collapsed chat lines:** `hideCompacted` replaces each compacted section in the chat with a `[section compacted]` line (`Ctrl+O` expands the summary). If you have scrolled up, collapsing waits until you return to the bottom. Because Pi has no public API for hiding messages, this hooks Pi's interactive chat renderer; if a Pi update breaks it, all messages are shown normally.
- **When a section disappears:** If the picked messages are gone by the time the summary finishes (for example after `/tree` or a full compaction), nothing is replaced.
- **Non-TUI and RPC modes:** `run`, `force`, automatic compaction, and permission commands work without the TUI. `section` and `undo` require the TUI, and the `/supercompact` menu requires UI/RPC. Without the TUI, and for automatic and agent-driven compactions, applying a finished section to an idle session triggers one more agent turn.
- **Claude Bridge:** Side conversations use a temporary copy of Claude Bridge's session state so they share the prompt cache without colliding with the active session. In the very first run of a session, a queued section waits until the agent finishes so the full conversation is not resent.
