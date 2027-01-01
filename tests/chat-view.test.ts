import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatView, hideCompactedEntries } from "../src/chat-view.js";
import { SECTION_MARKER_TYPE, UNDO_MARKER_TYPE } from "../src/section.js";

const entry = (id: string, type = "message", more = {}) =>
  ({ id, type, parentId: null, timestamp: "", ...more }) as SessionEntry;
const section = (id: string, ...entryIds: string[]) =>
  entry(id, "custom", {
    customType: SECTION_MARKER_TYPE,
    data: { from: id, entryIds, before: 2, after: 1, summary: `of ${id}` },
  });
const undo = (id: string, markerId: string) =>
  entry(id, "custom", {
    customType: UNDO_MARKER_TYPE,
    data: { markerId, from: id, before: 1, after: 2 },
  });
const messages = (...ids: string[]) => ids.map((id) => entry(id));
const show = (entries: SessionEntry[]) =>
  hideCompactedEntries(entries).map(({ id }) => id);

describe("hideCompactedEntries", () => {
  it("keeps the latest compaction in full", () => {
    const entries = [...messages("a", "b"), section("S", "a", "b")];
    expect(hideCompactedEntries(entries)).toBe(entries);
    expect(hideCompactedEntries(messages("a"))).toHaveLength(1);
  });

  it("puts the marker of an older one in the place of its messages", () => {
    const entries = [
      ...messages("a", "b", "c", "d"),
      section("S", "b", "c"),
      ...messages("e", "f"),
      section("T", "e"),
      ...messages("g"),
    ];
    expect(show(entries)).toEqual(["a", "S", "d", "e", "f", "T", "g"]);
    expect(hideCompactedEntries(entries)[1]).toMatchObject({
      data: { isHidden: true, summary: "of S" },
    });
    // The session's own entry stays as it is.
    expect(entries[4]).not.toHaveProperty("data.isHidden");
  });

  it("treats sections that were compacted together as one compaction", () => {
    const entries = [
      ...messages("a", "b", "c"),
      section("S", "a"),
      section("T", "c"),
    ];
    expect(show(entries)).toEqual(["a", "b", "c", "S", "T"]);
    expect(show([...entries, ...messages("d"), section("U", "d")])).toEqual([
      "S",
      "b",
      "T",
      "d",
      "U",
    ]);
  });

  it("shows one line for a section that holds the summary of an earlier one", () => {
    const entries = [
      ...messages("a", "b"),
      section("S", "a", "b"),
      ...messages("c"),
      section("T", "a", "c"),
      ...messages("d"),
      section("U", "d"),
    ];
    expect(show(entries)).toEqual(["T", "d", "U"]);
    // Not the summary of S, with which it begins.
    expect(hideCompactedEntries(entries)[0]).toMatchObject({
      data: { from: "S", summary: "of T" },
    });
  });

  it("drops the line of a section in the middle of a later one", () => {
    const entries = [
      ...messages("a", "b", "c"),
      section("S", "b"),
      ...messages("d"),
      section("T", "a", "b", "c"),
      ...messages("e"),
      section("U", "e"),
    ];
    expect(show(entries)).toEqual(["T", "d", "e", "U"]);
  });

  it("hides what extensions noted in between, and keeps what the agent still has", () => {
    const entries = [
      entry("a"),
      entry("note", "custom", { customType: "other" }),
      entry("warm", "usage"),
      entry("bash"),
      entry("b"),
      section("S", "a", "b"),
      entry("later", "custom", { customType: "other" }),
      entry("c"),
      section("T", "c"),
    ];
    expect(show(entries)).toEqual(["S", "bash", "later", "c", "T"]);
  });

  it("shows the messages of an undone section, and those of the one before it", () => {
    const entries = [
      ...messages("a"),
      section("S", "a"),
      ...messages("b"),
      section("T", "b"),
    ];
    expect(show(entries)).toEqual(["S", "b", "T"]);
    expect(show([...entries, undo("x", "T")])).toEqual([
      "a",
      "S",
      "b",
      "T",
      "x",
    ]);
  });

  it("leaves a marker alone when a full compaction took the messages", () => {
    const entries = [section("S", "gone"), entry("b"), section("T", "b")];
    expect(show(entries)).toEqual(["S", "b", "T"]);
  });
});

