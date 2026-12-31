import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { SectionRow } from "../src/section.js";
import {
  buildSectionConfirmation,
  formatTokens,
  SectionPicker,
} from "../src/section-picker.js";

const KEYS: Record<string, string> = {
  "tui.select.up": "\u001b[A",
  "tui.select.down": "\u001b[B",
  "tui.select.pageUp": "\u001b[5~",
  "tui.select.pageDown": "\u001b[6~",
  "tui.select.confirm": "\r",
  "tui.select.cancel": "\u001b",
};
const [UP, DOWN, PAGE_UP, , ENTER, ESCAPE] = Object.values(KEYS);
const TAB = "\t";
const HOME = "\u001b[H";
const END = "\u001b[F";

function row(
  role: SectionRow["role"],
  text: string,
  tokens: number,
): SectionRow {
  return { role, text, tokens, keptTokens: 0, replaceableEntryIds: [text] };
}

const CONVERSATION = [
  row("user", "one", 2_000),
  row("assistant", "one: reply", 10_000),
  row("user", "two", 500),
  row("assistant", "two: tools", 1_000),
  row("assistant", "two: reply", 500),
  row("user", "three", 7_000),
];

function createPicker(rows = CONVERSATION, terminalRows = 40) {
  const done = vi.fn();
  const picker = new SectionPicker(
    { requestRender: vi.fn(), terminal: { rows: terminalRows } } as any,
    {
      fg: (_color: string, text: string) => text,
      bold: (t: string) => t,
    } as any,
    { matches: (data: string, key: string) => KEYS[key] === data } as any,
    { rows, tokensBeforeRows: 0, scale: 1 },
    done,
  );
  return {
    done,
    press: (...keys: string[]) => {
      for (const key of keys) picker.handleInput(key);
    },
    render: (width = 60) => picker.render(width),
    list: (width = 60) =>
      picker
        .render(width)
        .slice(3, -4)
        .map((line) => line.trimEnd()),
  };
}

