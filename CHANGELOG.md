# Changelog

## 0.24.1 - 2027-01-01

- Accept `automatic` settings without `enabled`, such as only `prepareAtPercent`. Before, this turned off all settings of the extension, with a warning about wrong thresholds. Automatic compaction stays off unless `enabled` is `true`.
- Say "by settings" in `/supercompact status` also when a setting turned something off.

## 0.24.0 - 2027-01-01

- A compacted section becomes one line in the chat right away, in its original place, and a short message says that the compaction is complete. Before, its messages stayed until the next compaction, with the `[section compacted]` row below newer messages. To keep them on screen, set `hideCompacted` to `false`.
- The chat does not move while you have scrolled up to read: the section collapses once you are back at the bottom.

## 0.23.0 - 2027-01-01

- The agent can cancel a compaction that it started itself, for example when you tell it to wait. One that you started with a command is still yours to stop, with `/supercompact abort`.

## 0.22.0 - 2027-01-01

- Shrink older compacted sections to one line in the chat, which keeps long sessions fast. The sections of the latest compaction stay in full until the next one. Set `hideCompacted` to `false` to show everything.

## 0.21.1 - 2027-01-01

- Fix Pi's startup warning about the `typebox` dependency: use the copy that Pi provides, instead of installing another.

## 0.21.0 - 2027-01-01

- **Changed:** clearer commands. The menu shows only the commands first, in alphabetical order, and the options of a command after a space. The old names are gone:
  - `agent-driven-allow`, `agent-driven-allow-once`, `agent-driven-deny` → `agent-driven allow`, `allow-once`, `deny`
  - `auto-enable`, `auto-disable` → `auto-when-full on`, `off`
  - `section --undo` → `undo`
- **Changed:** `/supercompact status` tells you whether the agent may compact, whether it happens automatically, and what is running. It no longer switches the footer status; `status hide` and `status show` do.
- Shorter texts in the menu and in the messages about permissions.
- Fix "The agent is preparing supercompaction" staying on screen when the agent found nothing worth compacting.
- Fix a hidden line for the agent staying behind as the last entry in `/tree` when your message was not sent, for example without a login.

## 0.20.0 - 2026-12-31

- **Changed:** `/supercompact run` and the automatic preparation now work like a section: the agent prepares and picks where the current topic starts, and a checked summary replaces everything before that. It runs in the background, and `/supercompact section --undo` brings the messages back. 0.19.0 is the last version where they used Pi's compaction.
- **Removed:** the tool `supercompact` and its confirmation dialog. The agent uses `supercompact_section`. With `agentRequestsRequireConfirmation` set to `true`, it may not compact by itself.
- `/supercompact force` still uses Pi's compaction, also at `forceAtPercent`.
- `Escape` cancels while the agent prepares or picks a section.
- `force` cancels a section that is being compacted.
- Fix the conversation being sent once more when a section was compacted in the first run of a session with Claude Bridge.

## 0.19.0 - 2026-12-31

- An agent that compacts now has to say when to compact next (`compactNext`), or that it knows of no signal. It gets that back after the compaction, and as a reminder the next time.
- After compacting sections, the agent is told how much smaller its context is, also while it is working.
- An agent that has stopped is no longer told that its sections are summarized before that is so, or when they are gone.
- Shorter prompts and tool description, without repetitions.

## 0.18.3 - 2026-12-31

- Consistent status texts: a capital letter after the label, and `...` for what is in progress, such as `Supercompact: Preparing... 🗜️`.

## 0.18.2 - 2026-12-31

- After compacting sections by itself, an agent with nothing left to do repeats what it needs from you, or how things stand, instead of only saying that there is nothing to do.

## 0.18.1 - 2026-12-31

- Fix a choice from an earlier sitting coming back when you resumed a session and then ran `/reload`: `agent-driven-allow`, `agent-driven-deny`, `auto-enable`, `auto-disable` and `status`. These choices are no longer saved in the session.
- Summaries of sections mark more clearly what was only proposed or considered, and leave out fixed problems and old measurements.

## 0.18.0 - 2026-12-31

