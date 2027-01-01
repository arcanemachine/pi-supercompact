import {
  convertToLlm,
  initTheme,
  InteractiveMode,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Loader } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import { SectionPicker } from "../src/section-picker.js";

const HOME = "\u001b[H";
const END = "\u001b[F";
const DOWN = "\u001b[B";
const ENTER = "\r";
const ESCAPE = "\u001b";
const KEYS: Record<string, string> = {
  "tui.select.down": DOWN,
  "tui.select.confirm": ENTER,
  "tui.select.cancel": ESCAPE,
};
const WRITTEN = "<summary>\nthe secret is 80417\n</summary>";
const AGREED = "All values: right.\n\nAgreed";
const OBJECTED = "The cause: missing.\n\nNot agreed";
/** The writer and the checker use up their rounds. */
const NEVER_AGREED = [1, 2, 3].flatMap(() => [WRITTEN, OBJECTED]);
const REVIEW = { "pi-supercompact": { reviewSections: true } };
const APPLIED = "Compaction complete. The agent now sees the summary.";

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 1,
  cacheWrite: 0,
  totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-completions" as const,
    provider: "test",
    model: "test",
    usage: USAGE,
    stopReason: "stop" as const,
    timestamp: 0,
  };
}

let disposeWidget = () => {};

/** A session with three requests, and the extension with a user at the keyboard. */
const PLAN = "After the release.";