describe("section picker", () => {
  it("lists the user's messages with how full the context was", () => {
    const { list } = createPicker();

    expect(list()).toEqual(["      0  one", "    12k  two", "  > 14k  three"]);
  });

  it("counts the section on both sides of the marked message", () => {
    const { list, press } = createPicker();

    press(HOME, DOWN, ENTER, DOWN);
    expect(list()).toEqual(["    14k  one", " ┌•  2k  two", " └>  9k  three"]);

    press(UP, UP);
    expect(list()).toEqual([" ┌> 14k  one", " └•  2k  two", "     9k  three"]);
  });

  it("returns a section with the replies to its last message", () => {
    const { done, press } = createPicker();

    press(HOME, ENTER, DOWN, ENTER);

    expect(done).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ first: 0, end: 2, last: 4 }),
    );
  });

  it("returns a single message with its replies", () => {
    const { done, press } = createPicker();

    press(HOME, ENTER, ENTER);

    expect(done).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ first: 0, end: 0, last: 1 }),
    );
  });

  it("covers only the picked message when agent messages are listed", () => {
    const { done, press } = createPicker();

    press(TAB, HOME, DOWN, ENTER, DOWN, DOWN, ENTER);

    expect(done).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ first: 1, end: 3, last: 3 }),
    );
  });

  it("returns the same section from bottom to top as from top to bottom", () => {
    const down = createPicker();
    const up = createPicker();

    down.press(HOME, ENTER, DOWN, ENTER);
    up.press(HOME, DOWN, ENTER, UP, ENTER);

    expect(down.done).toHaveBeenCalledOnce();
    expect(up.done.mock.calls).toEqual(down.done.mock.calls);
  });

  it("includes the replies to the lower message when going up", () => {
    const { done, press } = createPicker();

    press(HOME, DOWN, ENTER, HOME, ENTER);

    expect(done).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ first: 0, end: 2, last: 4 }),
    );
  });

  describe("title", () => {
    // Four messages, of which the last has no reply yet.
    const rows = [
      ...CONVERSATION,
      row("assistant", "three: reply", 10),
      row("user", "four", 10),
    ];

    it.each([
      ["Compact a section: pick one end", []],
      ["Compact 1 message + agent responses", [HOME, ENTER]],
      ["Compact 1 message", [END, ENTER]],
      ["Compact 2 messages + agent responses", [HOME, DOWN, ENTER, DOWN]],
      ["Compact 2 messages + agent responses", [HOME, DOWN, ENTER, UP]],
      // Only the upper message has a response.
      ["Compact 2 messages + agent responses", [END, ENTER, UP]],
      ["Compact all messages", [HOME, ENTER, END]],
      ["Compact all messages", [END, ENTER, HOME]],
      ["Compact 1 message", [TAB, HOME, ENTER]],
      ["Compact 3 messages", [TAB, HOME, DOWN, ENTER, DOWN, DOWN]],
    ])("says %j", (title, keys) => {
      const { press, render } = createPicker(rows);

      press(...keys);

      expect(render(80)[1].trim()).toBe(title);
    });

    it("mentions no responses when no picked message has any", () => {
      const { press, render } = createPicker([
        ...CONVERSATION,
        row("user", "four", 10),
        row("user", "five", 10),
      ]);

      press(END, UP, UP, ENTER, DOWN);

      expect(render(80)[1].trim()).toBe("Compact 2 messages");
    });

    it("does not claim all of it when hidden agent messages come first", () => {
      const { press, render } = createPicker([
        row("assistant", "kept reply", 10),
        ...rows,
      ]);

      press(HOME, ENTER, END);

      expect(render(80)[1].trim()).toBe("Compact 4 messages + agent responses");
    });
  });

  it("keeps a picked agent message listed when the others are hidden", () => {
    const { list, press } = createPicker();

    press(TAB, HOME, DOWN, ENTER, TAB);

    expect(list().some((line) => line.includes("one: reply"))).toBe(true);
    expect(list().some((line) => line.includes("two: tools"))).toBe(false);
  });

  it("goes back to the start on the first escape and cancels on the second", () => {
    const { done, press, render } = createPicker();

    press(ENTER, ESCAPE);
    expect(done).not.toHaveBeenCalled();
    expect(render()[1]).toContain("pick one end");

    press(ESCAPE);
    expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("lists agent messages when there are no others", () => {
    const { list } = createPicker([row("assistant", "kept reply", 10)]);

    expect(list()[0]).toContain("kept reply");
  });

  it("scrolls to keep the cursor in view on a small terminal", () => {
    const rows = Array.from({ length: 50 }, (_, index) =>
      row("user", `message ${index}`, 100),
    );
    const { list, press } = createPicker(rows, 15);

    press(HOME, ...Array.from({ length: 20 }, () => DOWN));

    expect(list().length).toBeLessThan(15);
    expect(list().find((line) => line.includes(">"))).toContain("message 20");
  });

  describe("padding", () => {
    const wide = [
      row(
        "user",
        "日本語のメッセージがここに入ります。とても長い文章です。",
        5,
      ),
      row(
        "assistant",
        "👩‍👩‍👧‍👦 family 🗜️ emoji 🇨🇦 flag and a lot of other text",
        1_234_567,
      ),
      row(
        "user",
        "é combining e\u0301 and plain text that is far too long",
        950,
      ),
      row("user", "", 12_345),
    ];

    it.each([1, 5, 12, 20, 40, 60, 120])(
      "fits every line in %i columns",
      (width) => {
        const { press, render } = createPicker(wide);
        // Both steps, with and without agent messages.
        for (const keys of [[], [TAB], [HOME, ENTER], [DOWN, DOWN], [TAB]]) {
          press(...keys);
          for (const line of render(width)) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          }
        }
      },
    );

    it("starts the texts in the same column", () => {
      const { list, press } = createPicker();
      press(TAB);

      const columns = list(80).map((line) => line.search(/you |agent /));

      expect(columns[0]).toBeGreaterThan(0);
      expect(new Set(columns).size).toBe(1);
    });

    it("ends the token counts in the same column in both steps", () => {
      const { list, press } = createPicker();
      const getEnds = () =>
        list()
          .map((line) => /\d+k?(?= {2})/.exec(line))
          .flatMap((match) => (match ? [match.index + match[0].length] : []));

      expect(new Set(getEnds()).size).toBe(1);
      press(HOME, ENTER, DOWN);
      expect(getEnds()).toHaveLength(CONVERSATION.length / 2);
      expect(new Set(getEnds()).size).toBe(1);
    });
  });
});

describe("section labels", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1_000, "1k"],
    [1_250, "1.3k"],
    [9_949, "9.9k"],
    [9_950, "10k"],
    [21_400, "21k"],
    [999_499, "999k"],
    [999_500, "1M"],
    [1_250_000, "1.3M"],
  ])("formats %i tokens as %s", (tokens, label) => {
    expect(formatTokens(tokens)).toBe(label);
  });

  it("quotes ten words of each message and the sizes", () => {
    const text = buildSectionConfirmation(
      {
        from: "1 2 3 4 5 6 7 8 9 10 11 12",
        to: "short",
        description: "3 messages",
      },
      { before: 9_000, after: 1_000 },
    );

    expect(text).toContain('From: "1 2 3 4 5 6 7 8 9 10…"');
    expect(text).toContain('To:   "short"');
    expect(text).toContain("~9k → ~1k tokens (estimated)");
    expect(text).not.toContain("did not agree");
  });

  it("quotes a single message once", () => {
    const size = { before: 9_000, after: 1_000 };

    const text = buildSectionConfirmation(
      { from: "only this", description: "3 messages" },
      size,
    );

    expect(text).toContain('"only this"');
    expect(text).not.toMatch(/From:|To:/);
  });

  it("shows the open points, but not a wall of them", () => {
    const points = Array.from({ length: 40 }, (_, i) => `point ${i}`);

    const text = buildSectionConfirmation(
      { from: "a", to: "b", description: "3 messages" },
      { before: 9_000, after: 1_000 },
      points.join("\n"),
    );

    expect(text).toContain("did not agree");
    expect(text).toContain("point 0");
    expect(text).not.toContain("point 39");
  });
});
