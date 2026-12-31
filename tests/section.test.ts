import {
  estimateTokens,
  SessionManager,
  type ContextEvent,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  buildSectionRows,
  getLastRowOfPick,
  getReplacedEntryIds,
  getSectionEditor,
  getTokenScale,
  measureSection,
  buildSectionChange,
  writeSectionChanges,
  SECTION_MARKER_TYPE,
  sumTokens,
} from "../src/section.js";

type Message = Parameters<SessionManager["appendMessage"]>[0];

let clock = 0;

function user(text: string): Message {
  return { role: "user", content: text, timestamp: ++clock };
}

function assistant(text: string, tools: string[] = []): Message {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...tools.map((id) => ({
        type: "toolCall" as const,
        id,
        name: "read",
        arguments: { path: `${id}.txt` },
      })),
    ],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: tools.length > 0 ? "toolUse" : "stop",
    timestamp: ++clock,
  };
}

function toolResult(id: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ++clock,
  };
}

function bashCommand(output: string): Message {
  return {
    role: "bashExecution",
    command: "ls",
    output,
    exitCode: 0,
    cancelled: false,
    truncated: false,
    timestamp: ++clock,
  };
}

function createSession(messages: Message[]) {
  const session = SessionManager.inMemory("/workspace/test-project");
  const ids = messages.map((message) => session.appendMessage(message));
  return { session, ids };
}

function readRows(
  session: SessionManager,
  hidden: ContextEvent["messages"] = [],
) {
  const { entries, messages } = session.buildSessionProjection();
  return buildSectionRows(
    entries,
    new Set(messages.filter((message) => !hidden.includes(message))),
  );
}

function readContext(session: SessionManager): string[] {
  return session
    .buildSessionProjection()
    .messages.map((message) => JSON.stringify(message));
}

describe("section rows", () => {
  it("groups an agent message with its tool results", () => {
    const { session, ids } = createSession([
      user("first"),
      assistant("", ["a", "b"]),
      toolResult("a", "one"),
      toolResult("b", "two"),
      assistant("done"),
    ]);

    const { rows } = readRows(session);

    expect(rows.map((row) => row.role)).toEqual([
      "user",
      "assistant",
      "assistant",
    ]);
    expect(rows[1].replaceableEntryIds).toEqual(ids.slice(1, 4));
  });

  it("describes an agent message without text by its tool calls", () => {
    const { session } = createSession([user("first"), assistant("", ["a"])]);

    expect(readRows(session).rows[1].text).toBe('read {"path":"a.txt"}');
  });

  it("puts a message on one line without control characters", () => {
    const { session } = createSession([
      user("  one\n\ttwo\u001b[31m three\u0007 "),
    ]);

    expect(readRows(session).rows[0].text).toBe("one two three");
  });

  it("counts the tokens of everything the model sees", () => {
    const { session } = createSession([
      user("a question"),
      assistant("", ["a"]),
      toolResult("a", "x".repeat(400)),
    ]);

    const { rows, tokensBeforeRows } = readRows(session);

    const { messages } = session.buildSessionProjection();
    const expected = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
    expect(tokensBeforeRows + rows.reduce((sum, r) => sum + r.tokens, 0)).toBe(
      expected,
    );
  });

  it("makes the estimates add up to the context size when it is known", () => {
    const { session } = createSession([
      user("a question"),
      assistant("x".repeat(4_000)),
    ]);
    const { entries, messages } = session.buildSessionProjection();

    const scale = getTokenScale(messages, 5_000);

    const { rows } = buildSectionRows(entries, new Set(messages), scale);
    const total = rows.reduce((sum, r) => sum + r.tokens, 0);
    expect(Math.abs(total - 5_000)).toBeLessThan(5);
    for (const unknown of [null, undefined, 0]) {
      expect(getTokenScale(messages, unknown)).toBe(1);
    }
    expect(getTokenScale([], 5_000)).toBe(1);
  });

  it("starts after a compaction summary, which cannot be picked", () => {
    const { session, ids } = createSession([user("old"), user("kept")]);
    session.appendCompaction("a summary of what is old", ids[1], 100);

    const { rows, tokensBeforeRows } = readRows(session);

    expect(rows.map((row) => row.text)).toEqual(["kept"]);
    expect(tokensBeforeRows).toBeGreaterThan(0);
  });

  it("gives no row and no tokens to messages that are not sent, but replaces them", () => {
    const { session, ids } = createSession([
      user("first"),
      assistant("hidden"),
    ]);
    const [, hidden] = session.buildSessionProjection().messages;

    const { rows } = readRows(session, [hidden]);

    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toBe(estimateTokens(user("first")));
    expect(rows[0].replaceableEntryIds).toEqual(ids);
  });

  it("does not replace entries that Pi cannot edit", () => {
    const { session, ids } = createSession([
      user("first"),
      bashCommand("x".repeat(400)),
    ]);

    const [row] = readRows(session).rows;

    expect(row.replaceableEntryIds).toEqual([ids[0]]);
    expect(row.keptTokens).toBeGreaterThan(0);
    expect(row.keptTokens).toBeLessThan(row.tokens);
  });
});

