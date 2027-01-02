# pi-supercompact

<p align="center">
  <img src="https://raw.githubusercontent.com/arcanemachine/pi-supercompact/main/logo.jpg" alt="pi-supercompact logo" width="250" />
</p>

A [Pi](https://pi.dev) extension that compacts only the finished parts of a conversation. Pi's own `/compact` summarizes everything except the latest messages. This one replaces a section, a stretch of messages that you or the agent choose, and keeps the rest word for word. You can go on working meanwhile, and undo it afterwards.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Features

- **Clear out earlier topics:** One command summarizes everything before the current topic.
- **Compact any part:** Pick the messages yourself, or let the agent pick.
- **Checked summaries:** A second model call compares each summary with the original messages.
- **Automatic, if you like:** Let the agent compact when it makes sense, or start when the context is nearly full.

## Installation

```bash
pi install npm:@arcanemachine/pi-supercompact
```

Run `/reload` in Pi (or restart it). Requires Pi 1.8.0+.

## Quick start

No settings are needed. Type:

```text
/supercompact run
```

The agent first brings its work to a good stopping point, which can include editing or committing files if your rules allow that. Then it picks where the current topic starts, and everything before that is summarized in the background.

You can write at any time. When the summary is ready, those messages become one `[section compacted]` line in the chat, and the agent goes on with unfinished work.

## Usage

### Compact a part you choose

```text
/supercompact section keep the exact error messages
```

Move to one end with the arrow keys and press `Enter`, then do the same at the other end. The text after the command is optional, and tells the summary what to keep.

### Let the agent pick or compact on its own

```text
/supercompact section --agent the debugging part
/supercompact agent-driven allow
```

With `section --agent`, the agent picks the part once, and asks if it is unsure. With `agent-driven allow`, it may compact finished parts by itself during this session.

### Compact when the context is nearly full

```text
/supercompact auto-when-full on
```

This starts `run` when the context is 80% full. If that is not enough, `force` follows at 90%.

### Compact everything right away

```text
/supercompact force
```

It works like Pi's `/compact`, but a second call checks the summary. You have to wait for it, and `undo` can't bring the messages back.

### Undo or cancel

```text
/supercompact undo
/supercompact abort
```

`undo` gives the agent the original messages of the latest section again, and keeps everything that came later. Repeat it for the section before. `abort` stops a compaction that is not finished yet. If Pi is already compacting after `force`, it tells you to press `Escape` instead.

### Decide what happens afterwards

```text
/supercompact run --stop
```

After `run` and `force`, the agent decides whether to go on or wait for you. With `--stop` or `--continue` right after the command, you decide.

### All commands

`/supercompact` opens a menu of all commands. They are also in the [reference](https://github.com/arcanemachine/pi-supercompact/blob/main/docs/reference.md#commands-and-options).

## Configuration

What you turn on with a command lasts for this session. To have it on in every session, add it to `~/.pi/agent/settings.json` (or `<project>/.pi/settings.json` in a trusted project), then run `/reload`. This example turns on agent-driven and automatic compaction:

```json
{
  "pi-supercompact": {
    "agentRequestsAllowed": true,
    "automatic": {
      "enabled": true,
      "prepareAtPercent": 80,
      "forceAtPercent": 90
    }
  }
}
```

- `agentRequestsAllowed` (default `false`): Let the agent compact finished sections on its own.
- `automatic` (default `enabled: false`): Start `run` at `prepareAtPercent` (`80`) and `force` at `forceAtPercent` (`90`).
- `reviewSections` (default `false`): Look at a summary before it is used, if you started the compaction with `section` or `run`.

See the [full reference](https://github.com/arcanemachine/pi-supercompact/blob/main/docs/reference.md) for all settings, flags, keys and details.

## Limitations

- **Costs:** Writing and checking a summary takes extra model calls. Afterwards, everything that follows the section is sent again once, without the prompt cache. So compact large parts, and several at once rather than one by one.
- **Details get lost:** A summary is shorter than the original, even when it is checked. In saved sessions, the agent knows where to look up the original messages.
- **No `undo` after a full compaction:** Once `force` or `/compact` has replaced a section's messages, `undo` no longer works. You can still go back with `/tree`, but then you leave what came later.
