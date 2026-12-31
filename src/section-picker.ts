import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import {
  getLastRowOfPick,
  sumTokens,
  type SectionPick,
  type SectionRows,
  type SectionSize,
} from "./section.js";

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Tui = Parameters<CustomFactory>[0];
type Theme = Parameters<CustomFactory>[1];
type Keybindings = Parameters<CustomFactory>[2];

/** Lines around the list: borders, title, blank lines, position and keys. */
const LINES_AROUND_LIST = 8;
const MIN_LISTED_ROWS = 3;
const MAX_LISTED_ROWS = 25;
const PREVIEW_WORDS = 10;
const MAX_OPEN_POINT_LINES = 12;

export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  const [value, unit] =
    tokens < 999_500 ? [tokens / 1_000, "k"] : [tokens / 1_000_000, "M"];
  const rounded = value < 9.95 ? value.toFixed(1) : value.toFixed(0);
  return `${rounded.replace(/\.0$/, "")}${unit}`;
}

export function previewWords(text: string): string {
  const words = text.split(" ");
  return words.length > PREVIEW_WORDS
    ? `${words.slice(0, PREVIEW_WORDS).join(" ")}…`
    : text;
}

export function describeSavings({ before, after }: SectionSize): string {
  return `~${formatTokens(before)} → ~${formatTokens(after)} tokens (saves ~${formatTokens(before - after)})`;
}

export function buildSectionConfirmation(
  { from, to, hasReplies }: { from: string; to: string; hasReplies: boolean },
  size: SectionSize,
  openPoints?: string,
): string {
  const lines = openPoints?.split("\n") ?? [];
  return [
    "Compact this section?",
    "",
    `From: "${previewWords(from)}"`,
    `To:   "${previewWords(to)}"${hasReplies ? " and its replies" : ""}`,
    "",
    describeSavings(size),
    ...(lines.length > 0
      ? [
          "",
          "The writer and the checker did not agree. The checker's last points:",
          "",
          ...lines.slice(0, MAX_OPEN_POINT_LINES),
          ...(lines.length > MAX_OPEN_POINT_LINES ? ["…"] : []),
        ]
      : []),
  ].join("\n");
}

/** A flat list of the conversation, to pick the first and then the last message. */
export class SectionPicker implements Component {
  private showsAgentMessages = false;
  private first: number | undefined;
  /** A row index, not a position in the list. */
  private cursor: number;
  /** How full the context is at the start of each row. */
  private readonly tokensAtRow: number[] = [];

  constructor(
    private readonly tui: Tui,
    private readonly theme: Theme,
    private readonly keybindings: Keybindings,
    private readonly source: SectionRows,
    private readonly done: (pick: SectionPick | undefined) => void,
  ) {
    let tokens = source.tokensBeforeRows;
    for (const row of source.rows) {
      this.tokensAtRow.push(tokens);
      tokens += row.tokens;
    }
    // A compacted conversation can start with agent messages only.
    this.showsAgentMessages = !source.rows.some((row) => row.role === "user");
    this.cursor = this.getListedRows().at(-1) ?? 0;
  }

  private getListedRows(): number[] {
    return this.source.rows.flatMap((row, index) =>
      row.role === "user" || this.showsAgentMessages || index === this.first
        ? [index]
        : [],
    );
  }

  private getPickTo(row: number): SectionPick {
    return {
      end: row,
      first: this.first ?? row,
      last: getLastRowOfPick(
        row,
        this.getListedRows(),
        this.source.rows.length,
      ),
    };
  }

  private moveCursor(steps: number): void {
    const choices = this.getListedRows().filter(
      (row) => row >= (this.first ?? 0),
    );
    const position = choices.indexOf(this.cursor) + steps;
    this.cursor =
      choices[Math.max(0, Math.min(choices.length - 1, position))] ??
      this.cursor;
  }

  private toggleAgentMessages(): void {
    this.showsAgentMessages = !this.showsAgentMessages;
    const listed = this.getListedRows();
    if (listed.length === 0) {
      this.showsAgentMessages = true;
      return;
    }
    // A hidden message is covered by the listed one above it.
    this.cursor =
      listed.filter((row) => row <= this.cursor).at(-1) ?? listed[0] ?? 0;
  }

