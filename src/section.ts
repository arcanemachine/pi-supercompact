import { stripVTControlCharacters } from "node:util";
import {
  estimateTokens,
  type ContextEvent,
  type ProjectedSessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextEvent["messages"][number];

export const SECTION_MARKER_TYPE = "pi-supercompact:section";
export const UNDO_MARKER_TYPE = "pi-supercompact:section-undo";

const SUMMARY_NOTE =
  "Summary of a compacted section of this conversation. It replaces the original messages.";

/** One message to pick, with the entries that belong to it. */
export interface SectionRow {
  role: "user" | "assistant";
  /** On one line. */
  text: string;
  tokens: number;
  /** The tokens of entries that Pi cannot edit, which therefore stay. */
  keptTokens: number;
  replaceableEntryIds: string[];
}

export interface SectionRows {
  rows: SectionRow[];
  /** What the model sees before the first row, such as a compaction summary. */
  tokensBeforeRows: number;
  /** What the estimates were multiplied with. */
  scale: number;
}

/** Row indexes, both included. */
export interface SectionRange {
  first: number;
  last: number;
}

export interface SectionPick extends SectionRange {
  /** The later of the two picked rows. The rows after it are its replies. */
  end: number;
  /** What is selected, in the words that the list showed. */
  description: string;
}

export interface SectionSize {
  before: number;
  after: number;
}

type ContextEditContent = NonNullable<
  Parameters<SessionManager["appendContextEdit"]>[1]
>["content"];

/** Left by an undo. */
export interface UndoMarker extends SectionSize {
  from: string;
  to?: string;
  /** The entry with the undone section's marker. */
  markerId: string;
}

export interface SectionMarker extends SectionSize {
  from: string;
  /** Absent when one message was picked. */
  to?: string;
  entryIds: string[];
  /** Absent before 0.11.0. */
  summary?: string;
}

function toSingleLine(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

function describeMessage(message: ContextMessage): string {
  if (message.role !== "user" && message.role !== "assistant") return "";
  if (typeof message.content === "string") return toSingleLine(message.content);
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join(" ");
  if (text.trim()) return toSingleLine(text);
  const others = message.content.flatMap((part) =>
    part.type === "toolCall"
      ? [`${part.name} ${JSON.stringify(part.arguments)}`]
      : part.type === "image"
        ? ["[image]"]
        : [],
  );
  return toSingleLine(others.join(", ")) || "(no text)";
}

function canReplaceEntry(entry: ProjectedSessionEntry["sourceEntry"]): boolean {
  if (entry.type === "custom_message") return true;
  return (
    entry.type === "message" &&
    (entry.message.role === "user" ||
      entry.message.role === "assistant" ||
      entry.message.role === "toolResult")
  );
}

/**
 * How far characters / 4 is from the real size of this conversation, going by
 * the context size that the provider reported.
 */
export function getTokenScale(
  sentMessages: ContextMessage[],
  contextTokens: number | null | undefined,
): number {
  const estimate = sentMessages.reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );
  return contextTokens && estimate ? contextTokens / estimate : 1;
}

/**
 * List the messages that a section can start or end with. `visibleMessages` are
 * the ones a request really sends: the rest get no row and count no tokens, but
 * are replaced with the messages around them.
 */
export function buildSectionRows(
  entries: ProjectedSessionEntry[],
  visibleMessages: ReadonlySet<ContextMessage>,
  scale = 1,
): SectionRows {
  const rows: SectionRow[] = [];
  let tokensBeforeRows = 0;
  for (const { sourceEntry, messages } of entries) {
    const sent = messages.filter(
      (message) => message.role !== "system" && visibleMessages.has(message),
    );
    const tokens = Math.round(
      sent.reduce((sum, item) => sum + estimateTokens(item), 0) * scale,
    );
    const [message] = sent;
    if (message?.role === "user" || message?.role === "assistant") {
      rows.push({
        role: message.role,
        text: describeMessage(message),
        tokens: 0,
        keptTokens: 0,
        replaceableEntryIds: [],
      });
    }
    const row = rows.at(-1);
    if (!row) {
      tokensBeforeRows += tokens;
      continue;
    }
    row.tokens += tokens;
    if (messages.length === 0) continue;
    if (canReplaceEntry(sourceEntry)) {
      row.replaceableEntryIds.push(sourceEntry.id);
    } else {
      row.keptTokens += tokens;
    }
  }
  return { rows, tokensBeforeRows, scale };
}

/** The last row of the section when `picked` stands for all rows up to the next listed one. */
export function getLastRowOfPick(
  picked: number,
  listed: number[],
  rowCount: number,
): number {
  const next = listed.find((index) => index > picked);
  return (next ?? rowCount) - 1;
}

/** The section between two of the listed rows, in either order. */
export function buildPick(
  rows: SectionRow[],
  listed: number[],
  one: number,
  other: number,
): SectionPick {
  const first = Math.min(one, other);
  const end = Math.max(one, other);
  const last = getLastRowOfPick(end, listed, rows.length);
  const count = listed.filter((item) => item >= first && item <= end).length;
  // Rows that are not listed are the agent's.
  const responses = last - first + 1 > count ? " + agent responses" : "";
  const isWhole = first === 0 && last === rows.length - 1;
  return {
    first,
    end,
    last,
    description:
      count === 1
        ? `1 message${responses}`
        : isWhole
          ? "all messages"
          : `${count} messages${responses}`,
  };
}

export function sumTokens(rows: SectionRow[], range: SectionRange): number {
  return rows
    .slice(range.first, range.last + 1)
    .reduce((sum, row) => sum + row.tokens, 0);
}

/** What the model gets in place of the section. */
export function buildReplacementText(
  summary: string,
  entryIds: string[],
  sessionIsSaved: boolean,
): string {
  const [first, last] = [entryIds.at(0), entryIds.at(-1)];
  const place =
    first === last
      ? `in the entry with the ID ${first}`
      : `from the entry with the ID ${first} to the one with the ID ${last}`;
  const note = sessionIsSaved
    ? `${SUMMARY_NOTE} They are still in this session's JSONL file (\`$PI_SESSION_FILE\` in bash), ${place}. Search them only if a needed detail is missing. Never read the whole file: single lines can exceed 100k characters, so select the entries and truncate long fields.`
    : SUMMARY_NOTE;
  return `[${note}]\n\n${summary.trim()}`;
}

export function measureSection(
  { rows, scale }: SectionRows,
  range: SectionRange,
  replacement: string,
): SectionSize {
  const kept = rows
    .slice(range.first, range.last + 1)
    .reduce((sum, row) => sum + row.keptTokens, 0);
  return {
    before: sumTokens(rows, range),
    after: kept + Math.ceil((replacement.length / 4) * scale),
  };
}

export function getReplacedEntryIds(
  rows: SectionRow[],
  range: SectionRange,
): string[] {
  return rows
    .slice(range.first, range.last + 1)
    .flatMap((row) => row.replaceableEntryIds);
}

type SectionEditor = Pick<
  SessionManager,
  "appendContextEdit" | "appendCustomEntry" | "branch" | "getLeafId"
>;

/** Extensions get a read-only type, but the session manager itself can write. */
export function getSectionEditor(
  sessionManager: object,
): SectionEditor | undefined {
  const editor = sessionManager as SectionEditor;
  return typeof editor.appendContextEdit === "function" &&
    typeof editor.appendCustomEntry === "function" &&
    typeof editor.branch === "function"
    ? editor
    : undefined;
}

/** Null hides the entry from the model. */
export interface SectionEdit {
  targetId: string;
  replacement: { content: ContextEditContent } | null;
}

/** Edits, with an entry after them that says what they did. */
export interface SectionChange<Marker = SectionMarker | UndoMarker> {
  edits: SectionEdit[];
  markerType: string;
  marker: Marker;
}

export function buildSectionChange(
  marker: SectionMarker,
  replacement: string,
): SectionChange<SectionMarker> {
  const [first, ...others] = marker.entryIds;
  if (!first) throw new Error("The section has nothing to replace.");
  return {
    edits: [
      { targetId: first, replacement: { content: replacement } },
      ...others.map((targetId) => ({ targetId, replacement: null })),
    ],
    markerType: SECTION_MARKER_TYPE,
    marker,
  };
}

/** Changes that count together, with edits that belong to none of them. */
export interface SectionChanges {
  changes: SectionChange[];
  extraEdits?: SectionEdit[];
}

const collectEdits = ({ changes, extraEdits = [] }: SectionChanges) => [
  ...changes.flatMap(({ edits }) => edits),
  ...extraEdits,
];

/** For a `turn_end` handler, which cannot write to the session itself. */
export function toDrafts(all: SectionChanges) {
  return [
    ...collectEdits(all).map((edit) => ({
      type: "context_edit" as const,
      ...edit,
    })),
    ...all.changes.map(({ markerType, marker }) => ({
      type: "custom" as const,
      customType: markerType,
      data: marker,
    })),
  ];
}

/**
 * Write the edits, but leave the conversation where it was. They count once the
 * session navigates to the returned entry, so a failure before that changes nothing.
 */
export function writeSectionChanges(
  editor: SectionEditor,
  all: SectionChanges,
): string {
  const leafId = editor.getLeafId();
  if (!leafId) throw new Error("The session is empty.");
  try {
    for (const { targetId, replacement } of collectEdits(all)) {
      editor.appendContextEdit(targetId, replacement);
    }
    const markerIds = all.changes.map(({ markerType, marker }) =>
      editor.appendCustomEntry(markerType, marker),
    );
    const lastId = markerIds.at(-1);
    if (!lastId) throw new Error("There is nothing to change.");
    return lastId;
  } finally {
    editor.branch(leafId);
  }
}
