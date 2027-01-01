import {
  buildPick,
  getLastRowOfPick,
  sumTokens,
  type SectionPick,
  type SectionRows,
  type SectionSize,
} from "./section.js";
import { describeLastPlan, describePlan } from "./next-compaction.js";
import { formatTokens } from "./section-picker.js";

const MAX_LISTED_TEXT = 80;
/** A long response is split, so that a part of it can be picked. */
const SPLIT_TOKENS = 20_000;
/** The latest work is not finished, so an agent by itself cannot pick it. */
const KEPT_TOKENS = 20_000;
const COMMAND_PICK = "/supercompact section --agent";
const COMMAND_RUN = "/supercompact run";

const GO_ON =
  "Go on with authorized, unfinished work. If there is none, the user now sees the compaction last: repeat in a few lines what you need from them, or how things stand.";
const WAIT = "The user set --stop: wait for them, and don't go on by yourself.";

/** What the agent is told about the sections that it picked. */
export function buildAppliedMessage(options: {
  /** Size of the whole context, in tokens. */
  size?: SectionSize;
  compactNext?: string;
  /** It has stopped, so it gets a turn for this. */
  hasStopped: boolean;
  /** The user wants it to stop afterwards. */
  waits?: boolean;
  /** The summaries can only replace the sections after a step. */
  isPending?: boolean;
}): string {
  const { size, compactNext, hasStopped, waits, isPending } = options;
  const sizes =
    size &&
    `from about ${formatTokens(size.before)} to ${formatTokens(size.after)} tokens.`;
  const result = isPending
    ? "The summaries of the sections you picked are ready, and replace them after this step."
    : "The sections you picked are summarized.";
  return [
    sizes
      ? `${result} Context ${isPending ? "then goes" : "went"} ${sizes}`
      : result,
    ...(compactNext ? [describePlan(compactNext)] : []),
    ...(waits ? [WAIT] : hasStopped ? [GO_ON] : []),
  ].join("\n\n");
}

/** The rows that the agent can pick from. It knows them by their position, from 1. */
export function listRows({ rows }: SectionRows): number[] {
  let tokens = 0;
  return rows.flatMap((row, index) => {
    const isListed = row.role === "user" || tokens >= SPLIT_TOKENS;
    tokens = (isListed ? 0 : tokens) + row.tokens;
    return isListed ? [index] : [];
  });
}

/** Without the latest rows, and always without the one that is still going on. */
export function leaveOutLatestRows(
  source: SectionRows,
  keptTokens = KEPT_TOKENS,
): SectionRows {
  const { rows } = source;
  let end = rows.length;
  for (let tokens = 0; end > 0 && tokens < keptTokens; end--) {
    tokens += rows[end - 1].tokens;
  }
  end = Math.max(0, Math.min(end, rows.length - 1));
  // The response to it is among the latest, so it may be the open request.
  while (rows[end - 1]?.role === "user") end--;
  return { ...source, rows: rows.slice(0, end) };
}

const PICK_RULES = [
  "- Pick what is finished, bulky and unlikely to be needed in detail, not open work, the user's standing rules, or what comes next. A part under ~5k tokens is not worth it.",
  "- Everything after the earliest part is read again once. So a late part costs less than an early one, and several parts belong in one call.",
  "- Call `supercompact_section` with `sections` and `compactNext`, and tell the user in one line what and why. Name the topic, not the number: only you see this list.",
];

const LIST_WAS_USED = "(This list was used.)";
const AUTOMATIC_START =
  "The context is nearly full, so supercompaction started by itself (not user-requested).";

export const USED_LIST = [{ type: "text" as const, text: LIST_WAS_USED }];

/**
 * Takes the place of a request once its list was used. The agent may still be
 * working on what the hint says.
 */
export function buildUsedRequest(
  kind: "pick" | "run" | "automatic",
  hint: string,
): string {
  return [
    kind === "automatic"
      ? AUTOMATIC_START
      : `The user ran \`${kind === "run" ? COMMAND_RUN : COMMAND_PICK}\`.`,
    ...(hint ? [`Hint from the user: ${hint}`] : []),
    LIST_WAS_USED,
  ].join("\n\n");
}

export function isUsedRequest(content: unknown): boolean {
  return typeof content === "string" && content.endsWith(LIST_WAS_USED);
}