- Hide or show the footer status with `/supercompact status [show|hide]`, or by default with the `showStatus` setting.

## 0.17.1 - 2026-12-31

- Put the hidden line about the agent's permission before the user's message. After it, it was the last row in `/tree`, and picking it put its text into the editor.

## 0.17.0 - 2026-12-31

- Tell the agent whether it may compact by itself: with its first message, and whenever that changes.
- Summaries name what was not tested, and do not pass off an agent's proposal as the user's decision.
- Add `--supercompact-agent-allow`, which gives the agent that permission for one Pi process.

## 0.16.0 - 2026-12-31

- Let the agent compact finished sections by itself, with the permission that already covers full supercompaction (`/supercompact agent-driven-allow`, or the settings without confirmation). If you have set that permission, it now covers sections, too.
- Compact several sections at once. Their summaries are written at the same time and applied together.
- Split long responses in the agent's list, so that it can pick a part of a long job.
- When the agent picked a section and its summary stays disputed, leave the section as it is instead of asking.

## 0.15.1 - 2026-12-31

- Fix side conversations that sent the whole conversation again instead of reading it from the prompt cache, once another extension had left out or changed a message or the system prompt. In a long session, that could use up a quota within a minute.

## 0.15.0 - 2026-12-31

- Replace a section while the agent works, before its next step, instead of waiting until it has finished.
- After `/supercompact section --agent`, the agent goes on by itself. It no longer needs a nudge when it has stopped before the summary was applied.
- Add `/supercompact section --undo`, which brings back the last compacted section and keeps everything that came later.

## 0.14.0 - 2026-12-31

- Check the summary of a full supercompaction against the conversation before it is used, as for sections. If you write something meanwhile, supercompaction starts over after the agent's reply. Set `checkSummary` to `false` to turn the check off.
- Accept a summary whose next action is a list item or a label instead of a heading. Pi's own summary was used in its place.
- Keep the points of a checker that forgot its verdict, also for sections. It was asked again without them, and could then agree.

## 0.13.2 - 2026-12-31

- Compact after `/supercompact run` when the next task waits for you. Some agents asked for your go instead, and did not compact.
- Shorten the prompts for preparation, decision and summary by about a fifth to a third, without dropping a rule.
- Tell the agent that picks a section that a late one costs less than an early one.

## 0.13.1 - 2026-12-31

- Say `round 1 of up to 3` while a section's summary is checked.

## 0.13.0 - 2026-12-31

- `/supercompact section --agent [hint]` lets the agent pick the section. If the choice is not clear, it asks you first. Only you can start it: this adds the tool `supercompact_section`, which refuses to work otherwise.

## 0.12.0 - 2026-12-31

- Apply the summary of a section by itself when the writer and the checker agree, or once the agent has finished responding. If they do not agree, `/supercompact section` still asks. Set `reviewSections` to `true` to confirm every summary.
- Show a spinner above the input while a section is compacted, instead of a status in the footer.

## 0.11.0 - 2026-12-31

- Write the summary of a section in the background, so you can keep working. Run `/supercompact section` again when the status says that it is ready. `/supercompact abort` cancels it.
- Show the result as a `[section compacted]` row that opens the summary with `Ctrl+O`, and say that it worked instead of Pi's "Navigated to selected point".
- Scale the token estimates to the context size that the provider reported, and say that they are estimates. Characters / 4 alone could be far too low.

## 0.10.0 - 2026-12-31

- Pick a section in either direction: mark a message, then move up or down to the other end. The title says how many messages are selected, and whether the agent's responses are included.
- Tell the agent where to find the original messages of a compacted section in a saved session.

## 0.9.0 - 2026-12-30

- Add `/supercompact section` to compact only a part of the conversation. Pick the first and last message from a list with token counts; one side conversation writes the summary and another checks it against the original messages before you confirm.
- Require Pi 1.8.0 or later.

## 0.8.0 - 2026-12-30

- Show Pi's spinner with `Compacting…` instead of the summary text while it is written. Afterwards, open or close the summary with `Ctrl+O` on Pi's `[compaction]` row.
- Show the full text in the chat if the summary reply is aborted or fails, compaction fails, or Pi writes its own summary.
- Require Pi 1.5.1 or later.

