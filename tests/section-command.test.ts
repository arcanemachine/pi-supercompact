import {
  initTheme,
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
import { Loader } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import { SectionPicker } from "../src/section-picker.js";

const HOME = "\u001b[H";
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
const APPLIED = "Section compacted. The agent now sees the summary.";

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
    navigationCancelled?: boolean;
  } = {},
) {
  const session = SessionManager.inMemory("/workspace/test-project");
  for (const [question, answer] of [
    ["first request", "first answer"],
    ["second request", `second answer: 80417 ${"details ".repeat(200)}`],
    ["third request", "third answer"],
  ]) {
    session.appendMessage({ role: "user", content: question, timestamp: 0 });
    session.appendMessage(assistant(answer));
  }

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  let command: any;
  let renderMarker: any;
  let widget: any;
  disposeWidget = () => widget?.dispose?.();
  const appendUsage = vi.fn();
  extension({
    on: (name: string, handler: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (_name: string, value: any) => (command = value),
    registerFlag: () => {},
    registerTool: () => {},
    registerEntryRenderer: (type: string, renderer: any) => {
      if (type === "pi-supercompact:section") renderMarker = renderer;
    },
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    getFlag: () => undefined,
    getThinkingLevel: () => "off",
    sendMessage: () => {},
    appendEntry: () => {},
    getActiveTools: () => ["supercompact", "record_supercompact_decision"],
    appendUsage,
  } as unknown as ExtensionAPI);

  vi.mocked(SettingsManager.create).mockImplementation(() =>
    SettingsManager.inMemory(options.settings as any),
  );
  const emit = (name: string, event: any = {}) =>
    (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  const replies = [...(options.replies ?? [WRITTEN, AGREED])];
  const requests: any[] = [];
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
              for (const key of options.keys ?? [HOME, DOWN, ENTER, ENTER]) {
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
    appendUsage,
    emit,
    run,
    summarize,
    /** What stands above the input, if anything. */
    readWidget: (): string | undefined =>
      widget
        ?.render(200)
        .map((line: string) => line.trim())
        .join("\n"),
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

  it("uses the system prompt that another extension put in place", async () => {
    const harness = createHarness();
    const system = { role: "system", content: "replaced prompt", timestamp: 0 };
    harness.emit("context_with_system", { messages: [system] });

    await harness.summarize();

    expect(harness.requests[0].context.messages[0]).toEqual(system);
  });

  it("does not use the system prompt of an earlier session", async () => {
    const harness = createHarness();
    const system = { role: "system", content: "replaced prompt", timestamp: 0 };
    harness.emit("context_with_system", { messages: [system] });
    harness.emit("session_start", { reason: "resume" });

    await harness.summarize();

    expect(JSON.stringify(harness.requests[0].context.messages)).not.toContain(
      "replaced prompt",
    );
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
        /^\S Compacting section: writing the summary… \(\/supercompact abort to cancel\)$/,
      ),
      expect.stringMatching(/^\S Compacting section: checking the summary/),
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
      expect(harness.readWidget()).toContain("waiting for the agent to finish");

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
      expect(harness.readWidget()).toContain("waiting for the agent to finish");

      agent.idle = true;
      await harness.settle();

      expect(harness.readContext()).toContain("the secret is 80417");
    });

    it("opens no confirmation while it waits", async () => {
      const { harness } = await summarizeWhileBusy();

      await harness.run();

      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("applied when the agent finishes"),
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
      expect(harness.readWidget()).toContain("waiting for the agent to finish");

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

  it("waits while a full supercompaction is prepared, and applies when that ends without a turn", async () => {
    let started = false;
    const harness = createHarness({
      onRequest: async ({ run }) => {
        if (!started) await run("run");
        started = true;
      },
    });
    const context = harness.readContext();

    await harness.summarize();

    expect(harness.readContext()).toBe(context);
    expect(harness.readWidget()).toContain("waiting for the agent to finish");

    await harness.run("agent-driven-deny");
    await new Promise((done) => setTimeout(done, 5));

    expect(harness.readContext()).toContain("the secret is 80417");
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
        "error",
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
  });
});