export function buildPickRequest(
  source: SectionRows,
  hint: string,
  lastPlan?: string,
): string {
  return [
    `The user ran \`${COMMAND_PICK}\`. Pick finished parts of this conversation to compact: forks of you replace each with a checked summary, and the rest stays word for word.`,
    ...(hint ? ["", `Hint from the user: ${hint}`] : []),
    "",
    ...PICK_RULES,
    ...describeLastPlan(lastPlan),
    "- Unclear choice: ask the user first. Nothing worth compacting, or the user drops it: say so, and call it with empty `sections`.",
    "",
    ...describeList(source),
  ].join("\n");
}

/** Prepare, then compact everything before the current topic. */
export function buildRunRequest(
  source: SectionRows,
  options: {
    hint: string;
    isAutomatic: boolean;
    continuation?: "continue" | "stop";
    lastPlan?: string;
  },
): string {
  const { hint, isAutomatic, continuation, lastPlan } = options;
  return [
    `${isAutomatic ? AUTOMATIC_START : `The user ran \`${COMMAND_RUN}\`.`} Prepare, then compact everything before the current topic: forks of you replace it with one checked summary, and the rest stays word for word.`,
    ...(hint ? ["", `Hint from the user: ${hint}`] : []),
    "",
    "Prepare. Check against the files and the actual state, not memory, and don't broaden the scope:",
    "- Reread the plans, instructions and docs that apply, and fix what this work made stale.",
    "- Finish only authorized, safe work that needs no user input, then verify and save it.",
    "- If this needs the user, ask and wait, and don't compact yet.",
    "",
    "Then call `supercompact_section` once:",
    "- `sections`: one, from 1 to the last number before the current topic. If that topic is long, cut inside it, after a finished step. If nothing is open, take everything. If nothing is worth compacting, or the user drops it, say so and leave it empty.",
    "- `compactNext`, and tell the user in one line where you cut. Name the topic, not the number: only you see this list.",
    ...describeLastPlan(lastPlan),
    ...(continuation === "continue"
      ? [
          "- The user set --continue: go on with the authorized work afterwards.",
        ]
      : continuation === "stop"
        ? [
            "- The user set --stop: then end your turn, and wait for them afterwards.",
          ]
        : []),
    "",
    ...describeList(source),
  ].join("\n");
}

/** For an agent that asked for the list itself. */
export function buildList(source: SectionRows, lastPlan?: string): string {
  return [
    "Forks of you replace each part you pick with a checked summary. The rest stays word for word.",
    "",
    ...PICK_RULES,
    ...describeLastPlan(lastPlan),
    "",
    ...describeList(source),
  ].join("\n");
}

function describeList(source: SectionRows): string[] {
  const { rows } = source;
  const listed = listRows(source);
  return [
    "Each number is a message plus everything up to the next number. `agent:` is a later part of a long response. Sizes are estimates, in tokens.",
    "",
    ...listed.map((first, index) => {
      const last = getLastRowOfPick(first, listed, rows.length);
      const tokens = formatTokens(sumTokens(rows, { first, last }));
      const { role, text } = rows[first];
      const preview =
        text.length > MAX_LISTED_TEXT
          ? `${text.slice(0, MAX_LISTED_TEXT)}…`
          : text;
      return `${index + 1}  ~${tokens}  ${role === "user" ? "" : "agent: "}${preview}`;
    }),
  ];
}

/** `from` and `to` are numbers from the list, in either order. */
export function readPicks(
  source: SectionRows,
  sections: { from: number; to: number; instructions?: string }[],
): (SectionPick & { instructions?: string })[] {
  const listed = listRows(source);
  const picks = sections.map(({ from, to, instructions }) => {
    const [one, other] = [listed[from - 1], listed[to - 1]];
    if (one === undefined || other === undefined) {
      throw new Error(
        `Use numbers from the list: 1 to ${listed.length}, for both from and to.`,
      );
    }
    return { ...buildPick(source.rows, listed, one, other), instructions };
  });
  const inOrder = [...picks].sort((a, b) => a.first - b.first);
  if (inOrder.some((pick, index) => pick.first <= inOrder[index - 1]?.last)) {
    throw new Error("The sections overlap. Each number can be in one only.");
  }
  return inOrder;
}