  handleInput(data: string): void {
    const { keybindings } = this;
    if (keybindings.matches(data, "tui.select.cancel")) {
      if (this.first === undefined) {
        this.done(undefined);
        return;
      }
      this.cursor = this.first;
      this.first = undefined;
      if (!this.getListedRows().includes(this.cursor)) {
        this.showsAgentMessages = true;
      }
    } else if (keybindings.matches(data, "tui.select.confirm")) {
      if (this.first !== undefined) {
        this.done(this.getPickTo(this.cursor));
        return;
      }
      this.first = this.cursor;
    } else if (keybindings.matches(data, "tui.select.up")) {
      this.moveCursor(-1);
    } else if (keybindings.matches(data, "tui.select.down")) {
      this.moveCursor(1);
    } else if (keybindings.matches(data, "tui.select.pageUp")) {
      this.moveCursor(-this.getListHeight());
    } else if (keybindings.matches(data, "tui.select.pageDown")) {
      this.moveCursor(this.getListHeight());
    } else if (matchesKey(data, "home")) {
      this.moveCursor(-this.source.rows.length);
    } else if (matchesKey(data, "end")) {
      this.moveCursor(this.source.rows.length);
    } else if (matchesKey(data, "tab")) {
      this.toggleAgentMessages();
    } else {
      return;
    }
    this.tui.requestRender();
  }

  private getListHeight(): number {
    const available = (this.tui.terminal?.rows ?? 24) - LINES_AROUND_LIST;
    return Math.max(MIN_LISTED_ROWS, Math.min(MAX_LISTED_ROWS, available));
  }

  private getTokenLabel(row: number): string {
    if (this.first === undefined) return formatTokens(this.tokensAtRow[row]);
    if (row < this.first) return "";
    return formatTokens(sumTokens(this.source.rows, this.getPickTo(row)));
  }

  private getSectionLine(row: number): string {
    const { first, cursor } = this;
    if (first === undefined || row < first || row > cursor) return " ";
    if (first === cursor) return "─";
    if (row === first) return "┌";
    return row === cursor ? "└" : "│";
  }

  render(width: number): string[] {
    const { theme, first, cursor } = this;
    const listed = this.getListedRows();
    const labels = new Map(listed.map((row) => [row, this.getTokenLabel(row)]));
    const labelWidth = Math.max(...[...labels.values()].map(visibleWidth), 1);
    const height = this.getListHeight();
    const position = listed.indexOf(cursor);
    const start = Math.max(
      0,
      Math.min(position - Math.floor(height / 2), listed.length - height),
    );

    const lines = listed.slice(start, start + height).map((row) => {
      const { role, text } = this.source.rows[row];
      const label = labels.get(row) ?? "";
      const padding = " ".repeat(labelWidth - visibleWidth(label));
      const pointer = row === cursor ? ">" : " ";
      // Tell the roles apart only when both are listed.
      const who = !this.showsAgentMessages
        ? ""
        : role === "user"
          ? "you    "
          : "agent  ";
      const line = truncateToWidth(
        ` ${this.getSectionLine(row)}${pointer} ${padding}${label}  ${who}${text}`,
        width,
        "…",
      );
      if (row === cursor) return theme.fg("accent", line);
      const outside = first !== undefined && (row < first || row > cursor);
      return theme.fg(outside || role === "assistant" ? "muted" : "text", line);
    });

    const cancel = first === undefined ? "cancel" : "back";
    const agentMessages = this.showsAgentMessages ? "hide" : "show";
    const border = theme.fg("border", "─".repeat(Math.max(0, width)));
    return [
      border,
      truncateToWidth(
        theme.fg(
          "accent",
          theme.bold(first === undefined ? " Compact from:" : " Compact to:"),
        ),
        width,
      ),
      "",
      ...lines,
      "",
      truncateToWidth(
        theme.fg("muted", ` ${position + 1} of ${listed.length}`),
        width,
      ),
      truncateToWidth(
        theme.fg(
          "dim",
          ` Enter select · Tab ${agentMessages} agent messages · Esc ${cancel}`,
        ),
        width,
      ),
      border,
    ];
  }

  invalidate(): void {}
}