## 0.7.0 - 2026-12-30

- Run one summary request per supercompaction instead of two, making compaction faster, using fewer tokens, and avoiding an outdated second summary. Pi still writes its own summary if the supercompact summary has no `Next action` section.
- Point the post-compaction message to `$PI_SESSION_FILE` in saved sessions so the agent can search the full earlier transcript when a detail is missing.
- Ask the agent to include reusable environment and test recipes discovered earlier in the session in its summary.

## 0.6.2 - 2026-12-30

- Keep the preparation prompt in context until supercompaction finishes, so the summary request reuses the prompt cache.

## 0.6.1 - 2026-12-28

- Trim supercompact tool descriptions, parameter descriptions, preparation/decision/summary prompts, and continuation messages to reduce prompt size.

## 0.6.0 - 2026-12-21

- Simplify automatic supercompact configuration to `pi-supercompact.automatic` with `enabled`, `prepareAtPercent`, and `forceAtPercent`. The previous `supercompact` object and `thresholdPercent`/`forceThresholdPercent` keys are no longer recognized.

## 0.5.4 - 2026-09-10

- Order continuation flags alphabetically, with each shorthand before its long form, in command usage, documentation, and autocomplete.

## 0.5.3 - 2026-09-03

- Clarify that files read before compaction may no longer be in model context and should be re-read when their exact contents matter.

## 0.5.2 - 2026-09-04

- Clarify the `/supercompact` command, permission, and abort descriptions shown in the TUI.

## 0.5.1 - 2026-09-03

- Consolidate persistent configuration into the `pi-supercompact` namespace in
  Pi's global or trusted-project `settings.json`; standalone
  `pi-supercompact.json` files are no longer read.

## 0.5.0 - 2026-09-02

- Simplify agent-driven permission commands: `/supercompact agent-driven-allow` now grants dialog-free permission for the live session, `/supercompact agent-driven-allow-once` grants it for one request, and the longer `agent-driven-allow-noconfirm` command names are removed.
- Make the final confirmation dialog an explicit configuration opt-in through `agentRequestsRequireConfirmation` (default `false`) and remove the unused `requireConfirmation` setting.

## 0.4.0 - 2026-08-27

- Add `-s` and `-c` shorthands for the `--stop` and `--continue` continuation flags on `/supercompact run` and `/supercompact force`; malformed single-dash tokens are now rejected with the usage message.
- Fix continuation-flag autocomplete replacing the entire argument line: `/supercompact run --con<Tab>` produced `/supercompact --continue`; completion values now include the subcommand.

## 0.3.4 - 2026-08-24

- Condense supercompact tool descriptions and parameters while preserving authorization and preparation guidance.

## 0.3.3

- Use smaller logo.

## 0.3.2

- Document the parent Pi extensions project.

- Show explicit continuation overrides alongside run and force progress notifications.
- Add descriptive command and continuation-flag autocomplete help for `/supercompact` actions.
- Add authoritative `--stop` and `--continue` flags to explicit `/supercompact run` and `/supercompact force` commands; the selected continuation cannot be changed by the agent and is cleared with the workflow.
- Treat Escape-aborted preparation, decision, and canonical-summary turns as terminal cancellation instead of automatically starting the same correction turn; provider errors and truncation remain bounded and recoverable.
- Avoid duplicating active decision and summary progress notifications alongside Pi's working indicator; queued work and explicit extra context remain visible.
- Ignore unexpected internal decision calls silently outside the dedicated decision phase, preventing normal prompts from entering corrective retry loops.
- Avoid redundant continuation turns for prepared requests by carrying their validated outcome directly into the Markdown summary; unprepared decision turns now tolerate incidental prose around one valid decision call and render concrete validation errors.
- Split continuation control from canonical handoff generation: record the short validated decision in its own tool-only turn, then generate the long Markdown summary without a follow-up tool call; native compaction starts automatically after valid summary prose.
- Add opt-in automatic supercompact with configurable 80% preparation and 90% force thresholds, process flags, and live-session controls under `/supercompact`.
- Add `/supercompact auto-enable` and `/supercompact auto-disable` for automatic thresholds, plus `agent-driven-*` permission controls for agent-driven requests.
- Run automatic workflows without a confirmation dialog, preserve momentum for clearly unfinished authorized work, attempt each threshold once per crossing, retain the existing pre-native abort control, and document Pi native compaction's overflow-recovery fallback.
- Treat an explicit `/supercompact run` as its own no-confirm authorization, like `force`: the command itself is the approval, so no final confirmation dialog opens — including headless sessions and while a live-session agent-driven permission mode is active. The final dialog now guards only agent-driven requests; `requireConfirmation` remains accepted as the fallback for `agentRequestsRequireConfirmation` and no longer affects prepared runs.

