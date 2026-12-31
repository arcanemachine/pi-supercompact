import {
  buildPick,
  getLastRowOfPick,
  sumTokens,
  type SectionPick,
  type SectionRows,
} from "./section.js";
import { formatTokens } from "./section-picker.js";

const MAX_LISTED_TEXT = 80;

export const GO_ON_MESSAGE =
  "The section you picked is compacted. Go on with authorized, unfinished work. If there is none, say so in one line.";

/** The rows that the agent can pick from. It knows them by their position, from 1. */
export function listUserRows({ rows }: SectionRows): number[] {
  return rows.flatMap((row, index) => (row.role === "user" ? [index] : []));
}

export function buildPickRequest(source: SectionRows, hint: string): string {
  const { rows } = source;
  const listed = listUserRows(source);
  const lines = listed.map((first, index) => {
    const last = getLastRowOfPick(first, listed, rows.length);
    const tokens = formatTokens(sumTokens(rows, { first, last }));
    const { text } = rows[first];
    const preview =
      text.length > MAX_LISTED_TEXT
        ? `${text.slice(0, MAX_LISTED_TEXT)}…`
        : text;
    return `${index + 1}  ~${tokens}  ${preview}`;
  });
  return [
    "The user ran `/supercompact section --agent`. Pick one part of this conversation to compact: forks of you replace it with a checked summary, and the rest stays word for word.",
    ...(hint ? ["", `Hint from the user: ${hint}`] : []),
    "",
    "- Pick something finished, bulky and unlikely to be needed in detail, not open work, the user's standing rules, or what comes next. A late part costs less than an early one: everything after it is read again once.",
    "- Clear choice: call `supercompact_section`, and tell the user in one line what and why. Unclear: ask the user first. Name the topic, not the number: only you see this list.",
    "- Nothing worth compacting, or the user drops it: say so, and don't call it.",
    "",
    "Each number is a user message plus all agent responses up to the next one. Sizes are estimates, in tokens.",
    "",
    ...lines,
  ].join("\n");
}

/** `from` and `to` are numbers from the request, in either order. */
export function readPick(
  source: SectionRows,
  from: number,
  to: number,
): SectionPick {
  const listed = listUserRows(source);
  const [one, other] = [listed[from - 1], listed[to - 1]];
  if (one === undefined || other === undefined) {
    throw new Error(
      `Use numbers from the list: 1 to ${listed.length}, for both from and to.`,
    );
  }
  return buildPick(source.rows, listed, one, other);
}
