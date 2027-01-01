interface Choice {
  name: string;
  description: string;
}

export interface Command extends Choice {
  options?: Choice[];
}

const CONTINUATION_OPTIONS: Choice[] = [
  {
    name: "--continue",
    description: "Let the agent continue its work after compacting",
  },
  {
    name: "--stop",
    description: "Have the agent wait for you after compacting",
  },
];

/** In alphabetical order, as the user sees them. */
export const COMMANDS: Command[] = [
  {
    name: "abort",
    description: "Cancel a compaction being prepared or running",
  },
  {
    name: "agent-driven",
    description: "Control whether the agent may compact on its own",
    options: [
      {
        name: "allow",
        description: "Allow the agent to compact during this session",
      },
      {
        name: "allow-once",
        description: "Allow the agent to compact one time",
      },
      {
        name: "deny",
        description: "Do not allow the agent to compact during this session",
      },
    ],
  },
  {
    name: "auto-when-full",
    description: "Compact automatically when the context is nearly full",
    options: [
      {
        name: "off",
        description: "Turn off during this session, overriding settings",
      },
      {
        name: "on",
        description: "Turn on during this session, overriding settings",
      },
    ],
  },
  {
    name: "force",
    description: "Summarize the full conversation now; no wrap-up or undo",
    options: CONTINUATION_OPTIONS,
  },
  {
    name: "run",
    description: "Wrap up and summarize earlier topics in the background",
    options: CONTINUATION_OPTIONS,
  },
  {
    name: "section",
    description: "Pick specific messages to replace with a summary",
    options: [
      {
        name: "--agent",
        description: "Let the agent pick which messages to summarize",
      },
    ],
  },
  {
    name: "status",
    description: "Show compaction settings and activity",
    options: [
      {
        name: "hide",
        description: "Hide supercompact status in Pi's footer",
      },
      {
        name: "show",
        description: "Show supercompact status in Pi's footer",
      },
    ],
  },
  {
    name: "undo",
    description: "Restore messages replaced by the latest run or section",
  },
];

export const USAGE = [
  "Usage: /supercompact <command>",
  "abort",
  "agent-driven allow|allow-once|deny",
  "auto-when-full off|on",
  "force [--continue|--stop] [instructions]",
  "run [--continue|--stop] [instructions]",
  "section [instructions]",
  "section --agent [hint]",
  "status [hide|show]",
  "undo",
].join("\n  ");

/** The commands, and after a command and a space, its options. */
export function completeCommand(
  prefix: string,
): { value: string; label: string; description: string }[] | null {
  const [, name, typed] = /^(\S+)\s+(.*)$/.exec(prefix) ?? [];
  const command = COMMANDS.find((item) => item.name === name);
  const choices: Command[] =
    name === undefined ? COMMANDS : (command?.options ?? []);
  const matches = choices.filter((choice) =>
    choice.name.startsWith(typed ?? prefix),
  );
  const [only] = matches;
  // Nothing is left to complete, so that `Enter` runs it.
  const isComplete =
    matches.length === 1 && only.name === (typed ?? prefix) && !only.options;
  if (matches.length === 0 || isComplete) return null;
  return matches.map((choice) => ({
    // It replaces everything after `/supercompact `.
    value: name === undefined ? choice.name : `${name} ${choice.name}`,
    label: choice.name,
    description: choice.description,
  }));
}

/** A line for Pi's selection dialog, which has no separate descriptions. */
export function describeChoice({ name, description }: Choice): string {
  return `${name}: ${description}`;
}