## 0.3.1 - 2026-07-27

- Fix logo

## 0.3.0 - 2026-07-27

- Add `/supercompact agent-driven-allow-noconfirm-once` as a non-persistent overlay for one successfully queued agent-driven request, with automatic restoration, redundant-permission warnings, lifecycle and superseding-command cancellation, headless support, and unchanged workflow guards.
- Keep canonical-summary requests active across failed, aborted, truncated, unusable, or metadata-invalid assistant turns so normal retries and resends can complete the existing workflow.
- Distinguish the transient summary spinner as `Summarizing…` from the one-time creation notification.

## 0.2.0 - 2026-07-22

- Provide `/supercompact run`, `/supercompact force`, `/supercompact agent-driven-allow`, `/supercompact agent-driven-allow-noconfirm`, `/supercompact agent-driven-deny`, and `/supercompact abort` for preparation, explicit immediate execution, request permission, and pre-native cancellation.
- Keep the public request and internal decision tool schemas active throughout the extension session while enforcing authorization and workflow phases at execution time.
- Use `requireConfirmation` as the global confirmation default, `agentRequestsAllowed` for persistent request permission, and inheritable `agentRequestsRequireConfirmation` for config-authorized requests, with trusted-project policy precedence and invalid configuration failing closed.
- Respect explicit Pi tool exclusions and report actionable diagnostics without changing the host's active tool selection.
- Give state-specific guidance for denied, busy, confirming, headless, declined, canceled, revoked, unavailable-tool, and failed requests.
- Support configured and explicit session no-confirm permission that skips only the final dialog, works headlessly, reapplies configured behavior on lifecycle initialization, and retains every preparation, validation, summary, retry, compaction, restoration, and cleanup guard.
- Keep normal `agent-driven-allow` confirmation-required, retain immediate dialog-free `force`, and make `agent-driven-deny` revoke either live-session permission mode.
- Cancel pending preparation, confirmation, and canonical-summary work through `abort`, preserve permission and schemas, report idle use as an error, and delegate active native-compaction cancellation to Escape or the host.
- Render user preparation context completely in confirmation while limiting agent-created values to blank-line-separated 10-word previews; preserve every complete value in the canonical summary and restored continuation metadata.
- Keep preparation and summary prompts self-contained across coding, documentation, research, planning, and mixed sessions, with conditional verification and persistence guidance.
- Preserve confirmed continuation intent, exact next actions, conservative stop downgrades, bounded retries, context filtering, and native-compaction restoration.
- Show each continue-or-wait outcome once in TUI scrollback through a durable custom entry that does not enter model context or trigger another turn.
- Keep configured permission silent in the status area and restore explicit live-session overrides across `/reload`.
- Give every visible footer status a clamp suffix and trailing separator spacing.
- Avoid extension-driven active-tool schema changes so extension workflow transitions do not invalidate an otherwise reusable prompt-cache prefix.

## 0.1.0 - 2026-07-19

- Add deliberate full-context summarization before native Pi compaction.
- Restore a continuation-aware canonical context after compaction.
- Record continuation through schema-validated internal workflow control while retaining the summary as ordinary Markdown.
- Filter duplicate restored summaries and completed internal control artifacts from later provider context.
- Add bounded decision retries, targeted resource guidance, working messages, and decision-specific notifications.