describe("section ranges", () => {
  it("covers the unlisted rows up to the next listed one", () => {
    expect(getLastRowOfPick(0, [0, 3, 5], 8)).toBe(2);
  });

  it("covers the rest of the conversation from the last listed row", () => {
    expect(getLastRowOfPick(5, [0, 3, 5], 8)).toBe(7);
  });

  it("covers only the picked row when all rows are listed", () => {
    expect(getLastRowOfPick(1, [0, 1, 2], 3)).toBe(1);
  });

  it("counts what stays on both sides of the savings", () => {
    const { session } = createSession([
      user("x".repeat(4_000)),
      bashCommand("y".repeat(400)),
    ]);
    const source = readRows(session);
    const { rows } = source;
    const range = { first: 0, last: 0 };

    const short = measureSection(source, range, "short");

    expect(short.before).toBe(sumTokens(rows, range));
    expect(short.after).toBeGreaterThan(rows[0].keptTokens);
    expect(short.after).toBeLessThan(short.before);
  });
});

const writeSection = (
  editor: Parameters<typeof writeSectionChanges>[0],
  marker: Parameters<typeof buildSectionChange>[0],
  replacement: string,
) =>
  writeSectionChanges(editor, {
    changes: [buildSectionChange(marker, replacement)],
  });

describe("section edits", () => {
  function createEditableSession() {
    const { session, ids } = createSession([
      user("before"),
      assistant("before too"),
      user("section start"),
      assistant("", ["a"]),
      toolResult("a", "secret 80417"),
      assistant("section end"),
      user("after"),
      assistant("after too"),
    ]);
    const { rows } = readRows(session);
    const range = { first: 2, last: 4 };
    return {
      session,
      ids,
      marker: {
        from: "section start",
        to: "section end",
        entryIds: getReplacedEntryIds(rows, range),
        before: 100,
        after: 10,
      },
    };
  }

  it("changes nothing until the session navigates to the marker", () => {
    const { session, marker } = createEditableSession();
    const leafId = session.getLeafId();
    const context = readContext(session);

    writeSection(session, marker, "what happened");

    expect(session.getLeafId()).toBe(leafId);
    expect(readContext(session)).toEqual(context);
  });

  it("replaces the section with the summary and keeps the rest as it was", () => {
    const { session, marker } = createEditableSession();
    const context = readContext(session);

    session.branch(writeSection(session, marker, "what happened"));

    const edited = readContext(session);
    expect(edited).toHaveLength(5);
    expect([...edited.slice(0, 2), ...edited.slice(3)]).toEqual([
      ...context.slice(0, 2),
      ...context.slice(6),
    ]);
    expect(edited[2]).toContain("what happened");
    expect(edited.join()).not.toContain("80417");
  });

  it("keeps the original messages in the session", () => {
    const { session, ids, marker } = createEditableSession();

    session.branch(writeSection(session, marker, "what happened"));

    expect(JSON.stringify(session.getEntry(ids[4]))).toContain("80417");
    expect(session.getLeafEntry()).toMatchObject({
      type: "custom",
      customType: SECTION_MARKER_TYPE,
      data: marker,
    });
  });

  it("puts the summary in place of an agent message", () => {
    const { session, ids } = createSession([
      user("go"),
      assistant("", ["a"]),
      toolResult("a", "one"),
      assistant("", ["b"]),
      toolResult("b", "two"),
    ]);
    const marker = {
      from: "",
      to: "",
      entryIds: ids.slice(1, 3),
      before: 100,
      after: 10,
    };

    session.branch(writeSection(session, marker, "read a: one"));

    const { messages } = session.buildSessionProjection();
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "toolResult",
    ]);
  });

  it("compacts a section that holds an earlier summary", () => {
    const { session, marker } = createEditableSession();
    session.branch(writeSection(session, marker, "first summary"));
    const { rows } = readRows(session);
    const entryIds = getReplacedEntryIds(rows, {
      first: 0,
      last: rows.length - 1,
    });

    session.branch(
      writeSection(session, { ...marker, entryIds }, "second summary"),
    );

    const context = readContext(session);
    expect(context).toHaveLength(1);
    expect(context[0]).toContain("second summary");
  });

  it("goes back to where the conversation was when an edit fails", () => {
    const { session, marker } = createEditableSession();
    const leafId = session.getLeafId();

    expect(() =>
      writeSection(
        session,
        { ...marker, entryIds: [marker.entryIds[0], "missing"] },
        "what happened",
      ),
    ).toThrow("missing");

    expect(session.getLeafId()).toBe(leafId);
  });

  it("finds out whether the session manager can edit", () => {
    expect(getSectionEditor(SessionManager.inMemory())).toBeDefined();
    expect(getSectionEditor({ getLeafId: () => null })).toBeUndefined();
  });
});