function createHarness(
  options: {
    /** For the picker. By default, the second request is picked. */
    keys?: string[];
    replies?: string[];
    choices?: string[];
    mode?: string;
    idle?: () => boolean;
    /** Runs while a side conversation waits for its reply. */
    onRequest?: (harness: {
      emit: (name: string, event?: any) => any;
      run: (args?: string) => Promise<void>;
    }) => void | Promise<void>;
    provider?: string;
    contextTokens?: number | null;
    settings?: Record<string, unknown>;
    activeTools?: string[];
    /** Adds messages before the three requests. */
    prepareSession?: (session: SessionManager) => void;
    navigationCancelled?: boolean;
    flags?: Record<string, boolean>;
    /** Starts with an empty session. */
    isNew?: boolean;
    /** Makes the first and the third answer long enough to be compacted. */
    padding?: string;
  } = {},
) {
  const session = SessionManager.inMemory("/workspace/test-project");
  options.prepareSession?.(session);
  for (const [question, answer] of [
    ["first request", `first answer${options.padding ?? ""}`],
    ["second request", `second answer: 80417 ${"details ".repeat(200)}`],
    ["third request", `third answer${options.padding ?? ""}`],
  ].slice(options.isNew ? 3 : 0)) {
    session.appendMessage({ role: "user", content: question, timestamp: 0 });
    session.appendMessage(assistant(answer));
  }

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  let command: any;
  let sectionTool: any;
  let renderMarker: any;
  let widget: any;
  disposeWidget = () => widget?.dispose?.();
  const appendUsage = vi.fn();
  const sendMessage = vi.fn((message: any, _options?: any) => {
    if (!/:(section-|permission)/.test(message.customType)) return;
    session.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
  });
  extension({
    on: (name: string, handler: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (_name: string, value: any) => (command = value),
    registerFlag: () => {},
    registerTool: (tool: any) => {
      if (tool.name === "supercompact_section") sectionTool = tool;
    },
    registerEntryRenderer: (type: string, renderer: any) => {
      if (type === "pi-supercompact:section") renderMarker = renderer;
    },
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    getFlag: (name: string) => options.flags?.[name],
    getThinkingLevel: () => "off",
    sendMessage,
    appendEntry: () => {},
    getActiveTools: () =>
      options.activeTools ?? [
        "supercompact_section",
        "record_supercompact_decision",
      ],
    appendUsage,
  } as unknown as ExtensionAPI);

  vi.mocked(SettingsManager.create).mockImplementation(() =>
    SettingsManager.inMemory(options.settings as any),
  );
  const emit = (name: string, event: any = {}) =>
    (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  const replies = [...(options.replies ?? [WRITTEN, AGREED])];
  const keys = [...(options.keys ?? [HOME, DOWN, ENTER, ENTER])];
  const requests: any[] = [];
  const callSectionTool = (
    sections?: any[],
    callId = "call",
    compactNext: string | undefined = PLAN,
  ) =>
    sectionTool.execute(
      callId,
      sections ? { sections, compactNext } : {},
      undefined,
      undefined,
      ctx,
    );
  const choices = [...(options.choices ?? ["Yes"])];
  const ctx: any = {
    mode: options.mode ?? "tui",
    hasUI: true,
    cwd: "/workspace/test-project",
    model: { provider: options.provider ?? "test", id: "test" },
    getContextUsage: () => ({ tokens: options.contextTokens ?? null }),
    abort: vi.fn(),
    sessionManager: session,
    isIdle: options.idle ?? (() => true),
    isProjectTrusted: () => false,
    modelRegistry: {
      streamSimple: vi.fn((_model, context, requestOptions) => {
        requests.push({ context, options: requestOptions });
        return {
          result: async () => {
            await options.onRequest?.({ emit, run });
            return assistant(replies.shift() ?? "");
          },
        };
      }),
    },
    navigateTree: vi.fn(async (id: string) => {
      if (!options.navigationCancelled) session.branch(id);
      return { cancelled: options.navigationCancelled ?? false };
    }),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn((_key: string, content: any) => {
        widget?.dispose?.();
        widget =
          typeof content === "function"
            ? content(
                { requestRender: () => {} },
                { fg: (_: string, t: string) => t },
              )
            : content && { render: () => content };
      }),
      setWorkingMessage: vi.fn(),
      select: vi.fn(async (..._args: any[]) => choices.shift()),
      editor: vi.fn(async (_title: string, text: string) => text),
      custom: vi.fn(
        (factory: any) =>
          new Promise((done) => {
            const component = factory(
              { requestRender: () => {}, terminal: { rows: 40 } },
              { fg: (_: string, t: string) => t, bold: (t: string) => t },
              { matches: (data: string, key: string) => KEYS[key] === data },
              (value: unknown) => {
                component?.dispose?.();
                done(value);
              },
            );
            if (component instanceof SectionPicker) {
              for (const key of keys) {
                component.handleInput(key);
              }
            }
          }),
      ),
    },
  };
  const run = (args = "section") => command.handler(args, ctx) as Promise<void>;
  /** Pick a section, and wait until the side conversations are done. */
  const summarize = async (args?: string) => {
    await run(args);
    await new Promise((done) => setTimeout(done));
  };
  emit("session_start", { reason: "startup" });
  ctx.ui.setStatus.mockClear();
  return {
    ctx,
    session,
    requests,
    /** Can be changed between two sections. */
    keys,
    callSectionTool,
    appendUsage,
    sendMessage,
    /** The agent calls the tool, and the session records that. */
    pickAsAgent: async (from: number, to: number, instructions?: string) => {
      const result = await callSectionTool([{ from, to, instructions }]);
      session.appendMessage(assistant("I picked a part."));
      return result.content[0].text as string;
    },
    /** What the model gets with its next request. */
    readSentContext: () => {
      const { messages } = session.buildSessionProjection();
      return JSON.stringify(
        emit("context", { messages }).find(Boolean)?.messages ?? messages,
      );
    },
    emit,
    run,
    summarize,
    /** What stands above the input, if anything. */
    readWidget: (): string | undefined =>
      widget
        ?.render(200)
        .map((line: string) => line.trim())
        .join("\n"),
    /** The agent finishes one step. Its proposals are saved like Pi does it. */
    endTurn: async (event: Record<string, unknown> = {}) => {
      const [result] = emit("turn_end", {
        outcome: "completed",
        toolResults: [{}],
        entries: [],
        ...event,
      }).filter(Boolean);
      for (const draft of result?.entries ?? []) {
        if (draft.type === "context_edit") {
          session.appendContextEdit(draft.targetId, draft.replacement);
        } else if (draft.type === "custom_message") {
          session.appendCustomMessageEntry(
            draft.customType,
            draft.content,
            draft.display,
            draft.details,
          );
        } else session.appendCustomEntry(draft.customType, draft.data);
      }
      await new Promise((done) => setTimeout(done, 5));
      return result;
    },
    /** The agent finishes its turn. */
    settle: async () => {
      emit("agent_settled");
      await new Promise((done) => setTimeout(done, 5));
    },
    renderMarker: (data: unknown, expanded = false) =>
      renderMarker(
        { data },
        { expanded, keyHint: (_key: string, text: string) => `ctrl+o ${text}` },
        {
          fg: (_: string, t: string) => t,
          bg: (_: string, t: string) => t,
          bold: (t: string) => t,
        },
      )
        .render(80)
        .join("\n"),
    readContext: () =>
      JSON.stringify(session.buildSessionProjection().messages),
  };
}

describe("section command", () => {
  // A spinner would go on after a test that ends while the section waits.
  afterEach(() => disposeWidget());

  beforeAll(() => {
    initTheme();
    // Session events read the settings, which must not be the developer's own.
    vi.spyOn(SettingsManager, "create").mockImplementation(() =>
      SettingsManager.inMemory(),
    );
  });

  it("shows one line in the chat for a section once it is applied", async () => {
    const prototype = InteractiveMode.prototype as any;
    const native = prototype.renderSessionEntries;
    const draw = vi.fn((_entries: any[]) => {});
    prototype.renderSessionEntries = draw;
    try {
      let isIdle = true;
      const harness = createHarness({
        idle: () => isIdle,
        padding: " details".repeat(200),
        replies: [1, 2, 3].flatMap(() => [WRITTEN, AGREED]),
      });
      const { ctx, session, emit } = harness;
      const ui = { isFollowingOutput: true };
      const mode = Object.create(prototype, {
        ui: { value: ui },
        sessionManager: { value: session },
        rebuildChatFromMessages: {
          value: () => mode.renderSessionEntries(session.buildContextEntries()),
        },
      });
      const shown = () => JSON.stringify(draw.mock.lastCall?.[0]);
      mode.rebuildChatFromMessages();
      // While the user has scrolled up, nothing collapses.
      ui.isFollowingOutput = false;
      ctx.navigateTree.mockImplementationOnce(async (id: string) => {
        session.branch(id);
        mode.rebuildChatFromMessages();
        return { cancelled: false };
      });
      await harness.summarize();
      emit("turn_start");
      expect(shown()).toContain('"content":"second request"');
      ui.isFollowingOutput = true;
      ctx.ui.notify.mockClear();
      emit("turn_start");
      expect(draw).toHaveBeenCalledTimes(3);
      expect(shown()).not.toContain('"content":"second request"');
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      draw.mockClear();

      harness.keys.splice(0, Infinity, HOME, ENTER, ENTER);
      await harness.run();
      isIdle = false;
      await new Promise((done) => setTimeout(done, 5));
      await harness.endTurn();
      expect(draw).not.toHaveBeenCalled();
      ctx.ui.notify.mockClear();
      emit("turn_start");
      expect(draw).toHaveBeenCalledTimes(1);
      expect(shown()).not.toContain('"content":"first request"');
      // Showing the chat anew has removed it.
      expect(ctx.ui.notify).toHaveBeenCalledWith(APPLIED, "info");
      emit("turn_start");
      expect(draw).toHaveBeenCalledTimes(1);

      // After the last step of a run, Pi comes first.
      harness.keys.splice(0, Infinity, HOME, DOWN, DOWN, ENTER, ENTER);
      isIdle = true;
      await harness.run();
      isIdle = false;
      await new Promise((done) => setTimeout(done, 5));
      await harness.endTurn();
      emit("agent_settled");
      expect(draw).toHaveBeenCalledTimes(1);
      await new Promise((done) => setTimeout(done, 5));
      expect(draw).toHaveBeenCalledTimes(2);

      emit("session_shutdown");
      expect(prototype.renderSessionEntries).toBe(draw);

      createHarness({
        settings: { "pi-supercompact": { hideCompacted: false } },
      });
      mode.rebuildChatFromMessages();
      expect(shown()).toContain('"content":"second request"');
    } finally {
      // The setting outlives an instance, so back to the default.
      createHarness();
      prototype.renderSessionEntries = native;
    }
  });

  it("shows a hidden section as one line, which opens to its summary", () => {
    const { renderMarker } = createHarness();
    const marker = {
      from: "first ".repeat(40),
      to: "last",
      entryIds: ["a"],
      before: 1000,
      after: 100,
      summary: "the secret is 80417",
      isHidden: true,
    };
    const line = stripVTControlCharacters(renderMarker(marker));
    expect(line).toMatch(
      /^ \[section compacted\] "first .*…" to "last" ctrl\+o to read it$/,
    );
    expect(line.length).toBeLessThanOrEqual(80);
    expect(renderMarker(marker, true)).toContain("the secret is 80417");
  });

  it("replaces the picked section with the summary", async () => {
    const harness = createHarness();

    await harness.summarize();

    const context = harness.readContext();
    expect(context).toContain("the secret is 80417");
    expect(context).not.toContain("second answer");
    for (const kept of ["first request", "first answer", "third request"]) {
      expect(context).toContain(kept);
    }
  });

  it("sends the conversation with the session's own ID, and records the usage", async () => {
    const harness = createHarness();

    await harness.summarize("section keep the secret");

    expect(harness.requests).toHaveLength(2);
    for (const { context, options } of harness.requests) {
      expect(options.sessionId).toBe(harness.session.getSessionId());
      // The six messages of the conversation, and the prompt.
      expect(context.messages).toHaveLength(7);
      expect(JSON.stringify(context.messages[6])).toContain("keep the secret");
    }
    expect(harness.appendUsage).toHaveBeenCalledTimes(2);
    expect(harness.appendUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "supercompact-section", usage: USAGE }),
    );
  });

  describe("prompt cache", () => {
    const readTexts = (messages: any[]) =>
      messages.map(({ content }) =>
        typeof content === "string" ? content : content[0].text,
      );
    /** What the model got, and then its answer. */
    const sendRequest = (
      harness: ReturnType<typeof createHarness>,
      messages: any[],
    ) => {
      harness.emit("context_with_system", { messages });
      harness.session.appendMessage(assistant("latest answer"));
    };

    it("continues from what was sent, not from what the session holds", async () => {
      const harness = createHarness();
      const { messages } = harness.session.buildSessionProjection();
      sendRequest(harness, [
        { ...messages[0], content: "changed" },
        messages[1],
      ]);

      await harness.summarize();

      expect(
        readTexts(harness.requests[0].context.messages).slice(0, -1),
      ).toEqual(["changed", "first answer", "latest answer"]);
    });

    it("uses the system prompt that another extension forces", async () => {
      const harness = createHarness();
      const system = {
        role: "system",
        content: "base prompt",
        toolsAdded: [{ name: "read", description: "", parameters: {} }],
        timestamp: 0,
      };
      const systemPromptOptions: Record<string, unknown> = {};
      harness.emit("before_agent_start", { systemPromptOptions });
      // By an extension that is loaded later.
      systemPromptOptions.forceSystemPrompt = "forced prompt";
      sendRequest(harness, [system]);

      await harness.summarize();

      const { messages } = harness.requests[0].context;
      expect(messages[0]).toEqual({ ...system, content: "forced prompt" });
      expect(readTexts(messages)).not.toContain("base prompt");
    });

    it("leaves other system messages as they were sent", async () => {
      const harness = createHarness();
      const forced = { forceSystemPrompt: "of an earlier run" };
      harness.emit("before_agent_start", { systemPromptOptions: forced });
      await harness.settle();
      const system = ["changed prompt", "added later"].map((content) => ({
        role: "system",
        content,
        timestamp: 0,
      }));
      sendRequest(harness, system);

      await harness.summarize();

      const { messages } = harness.requests[0].context;
      expect(messages.slice(0, 2)).toEqual(system);
    });

    it.each([
      [
        "an edit",
        (harness: ReturnType<typeof createHarness>) => {
          const [first] = harness.session.getEntries();
          harness.session.appendContextEdit(first.id, { content: "edited" });
        },
      ],
      [
        "/tree",
        (harness: ReturnType<typeof createHarness>) =>
          harness.session.branch(harness.session.getEntries()[5].id),
      ],
      [
        "a new session",
        (harness: ReturnType<typeof createHarness>) =>
          harness.emit("session_start", { reason: "resume" }),
      ],
    ])("reads the session again after %s", async (_name, change) => {
      const harness = createHarness();
      harness.session.appendCustomMessageEntry("x:trigger", "", false);
      sendRequest(harness, [{ role: "user", content: "old", timestamp: 0 }]);
      change(harness);

      await harness.summarize();

      const texts = readTexts(harness.requests[0].context.messages);
      expect(texts).not.toContain("old");
      expect(texts).toContain("second request");
      expect(texts).not.toContain("");
    });
  });

  it("asks nothing when the writer and the checker agree", async () => {
    const harness = createHarness();

    await harness.summarize();

    expect(harness.ctx.ui.select).not.toHaveBeenCalled();
    expect(harness.ctx.ui.custom).toHaveBeenCalledOnce();
  });

  it.each([
    ["the setting asks for it", { settings: REVIEW }, "summary is ready"],
    ["they do not agree", { replies: NEVER_AGREED }, "did not agree"],
  ])("asks before it applies when %s", async (_name, options, message) => {
    const harness = createHarness(options);
    const context = harness.readContext();

    await harness.summarize();

    expect(harness.readContext()).toBe(context);
    expect(harness.ctx.ui.select).not.toHaveBeenCalled();
    expect(harness.readWidget()).toContain("run /supercompact section");
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining(message),
      "info",
    );
    await harness.run("status");
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Running now: A summary waits for you"),
      "info",
    );

    await harness.run();

    expect(harness.ctx.ui.select).toHaveBeenCalledOnce();
    const [title] = harness.ctx.ui.select.mock.calls[0];
    expect(title).toContain('"second request"');
    expect(title).toMatch(/~\d+ → ~\d+ tokens/);
    expect(harness.readContext()).toContain("the secret is 80417");
    expect(harness.readWidget()).toBeUndefined();
  });

  it("asks when the settings are invalid", async () => {
    const harness = createHarness({
      settings: { "pi-supercompact": { reviewSections: "yes" } },
    });
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("reviewSections must be true or false"),
      "warning",
    );

    await harness.summarize();

    expect(harness.readWidget()).toContain("run /supercompact section");
  });

  it("quotes both ends of a longer section, also when their texts are the same", async () => {
    const harness = createHarness({
      keys: [HOME, ENTER, DOWN, ENTER],
      settings: REVIEW,
    });
    const [first] = harness.session.getEntries();
    harness.session.appendContextEdit(first.id, { content: "second request" });

    await harness.summarize();
    await harness.run();

    const [title] = harness.ctx.ui.select.mock.calls[0];
    expect(title).toContain('From: "second request"');
    expect(title).toContain('To:   "second request"');
  });

  it.each([
    ["one end for a single message", [HOME, DOWN, ENTER, ENTER], undefined],
    ["both ends otherwise", [HOME, DOWN, ENTER, DOWN, ENTER], "third request"],
  ])("records %s", async (_name, keys, to) => {
    const harness = createHarness({ keys });

    await harness.summarize();

    const marker = harness.session.getLeafEntry() as any;
    expect(marker.data.from).toBe("second request");
    expect(marker.data.to).toBe(to);
  });

  it("tells the agent where the originals are in a saved session", async () => {
    const harness = createHarness();
    const originals = harness.session.getBranch().slice(2, 4);
    vi.spyOn(harness.session, "getSessionFile").mockReturnValue("/x.jsonl");

    await harness.summarize();

    const context = harness.readContext();
    expect(context).toContain("$PI_SESSION_FILE");
    for (const { id } of originals) expect(context).toContain(id);
  });

  it("does not mention a session file when there is none", async () => {
    const harness = createHarness();

    await harness.summarize();

    expect(harness.readContext()).not.toContain("$PI_SESSION_FILE");
  });

  it("says that it worked", async () => {
    const harness = createHarness();

    await harness.summarize();

    expect(harness.readWidget()).toBeUndefined();
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(APPLIED, "info");
    const { data } = harness.session.getLeafEntry() as any;
    const collapsed = harness.renderMarker(data);
    expect(collapsed).toContain("[section compacted]");
    expect(collapsed).toContain("second request");
    expect(collapsed).toContain("tokens (estimated)");
    expect(collapsed).toContain("ctrl+o to read the summary");
    expect(collapsed).not.toContain("80417");
    expect(harness.renderMarker(data, true)).toContain("the secret is 80417");
  });

  it("shows a section that an older version compacted", () => {
    const text = createHarness().renderMarker({
      before: 9_000,
      after: 1_000,
      from: "old request",
      entryIds: ["a"],
    });

    expect(text).toContain("old request");
    expect(text).not.toContain("ctrl+o");
  });

  it("lets the conversation go on while the summary is written", async () => {
    let turns = 0;
    const harness: ReturnType<typeof createHarness> = createHarness({
      onRequest: ({ emit }) => {
        emit("agent_start");
        harness.session.appendMessage({
          role: "user",
          content: `meanwhile ${++turns}`,
          timestamp: 0,
        });
        harness.session.appendMessage(assistant(`reply ${turns}`));
      },
    });

    await harness.summarize();

    // Both side conversations continue from the same messages, for the cache.
    const [first, second] = harness.requests.map(({ context }) =>
      context.messages.slice(0, 6),
    );
    expect(second).toEqual(first);
    expect(harness.requests[1].context.messages).toHaveLength(7);
    const context = harness.readContext();
    expect(context).toContain("the secret is 80417");
    expect(context).not.toContain("second answer");
    for (const kept of ["third answer", "meanwhile 1", "reply 2"]) {
      expect(context).toContain(kept);
    }
  });

  it("shows a spinner with what it does, and stops it", async () => {
    const steps: Array<string | undefined> = [];
    const stop = vi.spyOn(Loader.prototype, "stop");
    const harness: ReturnType<typeof createHarness> = createHarness({
      onRequest: async ({ run }) => {
        steps.push(harness.readWidget());
        await run();
        expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
          expect.stringContaining("still being summarized"),
          "info",
        );
      },
    });

    await harness.summarize();

    expect(steps).toEqual([
      expect.stringMatching(
        /^\S Compacting section: Writing the summary\.\.\. \(\/supercompact abort to cancel\)$/,
      ),
      expect.stringMatching(
        /^\S Compacting section: Checking the summary \(round 1 of up to 3\)/,
      ),
    ]);
    expect(harness.readWidget()).toBeUndefined();
    const spinners = new Set(stop.mock.contexts);
    expect(spinners.size).toBe(2);
    for (const spinner of spinners) {
      expect((spinner as any).intervalId).toBeNull();
    }
    stop.mockRestore();
  });

  describe("while the agent works", () => {
    async function summarizeWhileBusy(
      options: Parameters<typeof createHarness>[0] = {},
    ) {
      const agent = { idle: true };
      const harness = createHarness({
        ...options,
        idle: () => agent.idle,
        onRequest: () => {
          agent.idle = false;
        },
      });
      const context = harness.readContext();
      await harness.summarize();
      return { harness, agent, context };
    }

    it("waits, and applies the summary when the agent finishes", async () => {
      const { harness, agent, context } = await summarizeWhileBusy();
      expect(harness.readContext()).toBe(context);
      expect(harness.readWidget()).toContain(
        "Waiting for the agent's next step",
      );

      agent.idle = true;
      harness.emit("agent_settled");
      // Pi's own work after this event comes first, also what it awaits.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      await harness.settle();

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.ctx.navigateTree).toHaveBeenCalledOnce();
      expect(harness.readWidget()).toBeUndefined();
    });

    it("keeps waiting when the next turn has already started", async () => {
      const { harness, agent, context } = await summarizeWhileBusy();

      await harness.settle();

      expect(harness.readContext()).toBe(context);
      expect(harness.readWidget()).toContain(
        "Waiting for the agent's next step",
      );

      agent.idle = true;
      await harness.settle();

      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("opens no confirmation while it waits", async () => {
      const { harness } = await summarizeWhileBusy();

      await harness.run();

      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("applied at the agent's next step"),
        "info",
      );
    });

    it("waits after the user confirmed too", async () => {
      const { harness, agent, context } = await summarizeWhileBusy({
        settings: REVIEW,
      });

      await harness.run();
      expect(harness.readContext()).toBe(context);

      agent.idle = true;
      await harness.settle();
      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.ctx.ui.select).toHaveBeenCalledOnce();
    });

    it.each([
      ["the user aborts", (h: any) => h.run("abort")],
      ["the session ends", (h: any) => h.emit("session_shutdown")],
    ])("changes nothing when %s", async (_name, stop) => {
      const { harness, agent, context } = await summarizeWhileBusy();
      agent.idle = true;
      // Also when the turn has just finished.
      harness.emit("agent_settled");

      await stop(harness);
      await harness.settle();

      expect(harness.readContext()).toBe(context);
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.ctx.abort).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
    });

    it("tries again when a turn starts at the same moment", async () => {
      const { harness, agent } = await summarizeWhileBusy();
      agent.idle = true;
      harness.ctx.navigateTree.mockImplementationOnce(async () => {
        agent.idle = false;
        throw new Error("Wait for the current response to finish.");
      });
      await harness.settle();
      expect(harness.readWidget()).toContain(
        "Waiting for the agent's next step",
      );

      agent.idle = true;
      await harness.settle();

      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("does not start twice", async () => {
      const { harness, agent } = await summarizeWhileBusy();
      agent.idle = true;
      let finish = () => {};
      harness.ctx.navigateTree.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (finish = done));
        return { cancelled: false };
      });
      await harness.settle();
      await harness.settle();
      await harness.run();
      finish();

      expect(harness.ctx.navigateTree).toHaveBeenCalledOnce();
      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
    });
  });

  it("gives way when the user forces a full compaction meanwhile", async () => {
    const harness = createHarness({ onRequest: ({ run }) => run("force") });
    const context = harness.readContext();

    await harness.summarize();

    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "The compaction that was under way was canceled.",
      "info",
    );
    expect(harness.readContext()).toBe(context);
    expect(harness.readWidget()).toBeUndefined();
  });

  it("scales the sizes to the context size that the provider reported", async () => {
    const readSize = async (contextTokens: number | null) => {
      const harness = createHarness({ contextTokens });
      await harness.summarize();
      return (harness.session.getLeafEntry() as any).data;
    };
    const plain = await readSize(null);

    const scaled = await readSize(100_000);

    expect(scaled.before).toBeGreaterThan(plain.before * 10);
    expect(scaled.before).toBeLessThan(100_000);
    expect(scaled.after / scaled.before).toBeCloseTo(
      plain.after / plain.before,
      1,
    );
  });

  it("uses the summary as the user edited it", async () => {
    const harness = createHarness({
      settings: REVIEW,
      choices: ["View or edit the summary", "Yes"],
    });
    harness.ctx.ui.editor.mockResolvedValue("edited by hand");

    await harness.summarize();
    await harness.run();

    expect(harness.readContext()).toContain("edited by hand");
  });

  describe("changes nothing", () => {
    async function expectNoChange(harness: ReturnType<typeof createHarness>) {
      const context = harness.readContext();
      await harness.summarize();
      expect(harness.readContext()).toBe(context);
    }

    it("when the user leaves the picker", async () => {
      const harness = createHarness({ keys: [ESCAPE] });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(0);
    });

    it("when a turn starts while the list is open", async () => {
      let idle = true;
      const harness = createHarness({ idle: () => idle });
      const showPicker = harness.ctx.ui.custom.getMockImplementation();
      harness.ctx.ui.custom.mockImplementation((factory: any) => {
        idle = false;
        return showPicker(factory);
      });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(0);
    });

    it("when the user discards the summary", async () => {
      const harness = createHarness({
        settings: REVIEW,
        choices: ["Discard the summary"],
      });

      await expectNoChange(harness);
      await harness.run();

      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
    });

    it("until the user confirms a summary that was kept with escape", async () => {
      const harness = createHarness({
        settings: REVIEW,
        choices: [undefined as any, "Yes"],
      });

      await expectNoChange(harness);
      await harness.run();
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      await harness.run();

      expect(harness.requests).toHaveLength(2);
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("when the user aborts while the summary is written, and leaves the turn alone", async () => {
      const harness = createHarness({
        onRequest: ({ run }) => run("abort"),
      });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0].options.signal.aborted).toBe(true);
      expect(harness.ctx.abort).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenCalledOnce();
      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        "Section compaction was canceled.",
        "info",
      );
    });

    it("when the user aborts with a finished summary", async () => {
      const harness = createHarness({ settings: REVIEW });

      await harness.summarize();
      await harness.run("abort");

      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
    });

    it("when a request fails", async () => {
      const harness = createHarness({
        onRequest: () => Promise.reject(new Error("no connection")),
      });

      await expectNoChange(harness);

      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("no connection"),
        "warning",
      );
    });

    it("when the session ends while the summary is written, and leaves the next one alone", async () => {
      let widgetCalls = 0;
      const harness: ReturnType<typeof createHarness> = createHarness({
        onRequest: ({ emit }) => {
          emit("session_shutdown");
          // Pi makes the context throw from here on.
          widgetCalls = harness.ctx.ui.setWidget.mock.calls.length;
        },
      });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(1);
      expect(harness.appendUsage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).not.toHaveBeenCalled();
      expect(harness.ctx.ui.setWidget).toHaveBeenCalledTimes(widgetCalls);
      expect(harness.readWidget()).toBeUndefined();
    });

    it("when the section was compacted away meanwhile", async () => {
      const harness: ReturnType<typeof createHarness> = createHarness({
        onRequest: () => {
          const last = harness.session.getLeafId()!;
          harness.session.appendCompaction("all of it", last, 100);
        },
      });

      await harness.summarize();

      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("has changed or is gone"),
        "warning",
      );
    });

    it("when the summary is not smaller than the section", async () => {
      const harness = createHarness({
        replies: [`<summary>${"long ".repeat(1_000)}</summary>`, AGREED],
      });

      await expectNoChange(harness);

      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("not smaller"),
        "warning",
      );
    });

    it("when an edit makes the summary longer than the section", async () => {
      const harness = createHarness({
        settings: REVIEW,
        choices: ["View or edit the summary", "Yes"],
      });
      harness.ctx.ui.editor.mockResolvedValue("long ".repeat(1_000));

      await expectNoChange(harness);
      await harness.run();

      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("not smaller"),
        "warning",
      );
    });

    it("when another extension prevents the navigation, and keeps the summary", async () => {
      const harness = createHarness({ navigationCancelled: true });

      await expectNoChange(harness);

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("another extension prevented it."),
        "error",
      );
      expect(harness.readWidget()).toContain("run /supercompact section");
    });

    it("when the navigation fails, and keeps the summary", async () => {
      const harness = createHarness();
      harness.ctx.navigateTree.mockRejectedValueOnce(new Error("no luck."));

      await expectNoChange(harness);
      await harness.run();

      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        "The section was not compacted: no luck. The summary is kept.",
        "error",
      );
      expect(harness.readContext()).toContain("the secret is 80417");
    });
  });

  it.each([
    ["outside the terminal interface", { mode: "rpc" }, "terminal interface"],
    ["while the agent runs", { idle: () => false }, "Wait for the agent"],
  ])("refuses %s", async (_name, options, message) => {
    const harness = createHarness(options);

    await harness.summarize();

    expect(harness.ctx.ui.custom).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(message),
      "error",
    );
  });

  it("refuses an empty conversation", async () => {
    const harness = createHarness();
    harness.session.resetLeaf();

    await harness.summarize();

    expect(harness.ctx.ui.custom).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "There are no messages to compact.",
      "error",
    );
  });

  describe("everything before the current topic", () => {
    const readLastMessage = (harness: ReturnType<typeof createHarness>) =>
      harness.sendMessage.mock.calls.at(-1)!;

    it("lets the agent prepare, then compacts up to where it cuts", async () => {
      const harness = createHarness();

      await harness.run("run keep the secret");

      const [message, sendOptions] = readLastMessage(harness);
      expect(sendOptions).toMatchObject({ triggerTurn: true });
      expect(message.display).toBe(false);
      for (const part of [
        "The user ran `/supercompact run`. Prepare, then",
        "Hint from the user: keep the secret\n",
        "fix what this work made stale",
      ]) {
        expect(message.content).toContain(part);
      }
      // All of it is offered, as the agent has finished.
      expect(message.content).toMatch(/\n3 {2}~\d+ {2}third request$/);
      expect(message.content).not.toContain("--stop");
      expect(harness.readWidget()).toContain("preparing supercompaction");
      expect(harness.requests).toHaveLength(0);

      await harness.pickAsAgent(1, 2);
      await harness.settle();

      const context = harness.readContext();
      expect(context).toContain("the secret is 80417");
      for (const gone of [
        "first answer",
        "second answer",
        "third request\\n",
      ]) {
        expect(context).not.toContain(gone);
      }
      expect(context).toContain("third answer");
      // The list goes in the same step, and what the user asked for stays.
      expect(context).toContain("Hint from the user: keep the secret");
      expect(context).toContain("(This list was used.)");
      const [goOn, goOnOptions] = readLastMessage(harness);
      expect(goOn.content).toContain("Go on with authorized, unfinished work.");
      expect(goOn.content).toContain(PLAN);
      expect(goOnOptions).toEqual({ triggerTurn: true });
    });

    it("changes what the agent sees only once, when the summary is applied", async () => {
      let sentMeanwhile = "";
      const harness: ReturnType<typeof createHarness> = createHarness({
        onRequest: () => {
          // The agent has stopped, and the user writes something.
          harness.emit("agent_settled");
          sentMeanwhile = harness.readSentContext();
        },
      });
      await harness.run("run keep the secret");
      const before = harness.readSentContext();
      await harness.pickAsAgent(1, 2);
      await harness.settle();

      expect(sentMeanwhile.startsWith(before.slice(0, -1))).toBe(true);
      const after = harness.readSentContext();
      expect(after).toContain("Hint from the user: keep the secret");
      expect(after).toContain("(This list was used.)");
      expect(after).not.toContain("only you see this list");
    });

    it.each(["run", "section --agent"])(
      "ends when the agent finds nothing worth compacting after %s",
      async (command) => {
        const harness = createHarness();
        await harness.run(command);
        expect(harness.readWidget()).toContain("The agent is");

        const { content } = await harness.callSectionTool([]);
        expect(content[0].text).toBe("Nothing is compacted.");
        expect(harness.readWidget()).toBeUndefined();

        await harness.run(command);
        expect(harness.readWidget()).toContain("The agent is");
      },
    );

    it("does not let the agent cancel a section that the user picked", async () => {
      let problem: unknown;
      const harness = createHarness({
        onRequest: async () => {
          problem ??= await harness.callSectionTool([]).catch((e: Error) => e);
        },
      });
      await harness.run("agent-driven allow");
      await harness.summarize();
      expect(String(problem)).toContain("already being compacted");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(APPLIED, "info");
    });

    it.each(["run", "section --agent"])(
      "does not let the agent cancel what it picked after %s",
      async (command) => {
        const harness = createHarness();
        await harness.run("agent-driven allow");
        await harness.run(command);
        await harness.pickAsAgent(2, 2);
        await expect(harness.callSectionTool([])).rejects.toThrow(
          "already being compacted",
        );
      },
    );

    it("keeps a one-time permission when the agent picks nothing", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow-once");
      await harness.callSectionTool([]);
      await harness.run("status");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Agent may compact: One time"),
        "info",
      );
    });

    it("says nothing about the permission while the agent prepares", async () => {
      const harness = createHarness();
      await harness.run("run");
      await harness.run("agent-driven allow");
      expect(
        harness.emit("before_agent_start", { messageType: "user" }),
      ).toEqual([undefined]);

      await harness.run("agent-driven deny");
      await harness.run("agent-driven allow-once");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("already under way"),
        "warning",
      );
    });

    it("leaves it to the user's review before it says what happens", async () => {
      const settings = { reviewSections: true, automatic: { enabled: true } };
      const harness = createHarness({
        replies: NEVER_AGREED,
        settings: { "pi-supercompact": settings },
      });
      harness.emit("session_start", { reason: "startup" });
      await harness.run("run");
      await harness.pickAsAgent(1, 2);
      await harness.settle();

      expect(harness.readContext()).not.toContain("the secret is 80417");
      expect(harness.ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Its latest version is used"),
        "warning",
      );

      // A threshold does not use up its attempt meanwhile.
      const sent = harness.sendMessage.mock.calls.length;
      harness.ctx.getContextUsage = () => ({ tokens: 85, percent: 85 });
      await harness.endTurn({ toolResults: [] });
      expect(harness.sendMessage).toHaveBeenCalledTimes(sent);
      expect(harness.ctx.ui.notify).not.toHaveBeenCalledWith(
        "Another compaction is under way.",
        "warning",
      );
    });

    it("waits for the user afterwards with --stop", async () => {
      const harness = createHarness();
      await harness.run("run --stop");
      expect(readLastMessage(harness)[0].content).toContain(
        "then end your turn, and wait for them",
      );
      await harness.pickAsAgent(1, 2);
      await harness.settle();

      const [message, sendOptions] = readLastMessage(harness);
      expect(message.content).toContain("The user set --stop: wait for them");
      expect(message.content).not.toContain("Go on with");
      expect(sendOptions).toEqual({ triggerTurn: false });
    });

    it("does not go on after the last step with --stop", async () => {
      const agent = { idle: true };
      const harness = createHarness({ idle: () => agent.idle, mode: "rpc" });
      await harness.run("run --stop");
      await harness.pickAsAgent(1, 2);
      agent.idle = false;
      await harness.endTurn();
      const result = await harness.endTurn({ toolResults: [] });

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(result.continue).toBeUndefined();
    });

    it("uses the latest version when writer and checker do not agree", async () => {
      const harness = createHarness({ replies: NEVER_AGREED });
      await harness.run("run");
      await harness.pickAsAgent(1, 2);
      await harness.settle();

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("run /supercompact undo"),
        "warning",
      );
    });

    it("can start while the agent works, without what is going on", async () => {
      const agent = { idle: false };
      const harness = createHarness({ idle: () => agent.idle });
      await harness.run("run");

      const [message, sendOptions] = readLastMessage(harness);
      expect(sendOptions).toEqual({ deliverAs: "steer" });
      expect(message.content).toMatch(/\n2 {2}~\d+ {2}second request$/);

      await harness.pickAsAgent(1, 2);
      await harness.endTurn();
      await harness.endTurn();
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("works without a terminal interface", async () => {
      const harness = createHarness({ mode: "print" });
      await harness.run("run");
      await harness.pickAsAgent(1, 2);
      await harness.settle();
      expect(readLastMessage(harness)[0].content).toContain(
        "replace them after this step",
      );
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();

      await harness.endTurn();
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it.each([
      ["run", "Supercompaction was canceled."],
      ["section --agent", "Section compaction was canceled."],
    ])("is canceled with escape after `%s`", async (command, notice) => {
      const harness = createHarness();
      await harness.run(command);
      const message = { role: "assistant", stopReason: "aborted", content: [] };
      harness.emit("message_end", { message });
      await harness.settle();

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(notice, "warning");
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.readSentContext()).not.toContain("only you see this list");
      await expect(
        harness.callSectionTool([{ from: 1, to: 1 }]),
      ).rejects.toThrow("needs the user's permission");
    });

    it("stops the preparation with abort", async () => {
      const agent = { idle: true };
      const harness = createHarness({ idle: () => agent.idle });
      await harness.run("run");
      agent.idle = false;
      await harness.run("abort");

      expect(harness.ctx.abort).toHaveBeenCalledOnce();
      expect(harness.readWidget()).toBeUndefined();
    });

    it("does not start twice", async () => {
      const harness = createHarness();
      await harness.run("run");
      await harness.run("run");

      expect(harness.sendMessage).toHaveBeenCalledOnce();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Another compaction is under way.",
        "error",
      );
    });

    it("is not overtaken by an automatic compaction", async () => {
      const harness = createHarness({
        settings: { "pi-supercompact": { automatic: { enabled: true } } },
        onRequest: async () => {
          await harness.endTurn({ toolResults: [] });
        },
      });
      harness.ctx.getContextUsage = () => ({ tokens: 95, percent: 95 });
      await harness.run("run");
      await harness.pickAsAgent(1, 2);
      await harness.settle();
      // Each of the two requests takes a while.
      await new Promise((done) => setTimeout(done, 30));

      expect(
        harness.sendMessage.mock.calls.filter(([{ customType }]) =>
          customType.endsWith("decision-request"),
        ),
      ).toHaveLength(0);
      expect(harness.readContext()).toContain("the secret is 80417");
    });
  });

  describe("picked by the agent", () => {
    const PICKING =
      "The agent is picking a section (/supercompact abort to cancel)";
    const NOT_ASKED = "This needs the user's permission.";
    const REQUEST = "Pick finished parts of this conversation";

    it("asks the agent with a numbered list, and compacts what it picks", async () => {
      const harness = createHarness();

      await harness.run("section --agent the debugging part");

      const [message, sendOptions] = harness.sendMessage.mock.calls[0];
      expect(sendOptions).toMatchObject({ triggerTurn: true });
      expect(message.display).toBe(false);
      expect(message.content).toContain("only you see this list");
      expect(message.content).toContain(
        "Hint from the user: the debugging part\n",
      );
      expect(message.content).toMatch(
        /\n1 {2}~\d+ {2}first request\n2 {2}~\d+ {2}second request\n3 {2}~\d+ {2}third request$/,
      );
      expect(harness.readWidget()).toBe(PICKING);
      expect(harness.ctx.ui.custom).not.toHaveBeenCalled();

      expect(await harness.pickAsAgent(2, 2, "keep the secret")).toBe(
        'Compacting "second request". It runs in the background and is applied by itself. Go on with your work meanwhile; do not wait for it.',
      );
      expect(harness.requests).toHaveLength(0);
      await harness.settle();

      expect(harness.requests).toHaveLength(2);
      expect(JSON.stringify(harness.requests[0].context)).toContain(
        "keep the secret",
      );
      const context = harness.readContext();
      expect(context).toContain("the secret is 80417");
      expect(context).not.toContain("second answer");
      for (const kept of ["first answer", "third answer", "I picked a part"]) {
        expect(context).toContain(kept);
      }
      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
    });

    it("leaves out the hint when there is none", async () => {
      const harness = createHarness();

      await harness.run("section --agent");

      expect(harness.sendMessage.mock.calls[0][0].content).not.toContain(
        "Hint",
      );
    });

    it("lets the agent ask the user first, and keeps that out of the section", async () => {
      const harness = createHarness();
      await harness.run("section --agent");
      harness.session.appendMessage(assistant("Which one do you mean?"));
      await harness.settle();
      expect(harness.readWidget()).toBe(PICKING);
      expect(harness.requests).toHaveLength(0);
      expect(harness.readSentContext()).toContain(REQUEST);

      harness.session.appendMessage({
        role: "user",
        content: "the last ones",
        timestamp: 0,
      });
      expect(await harness.pickAsAgent(3, 2)).toContain(
        'Compacting "second request" to "third request".',
      );
      await harness.settle();

      const prompt = JSON.stringify(
        harness.requests[0].context.messages.at(-1),
      );
      // Not the end of the conversation, although it was the end of the list.
      expect(prompt).toContain("Which one do you mean?");
      expect(prompt).not.toContain("ends where the conversation ends");
      const context = harness.readContext();
      expect(context).not.toContain("third answer");
      expect(context).toContain("Which one do you mean?");
      expect(context).toContain("the last ones");
    });

    it("keeps the request in the agent's context until the summary is applied", async () => {
      const harness = createHarness();
      await harness.run("section --agent");
      expect(harness.readSentContext()).toContain(REQUEST);
      await harness.pickAsAgent(2, 2);
      expect(harness.readSentContext()).toContain(REQUEST);

      await harness.settle();

      expect(harness.readSentContext()).not.toContain(REQUEST);
      expect(harness.readSentContext()).toContain("(This list was used.)");
    });

    it("refuses numbers that are not in the list, and lets the agent try again", async () => {
      const harness = createHarness();
      await harness.run("section --agent");

      for (const [from, to] of [
        [0, 1],
        [2, 4],
      ]) {
        await expect(harness.pickAsAgent(from, to)).rejects.toThrow(
          "Use numbers from the list: 1 to 3",
        );
      }

      expect(harness.readWidget()).toBe(PICKING);
      expect(await harness.pickAsAgent(1, 3)).toContain(
        '"first request" to "third request"',
      );
    });

    it("refuses the tool unless the user asked, and a second pick", async () => {
      const harness = createHarness();
      await expect(harness.pickAsAgent(1, 1)).rejects.toThrow(NOT_ASKED);

      await harness.run("section --agent");
      await harness.pickAsAgent(2, 2);
      await expect(harness.pickAsAgent(1, 1)).rejects.toThrow(
        "already being compacted",
      );

      await harness.settle();
      await expect(harness.pickAsAgent(1, 1)).rejects.toThrow(NOT_ASKED);
    });

    it.each([
      ["the user aborts", (h: any) => h.run("abort")],
      ["the session ends", (h: any) => h.emit("session_shutdown")],
      ["another session starts", (h: any) => h.emit("session_start")],
      [
        "the user goes elsewhere in the tree",
        (h: any) => h.emit("session_tree"),
      ],
      ["the conversation is compacted", (h: any) => h.emit("session_compact")],
    ])("changes nothing when %s", async (_name, stop) => {
      for (const picked of [false, true]) {
        const harness = createHarness();
        await harness.run("section --agent");
        if (picked) {
          await harness.pickAsAgent(2, 2);
          // Also when the turn has just finished.
          harness.emit("agent_settled");
        }

        await stop(harness);
        await harness.settle();

        expect(harness.requests).toHaveLength(0);
        expect(harness.readWidget()).toBeUndefined();
        expect(harness.readContext()).toContain("second answer");
        expect(harness.readSentContext()).not.toContain(REQUEST);
        expect(harness.ctx.abort).not.toHaveBeenCalled();
        await expect(harness.pickAsAgent(2, 2)).rejects.toThrow(NOT_ASKED);
      }
    });

    it("starts only when the agent is done", async () => {
      const agent = { idle: true };
      const harness = createHarness({ idle: () => agent.idle });
      await harness.run("section --agent");
      agent.idle = false;
      await harness.pickAsAgent(2, 2);
      // Changes of the status during the turn.
      await harness.run("agent-driven allow");
      await harness.settle();
      expect(harness.requests).toHaveLength(0);

      agent.idle = true;
      await harness.settle();
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("says how to cancel when the command is run again", async () => {
      const harness = createHarness();
      await harness.run("section --agent");

      for (const args of ["section", "section --agent"]) {
        await harness.run(args);
        expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
          "The agent is still picking a section. To cancel it, run /supercompact abort.",
          "info",
        );
      }
      expect(harness.sendMessage).toHaveBeenCalledOnce();
      expect(harness.ctx.ui.custom).not.toHaveBeenCalled();
    });

    it("does not ask the agent while an earlier section waits for the user", async () => {
      const harness = createHarness({ settings: REVIEW });
      await harness.summarize();

      await harness.run("section --agent");

      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "An earlier section waits for you. To check it, run /supercompact section. To cancel it, run /supercompact abort.",
        "info",
      );
    });

    it("is over when the request cannot be sent", async () => {
      const harness = createHarness();
      harness.sendMessage.mockImplementationOnce(() => {
        throw new Error("queue is full");
      });

      await harness.run("section --agent");

      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The agent could not be asked: queue is full",
        "error",
      );
      await harness.run("section --agent");
      expect(harness.sendMessage).toHaveBeenCalledTimes(2);
    });

    it("still lets the user review the summary", async () => {
      const harness = createHarness({ settings: REVIEW });
      await harness.run("section --agent");
      await harness.pickAsAgent(2, 2);
      await harness.settle();
      expect(harness.readContext()).toContain("second answer");

      await harness.run();

      expect(harness.ctx.ui.select).toHaveBeenCalledOnce();
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it.each([
      [
        "the tool is switched off",
        { activeTools: ["read"] },
        "supercompact_section",
      ],
      ["the agent is busy", { idle: () => false }, "Wait for the agent"],
    ])("does not ask the agent when %s", async (_name, options, message) => {
      const harness = createHarness(options);

      await harness.run("section --agent");

      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(message),
        "error",
      );
    });

    it("does not ask the agent when only its own messages are left", async () => {
      const harness = createHarness();
      for (const entry of harness.session.getEntries()) {
        if (entry.type === "message" && entry.message.role === "user") {
          harness.session.appendContextEdit(entry.id, null);
        }
      }

      await harness.run("section --agent");

      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "There are no messages to compact.",
        "error",
      );
    });
  });

  describe("during a run", () => {
    const GO_ON = "Go on with authorized, unfinished work";

    /** The agent picks the second request and goes on working. */
    async function pickDuringRun(
      options: Parameters<typeof createHarness>[0] = {},
    ) {
      const agent = { idle: true };
      const harness = createHarness({ ...options, idle: () => agent.idle });
      await harness.run("section --agent");
      agent.idle = false;
      await harness.pickAsAgent(2, 2);
      return { harness, agent };
    }

    it("starts after the step with the pick, and applies after a later one", async () => {
      const { harness } = await pickDuringRun();
      expect(harness.requests).toHaveLength(0);

      expect(await harness.endTurn()).toBeUndefined();
      expect(harness.requests).toHaveLength(2);
      expect(harness.readWidget()).toContain(
        "Waiting for the agent's next step",
      );
      const other = { type: "custom", customType: "x:other", data: {} };
      const result = await harness.endTurn({ entries: [other] });

      expect(result.entries[0]).toBe(other);
      const context = harness.readContext();
      expect(context).toContain("the secret is 80417");
      expect(context).not.toContain("second answer");
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(APPLIED, "info");
      expect(harness.readWidget()).toBeUndefined();
      expect(await harness.endTurn()).toBeUndefined();
    });

    it("changes what was sent only once, when it is applied", async () => {
      const agent = { idle: true };
      const harness = createHarness({ idle: () => agent.idle });
      await harness.run("section --agent the bug\n\nand then go on");
      agent.idle = false;
      await harness.pickAsAgent(2, 2);
      await harness.endTurn();
      expect(harness.readSentContext()).toContain("Pick finished parts");
      await harness.endTurn();

      const context = harness.readSentContext();
      expect(context).not.toContain("Pick finished parts");
      expect(context).toContain(
        JSON.stringify(
          "The user ran `/supercompact section --agent`.\n\nHint from the user: the bug\n\nand then go on\n\n(This list was used.)",
        ),
      );
      agent.idle = true;
      await harness.settle();
      expect(harness.readSentContext()).toBe(context);
      // It was applied during the run, so the agent needs no message.
      expect(harness.sendMessage).toHaveBeenCalledOnce();
    });

    it.each([
      ["the last step", { toolResults: [] }],
      ["an aborted step", { outcome: "aborted" }],
      ["a failed step", { outcome: "error" }],
    ])(
      "does not apply after %s, but tells the agent to go on",
      async (_name, event) => {
        const { harness, agent } = await pickDuringRun({
          contextTokens: 100_000,
        });
        await harness.endTurn();

        expect(await harness.endTurn(event)).toBeUndefined();
        expect(harness.readContext()).toContain("second answer");
        agent.idle = true;
        await harness.settle();

        expect(harness.readContext()).toContain("the secret is 80417");
        expect(harness.sendMessage).toHaveBeenCalledTimes(2);
        expect(harness.sendMessage.mock.calls[1][0].content).toMatch(
          /are summarized\. Context went from about 100k to [\d.]+k tokens\.\n\nYour plan for the next compaction: After the release\./,
        );
        expect(harness.sendMessage.mock.calls[1]).toEqual([
          expect.objectContaining({
            display: false,
            content: expect.stringContaining(GO_ON),
          }),
          { triggerTurn: true },
        ]);
        expect(harness.readSentContext()).toContain(GO_ON);
        await harness.endTurn();
        expect(harness.readSentContext()).toContain(GO_ON);
        await harness.settle();
        expect(harness.readSentContext()).toContain(GO_ON);
      },
    );

    it("applies a section of the user too, and sends the agent nothing", async () => {
      const agent = { idle: true };
      const harness = createHarness({
        idle: () => agent.idle,
        onRequest: () => {
          agent.idle = false;
        },
      });
      await harness.summarize();

      await harness.endTurn();

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("sends the agent nothing after the user reviewed the summary", async () => {
      const { harness, agent } = await pickDuringRun({ settings: REVIEW });
      await harness.endTurn();
      agent.idle = true;
      await harness.settle();

      await harness.run();

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.sendMessage).toHaveBeenCalledOnce();
    });

    it("drops a section that is gone, and proposes nothing", async () => {
      const { harness } = await pickDuringRun();
      await harness.endTurn();
      const [, , , answer] = harness.session.getEntries();
      harness.session.appendContextEdit(answer.id, null);

      expect(await harness.endTurn()).toBeUndefined();

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("has changed or is gone"),
        "warning",
      );
      expect(harness.readWidget()).toBeUndefined();
    });

    it("leaves automatic supercompaction to the next step", async () => {
      const { harness } = await pickDuringRun({
        settings: { "pi-supercompact": { automatic: { enabled: true } } },
      });
      await harness.endTurn();
      harness.ctx.getContextUsage = () => ({ tokens: 95, percent: 95 });

      await harness.endTurn();
      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.sendMessage).toHaveBeenCalledOnce();

      await harness.endTurn();
      expect(harness.sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  describe("started by the agent", () => {
    const GO_ON = "Go on with authorized, unfinished work";
    const ALLOWED = {
      "pi-supercompact": {
        agentRequestsAllowed: true,
        agentRequestsRequireConfirmation: true,
      },
    };
    const reply = (text: string) => `<summary>\n${text}\n</summary>`;

    /** The agent is in a run, with enough recent work after the requests. */
    async function startRun(
      options: Parameters<typeof createHarness>[0] = {},
      isAllowed = true,
    ) {
      const agent = { idle: true };
      const harness = createHarness({
        padding: " more".repeat(300),
        ...options,
        idle: () => agent.idle,
      });
      if (isAllowed) await harness.run("agent-driven allow");
      const { session } = harness;
      session.appendMessage({ role: "user", content: "latest", timestamp: 0 });
      session.appendMessage(assistant("recent work ".repeat(8000)));
      agent.idle = false;
      /** Calls the tool like Pi does it, with both messages in the session. */
      const call = async (sections?: any[]) => {
        const id = `call-${session.getEntries().length}`;
        const toolCall = {
          type: "toolCall" as const,
          id,
          name: "supercompact_section",
          arguments: (sections ? { compactNext: PLAN } : {}) as {
            compactNext: string;
          },
        };
        session.appendMessage({
          ...assistant(""),
          content: [toolCall],
          stopReason: "toolUse",
        });
        const { content } = await harness.callSectionTool(sections, id);
        session.appendMessage({
          role: "toolResult",
          toolCallId: id,
          toolName: toolCall.name,
          content,
          isError: false,
          timestamp: 0,
        });
        return content[0].text as string;
      };
      return { harness, agent, call };
    }

    it("gets a list without the latest work, and compacts several parts at once", async () => {
      const { harness, call } = await startRun({
        replies: [reply("one"), reply("two"), AGREED, AGREED],
      });

      const list = await call();
      expect(list).toMatch(
        /\n1 {2}~\d+ {2}first request\n2 {2}~\d+ {2}second request\n3 {2}~\d+ {2}third request$/,
      );
      await harness.endTurn();
      expect(
        await call([
          { from: 2, to: 2 },
          { from: 1, to: 1, instructions: "keep the port" },
        ]),
      ).toContain('Compacting "first request"; "second request". It runs');
      await harness.endTurn();

      expect(harness.requests).toHaveLength(4);
      expect(JSON.stringify(harness.requests[0].context)).toContain(
        "keep the port",
      );
      expect(JSON.stringify(harness.requests[1].context)).not.toContain(
        "keep the port",
      );
      const result = await harness.endTurn();
      expect(result.continue).toBeUndefined();
      const context = harness.readContext();
      for (const text of [
        "one",
        "two",
        "third answer",
        "(This list was used.)",
      ]) {
        expect(context).toContain(text);
      }
      for (const text of ["first answer", "second answer", "Each number is"]) {
        expect(context).not.toContain(text);
      }
      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Compaction complete. The agent now sees the summaries of 2 sections.",
        "info",
      );
    });

    it("shows how many parts are ready", async () => {
      const seen: (string | undefined)[] = [];
      const { harness, call } = await startRun({
        replies: [reply("one"), reply("two"), AGREED, AGREED],
      });
      harness.ctx.ui.setWidget.mockImplementation((_: string, content: any) => {
        if (typeof content !== "function") return;
        const widget = content(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text },
        );
        seen.push(widget.render(200).join("").trim());
        widget.dispose();
      });
      await call();
      await call([
        { from: 1, to: 1 },
        { from: 2, to: 2 },
      ]);
      await harness.endTurn();

      expect(seen.join("\n")).toContain(
        "Compacting 2 sections: 1 of 2 ready...",
      );
    });

    it("leaves a part as it is when it fails or stays disputed, and says so", async () => {
      let count = 0;
      const { harness, call } = await startRun({
        replies: [reply("one"), reply("three"), AGREED, AGREED],
        onRequest: () => {
          count += 1;
          if (count === 2) throw new Error("no connection.");
        },
      });
      await call();
      await call([1, 2, 3].map((number) => ({ from: number, to: number })));
      await harness.endTurn();

      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        'The section "second request" was not compacted: no connection.',
        "warning",
      );
      await harness.endTurn();
      const context = harness.readContext();
      for (const text of ["one", "second answer", "three"]) {
        expect(context).toContain(text);
      }
    });

    it("does not ask the user about a disputed summary or a review", async () => {
      const { harness, call } = await startRun({
        replies: NEVER_AGREED,
        settings: REVIEW,
      });
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The section was not compacted: the writer and the checker did not agree on the summary.",
        "warning",
      );
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.readContext()).toContain("second answer");
      expect(harness.readContext()).not.toContain("(This list was used.)");

      const other = await startRun({ settings: REVIEW });
      await other.call();
      await other.call([{ from: 2, to: 2 }]);
      await other.harness.endTurn();
      await other.harness.endTurn();
      expect(other.harness.readContext()).toContain("the secret is 80417");
    });

    it("tells a working agent what it achieved, and its own plan", async () => {
      const { harness, call } = await startRun({ contextTokens: 100_000 });
      expect(await call()).not.toContain("Last time");
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();
      const result = await harness.endTurn();

      expect(result.continue).toBeUndefined();
      const message = result.entries.at(-1);
      expect(message).toMatchObject({ type: "custom_message", display: false });
      expect(message.content).toMatch(
        /^The sections you picked are summarized\. Context went from about 100k to [\d.]+k tokens\.\n\nYour plan for the next compaction: After the release\.$/,
      );
      const [, after] = /to ([\d.]+)k tokens/.exec(message.content) ?? [];
      expect(Number(after)).toBeLessThan(100);
      expect(harness.readSentContext()).toContain(PLAN);
      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(await call()).toContain(
        'Last time, you planned to compact next: "After the release."',
      );
    });

    it("says so when the summaries only count after the next step", async () => {
      const { harness, agent, call } = await startRun({
        contextTokens: 100_000,
        onRequest: () => {
          agent.idle = true;
        },
      });
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();
      const { content } = harness.sendMessage.mock.calls[0][0];
      expect(content).toMatch(
        /are ready, and replace them after this step\. Context then goes from about 100k to [\d.]+k tokens\./,
      );
      expect(content).toContain(PLAN);
      expect(content).toContain(GO_ON);
    });

    it("sends a stopped agent nothing when the section is gone", async () => {
      const { harness, agent, call } = await startRun({
        onRequest: () => {
          agent.idle = true;
          const [, , , answer] = harness.session.getEntries();
          harness.session.appendContextEdit(answer.id, null);
        },
      });
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();
      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("has changed or is gone"),
        "warning",
      );
    });

    it.each(["section --agent", "run"])(
      "reminds the agent of its last plan after /supercompact %s",
      async (command) => {
        const { harness, agent, call } = await startRun();
        await call();
        await call([{ from: 2, to: 2 }]);
        await harness.run("abort");
        agent.idle = true;
        await harness.run(command);
        expect(harness.sendMessage.mock.calls.at(-1)![0].content).toContain(
          'Last time, you planned to compact next: "After the release."',
        );
      },
    );

    it("needs a plan with the parts, and keeps the list without one", async () => {
      const { harness, call } = await startRun();
      await call();
      const sections = [{ from: 2, to: 2 }];
      await expect(
        harness.callSectionTool(sections, "call", " "),
      ).rejects.toThrow("compactNext");
      expect(await call(sections)).toContain("Compacting");
    });

    it("leaves out the size when it is unknown", async () => {
      const { harness, call } = await startRun();
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();
      const result = await harness.endTurn();
      expect(result.entries.at(-1).content).toBe(
        "The sections you picked are summarized.\n\nYour plan for the next compaction: After the release.",
      );
    });

    it("goes on in the same run when the last step applies it", async () => {
      const { harness, agent, call } = await startRun();
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();

      const result = await harness.endTurn({ toolResults: [] });

      expect(result.continue).toBe(true);
      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.readSentContext()).toContain(GO_ON);
      expect(harness.sendMessage).not.toHaveBeenCalled();
      agent.idle = true;
      await harness.settle();
      expect(harness.readSentContext()).toContain(GO_ON);
    });

    it("starts a turn once when the agent has stopped, also if that turn fails", async () => {
      const { harness, agent, call } = await startRun({
        onRequest: () => {
          agent.idle = true;
        },
      });
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();

      expect(harness.sendMessage).toHaveBeenCalledOnce();
      expect(harness.sendMessage.mock.calls[0][0].content).toContain(GO_ON);
      expect(harness.readContext()).toContain("second answer");
      await harness.endTurn({ outcome: "error", toolResults: [] });
      await harness.settle();
      expect(harness.sendMessage).toHaveBeenCalledOnce();

      const result = await harness.endTurn({ toolResults: [] });

      expect(result.continue).toBeUndefined();
      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("brings back one of several parts", async () => {
      const { harness, agent, call } = await startRun({
        replies: [reply("one"), reply("two"), AGREED, AGREED],
      });
      await call();
      await call([
        { from: 1, to: 1 },
        { from: 2, to: 2 },
      ]);
      await harness.endTurn();
      await harness.endTurn();
      agent.idle = true;

      await harness.run("undo");

      const context = harness.readContext();
      expect(context).toContain("second answer");
      expect(context).not.toContain("first answer");
      expect(context).toContain("(This list was used.)");
    });

    it("needs the user's permission, and uses up a single one with the parts", async () => {
      const { harness, agent, call } = await startRun({}, false);
      await expect(call()).rejects.toThrow("needs the user's permission");

      agent.idle = true;
      await harness.run("agent-driven allow-once");
      agent.idle = false;
      await call();
      await call();
      await call([{ from: 2, to: 2 }]);
      await expect(call()).rejects.toThrow("already being compacted");
      await harness.endTurn();
      await harness.endTurn();

      expect(harness.readContext()).toContain("the secret is 80417");
      await expect(call()).rejects.toThrow("needs the user's permission");
    });

    it("is not allowed by the permission that asks first", async () => {
      const { call } = await startRun({ settings: ALLOWED }, false);
      await expect(call()).rejects.toThrow("needs the user's permission");
    });

    it("refuses parts without a current list, and parts that overlap", async () => {
      const { harness, call } = await startRun();
      const part = [{ from: 1, to: 2 }];
      await expect(call(part)).rejects.toThrow("no current list");

      await call();
      await expect(call([...part, { from: 2, to: 3 }])).rejects.toThrow(
        "overlap",
      );
      harness.emit("session_compact");
      await expect(call(part)).rejects.toThrow("no current list");

      await call();
      harness.emit("session_shutdown");
      await harness.run("agent-driven allow");
      await expect(call(part)).rejects.toThrow("no current list");
    });

    it("forgets the list of the command when the user aborts", async () => {
      const { harness, agent, call } = await startRun();
      agent.idle = true;
      await harness.run("section --agent");
      const list = harness.sendMessage.mock.calls[0][0].content;
      expect(list).toContain("4  ");
      // Asking again gives the same one, with the latest work.
      expect(await call()).toContain("\n4  ");

      await harness.run("abort");

      await expect(call([{ from: 4, to: 4 }])).rejects.toThrow(
        "no current list",
      );
    });

    it("lets the user review each part that the command led to", async () => {
      const { harness, agent } = await startRun({
        settings: REVIEW,
        replies: [reply("one"), reply("two"), AGREED, AGREED],
        choices: ["Yes", undefined, "Yes", "Discard the summary"] as string[],
      });
      agent.idle = true;
      await harness.run("section --agent");
      await harness.callSectionTool([
        { from: 1, to: 1 },
        { from: 2, to: 2 },
      ]);
      await harness.settle();
      const context = harness.readContext();

      await harness.run();
      expect(harness.ctx.ui.select).toHaveBeenCalledTimes(2);
      expect(harness.readContext()).toBe(context);

      await harness.run();
      expect(harness.ctx.ui.select).toHaveBeenCalledTimes(4);
      expect(harness.readContext()).not.toContain("first answer");
      expect(harness.readContext()).toContain("second answer");
      expect(harness.readWidget()).toBeUndefined();
    });

    it("works without a terminal interface", async () => {
      const { harness, call } = await startRun({ mode: "json" });
      harness.ctx.hasUI = false;
      harness.ctx.ui.setWidget.mockClear();
      await call();
      await call([{ from: 2, to: 2 }]);
      await harness.endTurn();
      await harness.endTurn();

      expect(harness.readContext()).toContain("the secret is 80417");
      expect(harness.ctx.ui.setWidget).not.toHaveBeenCalled();
    });
  });

  describe("telling the agent its permission", () => {
    const START = "You may compact this conversation yourself, without asking";
    const NOW = "The user now lets you compact this conversation yourself";
    const ALLOW = { "supercompact-agent-allow": true };
    const settings = (requiresConfirmation: boolean) => ({
      "pi-supercompact": {
        agentRequestsAllowed: true,
        agentRequestsRequireConfirmation: requiresConfirmation,
      },
    });

    /** The user sends a message, and Pi adds what the extension returns. */
    const startRun = (harness: ReturnType<typeof createHarness>) => {
      const { session } = harness;
      const before = session.getEntries().length;
      const [result] = harness.emit("before_agent_start", {
        messageType: "user",
        prompt: "go",
      });
      expect(session.getEntries()).toHaveLength(before);
      session.appendMessage({ role: "user", content: "go", timestamp: 0 });
      const message = result?.message;
      if (message) {
        expect(message.display).toBe(false);
        session.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        );
      }
      session.appendMessage(assistant("done"));
      return message?.content as string | undefined;
    };

    it.each([
      ["the flag", { flags: ALLOW }, START],
      ["the settings", { settings: settings(false) }, START],
    ])(
      "tells it with the first message, by %s, and only once",
      (_name, options, text) => {
        const harness = createHarness({ ...options, isNew: true });
        harness.emit("session_start", { reason: "startup" });

        expect(startRun(harness)).toContain(text);
        expect(startRun(harness)).toBeUndefined();
        expect(harness.readSentContext()).toContain(text);
      },
    );

    it("says nothing when nothing is allowed", () => {
      expect(startRun(createHarness({ isNew: true }))).toBeUndefined();
      expect(startRun(createHarness())).toBeUndefined();
      const asksFirst = createHarness({ settings: settings(true) });
      asksFirst.emit("session_start", { reason: "startup" });
      expect(startRun(asksFirst)).toBeUndefined();
    });

    it("tells it about each change", async () => {
      const harness = createHarness();

      await harness.run("agent-driven allow-once");
      expect(startRun(harness)).toContain(`${NOW} one time`);
      await harness.run("agent-driven allow");
      expect(startRun(harness)).toContain(`${NOW}, without asking`);
      await harness.run("agent-driven deny");
      expect(startRun(harness)).toBe(
        "You may no longer compact this conversation yourself.",
      );
      expect(startRun(harness)).toBeUndefined();
    });

    it("tells it again as at the start when a compaction removed that", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow");
      expect(startRun(harness)).toContain(NOW);
      const kept = harness.session.getLeafId()!;
      harness.session.appendCompaction("all of it", kept, 1);

      expect(startRun(harness)).toContain(START);
      expect(startRun(harness)).toBeUndefined();
    });

    it("lets the user's commands override the flag", async () => {
      const harness = createHarness({ flags: ALLOW });
      harness.session.appendMessage({
        role: "user",
        content: "a",
        timestamp: 0,
      });
      harness.session.appendMessage(assistant("recent ".repeat(16_000)));
      harness.session.appendMessage(assistant("latest"));
      const { content } = await harness.callSectionTool();
      expect(content[0].text).toContain("second request");

      await harness.run("agent-driven deny");
      await expect(harness.callSectionTool()).rejects.toThrow(
        "needs the user's permission",
      );
    });

    it("tells it about a second one-time permission", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow-once");
      expect(startRun(harness)).toContain(`${NOW} one time`);
      expect(startRun(harness)).toBeUndefined();
      await harness.run("agent-driven deny");
      await harness.run("agent-driven allow-once");
      expect(startRun(harness)).toContain(`${NOW} one time`);
    });

    it("tells it nothing that needs a confirmation without a UI", () => {
      const harness = createHarness({ settings: settings(true), isNew: true });
      harness.ctx.hasUI = false;
      harness.emit("session_start", { reason: "startup" });
      expect(startRun(harness)).toBeUndefined();
    });

    it("waits until a supercompaction is over", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow");
      await harness.run("force");
      expect(startRun(harness)).toBeUndefined();
      await harness.run("abort");
      expect(startRun(harness)).toContain(NOW);
    });

    it("tells it about a denial even when a tool is missing", async () => {
      const activeTools = ["supercompact_section"];
      const harness = createHarness({ activeTools });
      await harness.run("agent-driven allow");
      expect(startRun(harness)).toContain(NOW);
      activeTools.pop();
      await harness.run("agent-driven deny");
      expect(startRun(harness)).toContain("You may no longer");
    });

    it("waits for a message from the user", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow");
      expect(
        harness.emit("before_agent_start", { messageType: "custom" }),
      ).toEqual([undefined]);
      expect(startRun(harness)).toContain(NOW);
    });

    // No model, no login, or another extension handles the message.
    it("leaves nothing behind when no run follows a message", async () => {
      const harness = createHarness();
      await harness.run("agent-driven allow");
      const before = harness.session.getEntries().length;
      harness.emit("input", { text: "go", source: "interactive" });
      expect(harness.session.getEntries()).toHaveLength(before);
      expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("does not name tools that are not there", () => {
      const harness = createHarness({
        flags: ALLOW,
        activeTools: ["supercompact"],
      });
      expect(startRun(harness)).toBeUndefined();
    });
  });

  describe("undo", () => {
    const readModelContext = (harness: ReturnType<typeof createHarness>) =>
      JSON.stringify(
        convertToLlm(harness.session.buildSessionProjection().messages),
      );
    const RESTORED = "Section restored. The agent sees its messages again.";

    it("brings back exactly what the agent saw, and keeps later messages", async () => {
      const harness = createHarness({
        keys: [HOME, ENTER, END, ENTER],
        prepareSession: (session) => {
          session.appendMessage({
            role: "user",
            content: "read it",
            timestamp: 0,
          });
          session.appendMessage({
            ...assistant(""),
            content: [
              { type: "thinking", thinking: "hm", thinkingSignature: "signed" },
              {
                type: "toolCall",
                id: "c",
                name: "read",
                arguments: { path: "a" },
              },
            ],
            stopReason: "toolUse",
          });
          session.appendMessage({
            role: "toolResult",
            toolCallId: "c",
            toolName: "read",
            content: [{ type: "text", text: "file" }],
            isError: false,
            timestamp: 0,
          });
          session.appendCustomMessageEntry("x:note", "a note", false);
        },
      });
      const before = readModelContext(harness);
      await harness.summarize();
      expect(readModelContext(harness)).not.toBe(before);
      const later = { role: "user" as const, content: "later", timestamp: 0 };
      harness.session.appendMessage(later);

      await harness.run("undo");

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(RESTORED, "info");
      const [laterForModel] = convertToLlm([later]);
      expect(readModelContext(harness)).toBe(
        JSON.stringify([...JSON.parse(before), laterForModel]),
      );
    });

    it("waits while another compaction is under way", async () => {
      const harness = createHarness();
      await harness.summarize();
      await harness.run("section --agent");

      await harness.run("undo");

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The agent is still picking a section. To cancel it, run /supercompact abort.",
        "error",
      );
      await harness.run("status");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("The agent is picking messages"),
        "info",
      );
      await harness.run("abort");

      await harness.run("undo");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Section restored"),
        "info",
      );
    });

    it("needs the terminal interface", async () => {
      const harness = createHarness();
      await harness.summarize();
      const compacted = readModelContext(harness);
      harness.ctx.mode = "rpc";
      await harness.run("undo");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "This needs Pi's terminal interface.",
        "error",
      );
      expect(readModelContext(harness)).toBe(compacted);
    });

    it("goes back one section at a time, also when one holds another", async () => {
      const harness = createHarness({
        replies: [WRITTEN, AGREED, "<summary>\nall in one\n</summary>", AGREED],
      });
      const original = readModelContext(harness);
      await harness.summarize();
      const first = readModelContext(harness);
      harness.keys.splice(0, 4, HOME, ENTER, END, ENTER);
      await harness.summarize();
      expect(readModelContext(harness)).toContain("all in one");

      await harness.run("undo");
      expect(readModelContext(harness)).toBe(first);
      await harness.run("undo");
      expect(readModelContext(harness)).toBe(original);

      await harness.run("undo");
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Nothing was brought back: there is no compacted section.",
        "error",
      );
    });

    it("can undo a section that was compacted again after an undo", async () => {
      const harness = createHarness({
        replies: [WRITTEN, AGREED, WRITTEN, AGREED],
      });
      const original = readModelContext(harness);
      for (let round = 0; round < 2; round++) {
        await harness.summarize();
        expect(readModelContext(harness)).not.toBe(original);
        await harness.run("undo");
        expect(readModelContext(harness)).toBe(original);
      }
    });

    it("says so when a full compaction has replaced the messages", async () => {
      const harness = createHarness();
      await harness.summarize();
      const kept = harness.session.appendMessage({
        role: "user",
        content: "kept",
        timestamp: 0,
      });
      harness.session.appendCompaction("full summary", kept, 1);
      const context = harness.readContext();

      await harness.run("undo");

      expect(harness.readContext()).toBe(context);
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("a full compaction has replaced"),
        "error",
      );
    });

    it("waits for the agent", async () => {
      const agent = { idle: true };
      const harness = createHarness({ idle: () => agent.idle });
      await harness.summarize();
      const context = harness.readContext();
      agent.idle = false;

      await harness.run("undo");

      expect(harness.readContext()).toBe(context);
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Wait for the agent"),
        "error",
      );
    });
  });

  describe("with Claude Bridge", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-supercompact-test-"));
    const stateDir = join(agentDir, "claude-bridge", "sessions");
    const getStatePath = (id: string) =>
      join(
        stateDir,
        `s-${createHash("sha256").update(id, "utf16le").digest("hex")}.json`,
      );

    beforeAll(() => {
      mkdirSync(stateDir, { recursive: true });
      return () => rmSync(agentDir, { recursive: true, force: true });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("uses a new ID for each section, with a copy of the bridge's state", async () => {
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      const copies: string[] = [];
      const harness: ReturnType<typeof createHarness> = createHarness({
        provider: "claude-bridge",
        replies: [WRITTEN, AGREED, WRITTEN, AGREED],
        choices: ["Discard the summary"],
        onRequest: () => {
          const { sessionId } = harness.requests.at(-1).options;
          copies.push(readFileSync(getStatePath(sessionId), "utf8"));
        },
      });
      const ownId = harness.session.getSessionId();
      writeFileSync(getStatePath(ownId), "state");

      await harness.summarize();
      await harness.summarize();

      const ids = harness.requests.map(({ options }) => options.sessionId);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[2]).toBe(ids[3]);
      expect(new Set([...ids, ownId]).size).toBe(3);
      expect(copies).toEqual(["state", "state", "state", "state"]);
      expect(readdirSync(stateDir)).toHaveLength(1);
    });

    it("lets the agent cancel its own compaction, and start another", async () => {
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      let cancel = true;
      const replies: string[] = [];
      const harness: ReturnType<typeof createHarness> = createHarness({
        provider: "claude-bridge",
        onRequest: async () => {
          if (!cancel) return;
          cancel = false;
          const { content } = await harness.callSectionTool([]);
          replies.push(content[0].text);
        },
        replies: ["unused", WRITTEN, AGREED],
      });
      const { ctx, requests, session } = harness;
      writeFileSync(getStatePath(session.getSessionId()), "state");
      const files = readdirSync(stateDir);
      session.appendMessage({ role: "user", content: "latest", timestamp: 0 });
      session.appendMessage(assistant("recent work ".repeat(8000)));
      await harness.run("agent-driven allow");
      const before = harness.readContext();
      await harness.callSectionTool();
      const { content } = await harness.callSectionTool([{ from: 2, to: 2 }]);
      expect(content[0].text).toContain("call this with empty `sections`");
      await harness.settle();

      expect(replies).toEqual(["Canceled. Nothing is compacted."]);
      expect(requests).toHaveLength(1);
      expect(requests[0].options.signal.aborted).toBe(true);
      expect(harness.readContext()).toBe(before);
      expect(readdirSync(stateDir)).toEqual(files);
      expect(harness.readWidget()).toBeUndefined();
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        "Section compaction was canceled.",
        "info",
      );

      await harness.callSectionTool();
      await harness.callSectionTool([{ from: 2, to: 2 }]);
      await harness.settle();
      expect(requests).toHaveLength(3);
    });

    it("waits for the bridge's state until the agent has finished", async () => {
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      const agent = { idle: true };
      const harness = createHarness({
        provider: "claude-bridge",
        idle: () => agent.idle,
      });
      await harness.run("run");
      agent.idle = false;
      await harness.pickAsAgent(1, 2);
      await harness.endTurn();
      expect(harness.requests).toHaveLength(0);

      writeFileSync(getStatePath(harness.session.getSessionId()), "state");
      await harness.endTurn();
      expect(harness.requests).not.toHaveLength(0);
    });
  });
});
