import { describe, expect, it, vi } from "vitest";
import {
  summarizeSection,
  type ModelMessage,
  type ModelReply,
} from "../src/section-summary.js";

const SECTION = {
  firstMessage: "fix the failing test",
  lastMessage: "the test passes",
  messageBefore: "read the notes",
  messageAfter: "write the announcement",
};

function reply(text: string, overrides: Partial<ModelReply> = {}): ModelReply {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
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
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

const AGREED = "All values: right.\n\nAgreed";

const TOOL_CALL: Partial<ModelReply> = {
  content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }],
  stopReason: "toolUse",
};

/** Answers the requests in order, and keeps each one as its texts. */
function createModel(replies: ModelReply[]) {
  const requests: string[][] = [];
  const ask = vi.fn(async (thread: ModelMessage[]) => {
    requests.push(
      thread.map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join(""),
      ),
    );
    const next = replies.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  });
  return { ask, requests };
}

describe("section summary", () => {
  it("returns the first draft when the checker agrees", async () => {
    const { ask, requests } = createModel([
      reply("<summary>\nit works\n</summary>"),
      reply("No points.\n\nAgreed"),
    ]);

    const summary = await summarizeSection(SECTION, ask, () => {});

    expect(summary).toEqual({ text: "it works" });
    // The checker gets the draft in a conversation of its own.
    expect(requests[1]).toHaveLength(1);
    expect(requests[1][0]).toContain("it works");
  });

  it("names the section and its surroundings to both agents", async () => {
    const { ask, requests } = createModel([
      reply("<summary>it works</summary>"),
      reply(AGREED),
    ]);

    await summarizeSection(
      { ...SECTION, instructions: "keep the error text" },
      ask,
      () => {},
    );

    for (const [prompt] of requests) {
      for (const text of [...Object.values(SECTION), "keep the error text"]) {
        expect(prompt).toContain(text);
      }
    }
  });

  it("asks for the current state only when the section reaches the end", async () => {
    const replies = () => [reply("<summary>x</summary>"), reply(AGREED)];
    const middle = createModel(replies());
    const end = createModel(replies());

    await summarizeSection(SECTION, middle.ask, () => {});
    await summarizeSection(
      { ...SECTION, messageAfter: undefined },
      end.ask,
      () => {},
    );

    expect(middle.requests[0][0]).not.toContain("next step");
    expect(end.requests[0][0]).toContain("next step");
  });

  it("lets the two settle an objection, each in its own conversation", async () => {
    const { ask, requests } = createModel([
      reply("<summary>port 80</summary>"),
      reply('The result says "port 8080".\nNot agreed'),
      reply("Fixed the port.\n<summary>port 8080</summary>"),
      reply("**Agreed**"),
    ]);

    const summary = await summarizeSection(SECTION, ask, () => {});

    expect(summary).toEqual({ text: "port 8080" });
    // The writer sees its draft and the objection.
    expect(requests[2]).toHaveLength(3);
    expect(requests[2][2]).toContain('The result says "port 8080".');
    // The checker sees its objection, the answer and the new version.
    expect(requests[3]).toHaveLength(3);
    expect(requests[3][2]).toContain("Fixed the port.");
    expect(requests[3][2]).toContain("port 8080");
  });

  it("returns the open points when they do not agree in three checks", async () => {
    const { ask } = createModel([
      reply("<summary>one</summary>"),
      reply("first\nNot agreed"),
      reply("<summary>two</summary>"),
      reply("second\nNot agreed"),
      reply("<summary>three</summary>"),
      reply("third\nNot agreed"),
    ]);

    const summary = await summarizeSection(SECTION, ask, () => {});

    expect(summary).toEqual({
      text: "three",
      openPoints: "third\nNot agreed",
    });
  });

  it.each([
    ["has no tags", reply("it works"), "no text between"],
    ["is empty", reply("<summary> </summary>"), "no text between"],
    ["calls a tool", reply("", TOOL_CALL), "called a tool"],
    [
      "is cut off",
      reply("<summary>it wo", { stopReason: "length" }),
      "was cut off",
    ],
  ])("asks once more when a reply %s", async (_name, unusable, problem) => {
    const { ask, requests } = createModel([
      unusable,
      reply("<summary>it works</summary>"),
      reply(AGREED),
    ]);

    const summary = await summarizeSection(SECTION, ask, () => {});

    expect(summary).toEqual({ text: "it works" });
    // The unusable reply is described, but is not part of the conversation.
    expect(requests[1]).toHaveLength(1);
    expect(requests[1][0]).toContain(problem);
  });

  it("does not accept a first check that shows no work", async () => {
    const { ask, requests } = createModel([
      reply("<summary>it works</summary>"),
      reply("Agreed"),
      reply(AGREED),
    ]);

    await summarizeSection(SECTION, ask, () => {});

    expect(requests[2][0]).toContain("no list of what was compared");
  });

  it("keeps a checker's points in view when its verdict is missing", async () => {
    const points = "The rule: missing.\n\nNo other changes needed.";
    const { ask, requests } = createModel([
      reply("<summary>\ndraft\n</summary>"),
      reply(points),
      reply("The rule: missing.\n\nNot agreed"),
      reply("<summary>\nwith the rule\n</summary>"),
      reply("Agreed"),
    ]);

    const result = await summarizeSection(SECTION, ask, () => {});

    expect(result).toEqual({ text: "with the rule" });
    expect(requests[2]).toHaveLength(3);
    expect(requests[2][1]).toBe(points);
    expect(requests[2][2]).toContain("keep the points you had");
    // Only the usable reply stays in the conversation.
    expect(requests[4].join()).not.toContain("No other changes needed");
  });

  it("fails when the second reply cannot be used either", async () => {
    const { ask } = createModel([
      reply("<summary>it works</summary>"),
      reply("Looks fine."),
      reply("Looks fine."),
    ]);

    await expect(summarizeSection(SECTION, ask, () => {})).rejects.toThrow(
      "The checker's reply could not be used",
    );
  });

  it("repeats a failed request once, then reports the provider's error", async () => {
    const failed = reply("", {
      stopReason: "error",
      errorMessage: "overloaded",
    });
    const { ask, requests } = createModel([failed, failed]);

    await expect(summarizeSection(SECTION, ask, () => {})).rejects.toThrow(
      "overloaded",
    );
    expect(requests[1]).toEqual(requests[0]);
  });

  it("stops at once when a request throws", async () => {
    const ask = vi.fn(async () => {
      throw new Error("aborted");
    });

    await expect(summarizeSection(SECTION, ask, () => {})).rejects.toThrow(
      "aborted",
    );
    expect(ask).toHaveBeenCalledOnce();
  });
});
