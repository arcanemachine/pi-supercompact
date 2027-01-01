# pi-supercompact

<p align="center">
  <img src="https://raw.githubusercontent.com/arcanemachine/pi-supercompact/main/logo.jpg" alt="pi-supercompact logo" width="250" />
</p>

A [Pi](https://pi.dev) extension for deliberate, loss-resistant context compaction.

The agent prepares, then picks where the current topic starts. Everything before that is replaced by a summary, which one side conversation writes and another checks against the original messages. The rest stays word for word. This runs in the background, and you can undo it. You can also compact only a part, let the agent compact by itself, or do it automatically when the context fills up.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Requirements

- Pi 1.8.0 or later
- Node.js 22.19.0 or later for package development

## Installation

From GitHub:

```bash
pi install git:github.com/arcanemachine/pi-supercompact
```

From npm after publication:

```bash
pi install npm:@arcanemachine/pi-supercompact
```

For local development:

```bash
pi -e ./src/index.ts
```

## Commands

```text
/supercompact                                            menu
/supercompact abort                                      cancel a compaction
/supercompact agent-driven allow|allow-once|deny         whether the agent may compact on its own
/supercompact auto-when-full off|on                      compact when the context is nearly full
/supercompact force [--continue|--stop] [instructions]   summarize the full conversation now
/supercompact run [--continue|--stop] [instructions]     wrap up, and summarize earlier topics
/supercompact section [instructions]                     pick messages to replace with a summary
/supercompact section --agent [hint]                     let the agent pick them
/supercompact status [hide|show]                         settings and activity, or the footer
/supercompact undo                                       bring the original messages back
```

### Compact everything before the current topic

```text
/supercompact run
/supercompact run --stop keep the exact error messages
```

1. The agent wraps up: it rereads the plans and docs that apply, fixes what is out of date, and finishes authorized work that needs no input from you. If it needs you, it asks and waits.
2. It picks where the current topic starts, and tells you. If nothing is open, it takes everything. If nothing is worth compacting, it says so, and nothing changes.
3. In the background, one side conversation writes the summary of everything before that, and another checks it. They settle the checker's points in up to three rounds. You and the agent can go on meanwhile.
4. The summary replaces those messages, between two steps of the agent if it is working. If it has stopped, it is told to go on with unfinished work.

`--stop` makes it wait for you afterwards instead, and `--continue` tells it to go on. Both must come first. If the writer and the checker do not agree, the latest version is used, and a warning says so.

`Escape` cancels while the agent prepares. After that, use `/supercompact abort`. To get the messages back, see [below](#bring-back-a-section).

Earlier summaries by Pi's own compaction stay in front, since only Pi can replace them.

### Compact a section

```text
/supercompact section
/supercompact section keep the exact error messages
```

`section` replaces only a part of the conversation with a summary. Everything before and after it stays word for word, and nothing runs afterwards. Only you can start it. To leave the choice to the agent, see [below](#let-the-agent-pick-the-section).

1. Mark a message with `Enter`, then move up or down to the other end of the section and press `Enter` again. To compact one message and the agent's response, don't move. `Home` and `End` take in everything before or after. The agent's responses to the selected messages are included, unless you list its messages to pick them one by one.
2. One side conversation writes the summary, and another checks it against the original messages. They settle the checker's points in up to three rounds.
   You can keep working meanwhile: a line above the input shows how far they are, and `/supercompact abort` cancels them.
3. When they agree, the summary replaces the section. If the agent is working, that happens before its next step.

If they do not agree, nothing is replaced yet. Run `/supercompact section` again to see what is still disputed, together with the section's first and last message and its size before and after. You can then apply the summary, read or edit it first, or discard it. `Escape` keeps it for later. To decide about every summary this way, set [`reviewSections`](#configuration) to `true`.

In the chat, one line then takes the place of the section: `[section compacted]`, with its first and last message. `Ctrl+O` opens the summary. If you have scrolled up to read, this waits until you are back at the bottom.

The list first shows how full the context was at each message. Once one is marked, it shows how large the section would be if it ended at each of the others. `Tab` also lists the agent's messages, to start or stop within a long run; each then counts by itself. Token counts are estimates: characters / 4, scaled so that the whole conversation matches the context size that the provider last reported.

The original messages stay in the session, and Pi's `/tree` still lists them. In saved sessions, the summary tells the agent where to look them up if a detail is missing. To get them back, see [below](#bring-back-a-section). Commands you ran with `!`, branch summaries, and an earlier compaction summary are not replaced.

Both side conversations use the session's model and its prompt cache, cannot run tools, and leave only their token usage in the session. They see the conversation as it was when you picked the section. What you add later stays as it is. If the section itself is gone by then, for example after `/tree` or a full compaction, nothing is replaced. A summary that is not applied yet is lost when the session ends or on `/reload`. If `/tree` is open while a section is replaced, it still shows the conversation as it was: choosing your old position goes back to before the compaction. The next request after a section compaction is cached only up to the section, so small sections are rarely worth it.

### Let the agent pick the section

```text
/supercompact section --agent
/supercompact section --agent the debugging part
```

The agent gets a list of your messages with their sizes, and your hint if you give one. If the choice is clear, it picks a finished part and tells you which. If not, it asks you first. The rest works as above, and the agent can go on working meanwhile. If it has stopped by the time the summary is applied, it is told to go on with unfinished work. `Escape` cancels while it picks, and `/supercompact abort` at any point.

Each number in the agent's list is a message of yours with all responses to it. A long response is split about every 20k tokens. The agent can pick several parts at once: they are summarized at the same time and applied together. If a summary fails or stays disputed, that part stays as it is, and you are told.

### Let the agent compact by itself

After `/supercompact agent-driven allow`, or with the matching [settings](#configuration) or flag, the agent can compact finished parts whenever it sees fit. It cannot pick about the latest 20k tokens. `reviewSections` does not apply to these. If you tell it that you don't want the compaction after all, it can cancel it until the summary is applied.

- `agent-driven allow-once` allows it one time. It is used up once the agent has picked, and by `run`, `force` and `abort`.
- `agent-driven deny` stops it, also if the settings allow it.

The choice holds for the live session, also after `/reload` (`agent-driven allow-once` does not), but not in a new, resumed or forked one. When it changes, a hidden line tells the agent with your next message. With a permission from the settings or a flag, that comes with the first one.

With each compaction, the agent also says when to compact next (`compactNext`), or that it knows of no signal. It gets its own words back afterwards, and is reminded of them when it compacts again. So the plan does not depend on what a summary keeps. If you use `force`, the last plan is carried over. It is also told how much smaller its context is.

### Bring back a section

```text
/supercompact undo
```

`undo` gives the agent the original messages of the last compacted section again, also after `run`. Run it again for the one before. Unlike going back with `/tree`, it keeps everything that came later. It does not work once a full compaction has replaced the messages.

### Compact at once

```text
/supercompact force
/supercompact force --stop
```

`force` is for a context that is nearly full. It skips the preparation and uses Pi's compaction, which also replaces earlier summaries:

1. The agent records whether to go on afterwards, unless you set `--continue` or `--stop`.
2. It writes the summary in the session. Side conversations check it, unless [`checkSummary`](#configuration) is `false`.
3. Pi replaces the conversation with that summary, and keeps the latest messages (`compaction.keepRecentTokens` in Pi's settings).

You cannot go on meanwhile. If you write something during the check, the agent handles that first, and then it starts over, without another check. If writer and checker do not agree, or the check fails, the latest version is used, with a warning. If the summary has no `Next action`, Pi writes its own as well. `undo` does not work here, but you can go back in `/tree`.

Before Pi's compaction begins, `Escape` or `/supercompact abort` cancels. During the check, only the command does.

### Compact automatically

Off by default. When enabled, the extension looks at the context after each step of the agent:

- At `prepareAtPercent` (80% by default), it starts the same as `run`.
- At `forceAtPercent` (90%), it starts the same as `force`, also if the agent is still preparing. It does not interrupt a compaction that you started, or one whose summary is being written.

Each is tried once, until the context is below `prepareAtPercent` again. Automatic compaction needs no permission for the agent, and `abort` cancels it. `auto-when-full on` and `auto-when-full off` override the setting for the live session, also after `/reload`.

Pi's own automatic compaction stays on as a fallback. To turn that off, set `compaction.enabled` to `false` in Pi's settings. Then nothing rescues a session that is too full.

## Changed in 0.20.0

Until 0.19.0, `run`, the automatic preparation and the agent's `supercompact` tool used Pi's compaction, like `force` does now: you had to wait, it could not be undone, and it kept a fixed number of tokens instead of the current topic. The tool and its confirmation dialog are gone, and the agent uses `supercompact_section` for everything. To go back, install 0.19.0:

```bash
pi install npm:@arcanemachine/pi-supercompact@0.19.0
```

## Configuration

In the `pi-supercompact` namespace of Pi's `settings.json`, global (`~/.pi/agent/settings.json`) or in a trusted project (`.pi/settings.json`), which overrides single values:

```json
{
  "pi-supercompact": {
    "agentRequestsAllowed": true,
    "automatic": {
      "enabled": true,
      "prepareAtPercent": 80,
      "forceAtPercent": 90
    },
    "reviewSections": false,
    "checkSummary": true,
    "showStatus": true,
    "hideCompacted": true
  }
}
```

- `agentRequestsAllowed` (default `false`) lets the agent compact by itself.
- `agentRequestsRequireConfirmation` has no dialog anymore. If it is still `true`, the agent may not compact by itself, whatever `agentRequestsAllowed` says.
- `automatic` is off unless `enabled` is `true`. Both percentages must be above 0 and below 100, with `prepareAtPercent` below `forceAtPercent`.
- `reviewSections` (default `false`) asks you before the summary of a section, or of `run`, replaces anything.
- `checkSummary` (default `true`): set it to `false` to use the summary of `force` as the agent wrote it. The others are always checked.
- `showStatus` (default `true`): set it to `false` to hide the footer status. `/supercompact status hide` and `status show` change it for the live session. `/supercompact status` tells you the same and more, also when it is hidden.
- `hideCompacted` (default `true`): show one line in the chat in place of each compacted section, which also keeps long sessions fast. Only the display changes, so you can set it to `false` and `/reload` to see everything again. Pi has no official way to do this: if an update of Pi breaks it, all messages are shown.

With an invalid value, a warning is shown, and the agent may not compact by itself.

For one Pi process, `--supercompact-agent-allow` lets the agent compact by itself, `--supercompact-auto` enables automatic compaction, and `--no-supercompact-auto` disables it. Commands override flags, and flags override settings.

## Good to know

- The extension registers two tools, `supercompact_section` and the internal `record_supercompact_decision`. They are always there, so that the prompt cache holds, but do nothing without permission. If you exclude one, the commands that need it say so.
- In saved sessions, the original messages stay in the session file, and the agent is told where to look up a missing detail.
- Without the terminal interface, `run`, `force`, automatic compaction and the permissions work. `section` does not, and the menu needs at least RPC mode. An idle session can then only be changed with one more turn of the agent.
- With Claude Bridge, a compaction in the very first run of a session starts once the agent has finished. Before that, the whole conversation would be sent again.

## Development

```bash
npm install --ignore-scripts --workspaces=false
npm run typecheck
npm run test
npm run build
npm run format
npm pack --dry-run
```

The package is source-loaded by Pi from `src/index.ts`; no compiled runtime artifact is required.

## License

MIT. See [LICENSE.md](./LICENSE.md).
