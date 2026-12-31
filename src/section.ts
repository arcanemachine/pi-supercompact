import { stripVTControlCharacters } from "node:util";
import {
  estimateTokens,
  type ContextEvent,
  type ProjectedSessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextEvent["messages"][number];

export const SECTION_MARKER_TYPE = "pi-supercompact:section";

const SUMMARY_NOTE =
  "[Summary of a compacted section of this conversation. It replaces the original messages.]";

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
}

/** Row indexes, both included. */
export interface SectionRange {
  first: number;
  last: number;
}

export interface SectionPick extends SectionRange {
  /** The row that was chosen as the end. The rows after it are its replies. */
  end: number;
}

export interface SectionSize {
  before: number;
  after: number;
}

export interface SectionMarker extends SectionSize {
  from: string;
  to: string;
  entryIds: string[];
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
 * List the messages that a section can start or end with. `visibleMessages` are
 * the ones a request really sends: the rest get no row and count no tokens, but
 * are replaced with the messages around them.
 */
export function buildSectionRows(
  entries: ProjectedSessionEntry[],
  visibleMessages: ReadonlySet<ContextMessage>,
): SectionRows {
  const rows: SectionRow[] = [];
  let tokensBeforeRows = 0;
  for (const { sourceEntry, messages } of entries) {
    const sent = messages.filter(
      (message) => message.role !== "system" && visibleMessages.has(message),
    );
    const tokens = sent.reduce((sum, item) => sum + estimateTokens(item), 0);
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
  return { rows, tokensBeforeRows };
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

export function sumTokens(rows: SectionRow[], range: SectionRange): number {
  return rows
    .slice(range.first, range.last + 1)
    .reduce((sum, row) => sum + row.tokens, 0);
}

function buildReplacementText(summary: string): string {
  return `${SUMMARY_NOTE}\n\n${summary.trim()}`;
}

/** Characters / 4 for both sizes, as Pi counts them. */
export function measureSection(
  rows: SectionRow[],
  range: SectionRange,
  summary: string,
): SectionSize {
  const kept = rows
    .slice(range.first, range.last + 1)
    .reduce((sum, row) => sum + row.keptTokens, 0);
  return {
    before: sumTokens(rows, range),
    after: kept + Math.ceil(buildReplacementText(summary).length / 4),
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

/**
 * Write the edits, but leave the conversation where it was. They count once the
 * session navigates to the returned entry, so a failure before that changes nothing.
 */
export function prepareSectionEdits(
  editor: SectionEditor,
  marker: SectionMarker,
  summary: string,
): string {
  const leafId = editor.getLeafId();
  const [first, ...others] = marker.entryIds;
  if (!leafId || !first) throw new Error("The section has nothing to replace.");
  try {
    editor.appendContextEdit(first, { content: buildReplacementText(summary) });
    for (const id of others) editor.appendContextEdit(id, null);
    return editor.appendCustomEntry(SECTION_MARKER_TYPE, marker);
  } finally {
    editor.branch(leafId);
  }
}