describe("createChatView", () => {
  const older = [entry("a"), section("S", "a"), entry("b")];
  const newer = [...older, section("T", "b")];
  let prototype: { renderSessionEntries?: (entries: SessionEntry[]) => void };
  let drawn: string[][];
  const original = (entries: SessionEntry[]) =>
    void drawn.push(entries?.map(({ id }) => id) ?? ["undefined"]);
  const createMode = (entries: SessionEntry[]) => {
    const mode = Object.assign(Object.create(prototype), {
      entries,
      streamingComponent: undefined as unknown,
      sessionManager: { buildContextEntries: () => mode.entries },
      rebuildChatFromMessages: vi.fn(() =>
        mode.renderSessionEntries(mode.entries),
      ),
    });
    return mode;
  };

  beforeEach(() => {
    drawn = [];
    prototype = { renderSessionEntries: original };
  });
  afterEach(() => createChatView(prototype).setHidesCompacted(true));

  it("shows the chat anew only when other messages are to be hidden", () => {
    const view = createChatView(prototype);
    expect(view.refresh()).toBe(false);
    const mode = createMode(older);
    mode.renderSessionEntries(mode.entries);
    expect(view.refresh()).toBe(false);
    mode.entries = newer;
    mode.streamingComponent = {};
    expect(view.refresh()).toBe(false);
    mode.streamingComponent = undefined;
    expect(view.refresh()).toBe(true);
    expect(view.refresh()).toBe(false);
    expect(drawn).toEqual([
      ["a", "S", "b"],
      ["S", "b", "T"],
    ]);
  });

  it("switches between both views, and remembers the setting for a reload", () => {
    const view = createChatView(prototype);
    const mode = createMode(newer);
    mode.renderSessionEntries(newer);
    view.setHidesCompacted(false);
    view.remove();
    expect(prototype.renderSessionEntries).toBe(original);

    const next = createChatView(prototype);
    mode.renderSessionEntries(newer);
    next.setHidesCompacted(true);
    expect(drawn).toEqual([
      ["S", "b", "T"],
      ["a", "S", "b", "T"],
      ["a", "S", "b", "T"],
      ["S", "b", "T"],
    ]);
  });

  it("leaves a newer instance in place", () => {
    const old = createChatView(prototype);
    const next = createChatView(prototype);
    const latest = prototype.renderSessionEntries;
    old.remove();
    expect(prototype.renderSessionEntries).toBe(latest);
    next.remove();
    expect(prototype).toEqual({ renderSessionEntries: original });
  });

  it("shows everything if it cannot tell what to hide, or Pi has changed", () => {
    createChatView(prototype);
    const broken = [entry("a"), section("S"), entry("b"), section("T", "b")];
    (broken[1] as { data: unknown }).data = { from: "S" };
    createMode(broken).renderSessionEntries(broken);
    expect(drawn).toEqual([["a", "S", "b", "T"]]);
    createMode([]).renderSessionEntries(undefined as never);
    expect(drawn.at(-1)).toEqual(["undefined"]);

    const frozen = Object.freeze({ renderSessionEntries: original });
    createChatView(frozen).remove();
    const view = createChatView({});
    view.setHidesCompacted(true);
    expect(view.refresh()).toBe(false);
  });

  it("finds the method in this version of Pi", async () => {
    const { InteractiveMode } = await import("@earendil-works/pi-coding-agent");
    const pi = InteractiveMode.prototype as unknown as typeof prototype;
    const native = pi.renderSessionEntries;
    expect(native).toBeTypeOf("function");
    const view = createChatView();
    expect(pi.renderSessionEntries).not.toBe(native);
    view.remove();
    expect(pi.renderSessionEntries).toBe(native);
  });
});
