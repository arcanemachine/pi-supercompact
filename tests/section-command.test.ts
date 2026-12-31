import {
  initTheme,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it, vi } from "vitest";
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

/** A session with three requests, and the extension with a user at the keyboard. */
function createHarness(
  options: {
    /** For the picker. By default, the second request is picked. */
    keys?: string[];
    replies?: string[];
    choices?: string[];
    mode?: string;
    idle?: () => boolean;
    onRequest?: (harness: { emit: (name: string, event?: any) => any }) => void;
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
  const appendUsage = vi.fn();
  extension({
    on: (name: string, handler: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (_name: string, value: any) => (command = value),
    registerFlag: () => {},
    registerTool: () => {},
    registerEntryRenderer: () => {},
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    getFlag: () => undefined,
    getThinkingLevel: () => "off",
    appendUsage,
  } as unknown as ExtensionAPI);

  const emit = (name: string, event: any = {}) =>
    (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  const replies = [...(options.replies ?? [WRITTEN, AGREED])];
  const requests: any[] = [];
  const choices = [...(options.choices ?? ["Yes"])];
  const ctx: any = {
    mode: options.mode ?? "tui",
    hasUI: true,
    cwd: "/workspace/test-project",
    model: { provider: "test", id: "test" },
    sessionManager: session,
    isIdle: options.idle ?? (() => true),
    isProjectTrusted: () => false,
    modelRegistry: {
      streamSimple: vi.fn((_model, context, requestOptions) => {
        requests.push({ context, options: requestOptions });
        options.onRequest?.({ emit });
        return { result: async () => assistant(replies.shift() ?? "") };
      }),
    },
    navigateTree: vi.fn(async (id: string) => {
      if (!options.navigationCancelled) session.branch(id);
      return { cancelled: options.navigationCancelled ?? false };
    }),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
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
  return {
    ctx,
    session,
    requests,
    appendUsage,
    emit,
    run: (args = "section") => command.handler(args, ctx) as Promise<void>,
    readContext: () =>
      JSON.stringify(session.buildSessionProjection().messages),
  };
}

describe("section command", () => {
  beforeAll(() => {
    initTheme();
    // Session events read the settings, which must not be the developer's own.
    vi.spyOn(SettingsManager, "create").mockImplementation(() =>
      SettingsManager.inMemory(),
    );
  });

  it("replaces the picked section with the summary", async () => {
    const harness = createHarness();

    await harness.run();

    const context = harness.readContext();
    expect(context).toContain("the secret is 80417");
    expect(context).not.toContain("second answer");
    for (const kept of ["first request", "first answer", "third request"]) {
      expect(context).toContain(kept);
    }
  });

  it("sends the conversation with the session's own ID, and records the usage", async () => {
    const harness = createHarness();

    await harness.run("section keep the secret");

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

    await harness.run();

    expect(harness.requests[0].context.messages[0]).toEqual(system);
  });

  it("does not use the system prompt of an earlier session", async () => {
    const harness = createHarness();
    const system = { role: "system", content: "replaced prompt", timestamp: 0 };
    harness.emit("context_with_system", { messages: [system] });
    harness.emit("session_start", { reason: "resume" });

    await harness.run();

    expect(JSON.stringify(harness.requests[0].context.messages)).not.toContain(
      "replaced prompt",
    );
  });

  it("asks once, with the message and the sizes", async () => {
    const harness = createHarness();

    await harness.run();

    expect(harness.ctx.ui.select).toHaveBeenCalledOnce();
    const [title] = harness.ctx.ui.select.mock.calls[0];
    expect(title).toContain('"second request"');
    expect(title).toMatch(/~\d+ → ~\d+ tokens/);
  });

  it("quotes both ends of a longer section, also when their texts are the same", async () => {
    const harness = createHarness({ keys: [HOME, ENTER, DOWN, ENTER] });
    const [first] = harness.session.getEntries();
    harness.session.appendContextEdit(first.id, { content: "second request" });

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

    await harness.run();

    const marker = harness.session.getLeafEntry() as any;
    expect(marker.data.from).toBe("second request");
    expect(marker.data.to).toBe(to);
  });

  it("tells the agent where the originals are in a saved session", async () => {
    const harness = createHarness();
    const originals = harness.session.getBranch().slice(2, 4);
    vi.spyOn(harness.session, "getSessionFile").mockReturnValue("/x.jsonl");

    await harness.run();

    const context = harness.readContext();
    expect(context).toContain("$PI_SESSION_FILE");
    for (const { id } of originals) expect(context).toContain(id);
  });

  it("does not mention a session file when there is none", async () => {
    const harness = createHarness();

    await harness.run();

    expect(harness.readContext()).not.toContain("$PI_SESSION_FILE");
  });

  it("uses the summary as the user edited it", async () => {
    const harness = createHarness({
      choices: ["View or edit the summary", "Yes"],
    });
    harness.ctx.ui.editor.mockResolvedValue("edited by hand");

    await harness.run();

    expect(harness.readContext()).toContain("edited by hand");
  });

  describe("changes nothing", () => {
    async function expectNoChange(harness: ReturnType<typeof createHarness>) {
      const context = harness.readContext();
      await harness.run();
      expect(harness.readContext()).toBe(context);
    }

    it("when the user leaves the picker", async () => {
      const harness = createHarness({ keys: [ESCAPE] });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(0);
    });

    it.each([["Cancel"], [undefined]])(
      "when the user answers the confirmation with %s",
      async (choice) => {
        await expectNoChange(createHarness({ choices: [choice as string] }));
      },
    );

    it("when a turn starts while the summary is written", async () => {
      const harness = createHarness({
        onRequest: ({ emit }) => emit("agent_start"),
      });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0].options.signal.aborted).toBe(true);
      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("A new turn started."),
        "error",
      );
    });

    it("when the session ends while the summary is written, and leaves the next one alone", async () => {
      const harness = createHarness({
        onRequest: ({ emit }) => emit("session_shutdown"),
      });

      await expectNoChange(harness);

      expect(harness.requests).toHaveLength(1);
      expect(harness.appendUsage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).not.toHaveBeenCalled();
    });

    it("when a turn runs at the confirmation, and shows the summary to copy", async () => {
      let idle = true;
      const harness = createHarness({ idle: () => idle });
      harness.ctx.ui.select.mockImplementation(async () => {
        idle = false;
        return "Yes";
      });

      await expectNoChange(harness);

      expect(harness.ctx.ui.editor).toHaveBeenCalledWith(
        expect.stringContaining("Not compacted"),
        "the secret is 80417",
      );
    });

    it("when the section was compacted away at the confirmation", async () => {
      const harness = createHarness();
      harness.ctx.ui.select.mockImplementation(async () => {
        const last = harness.session.getLeafId()!;
        harness.session.appendCompaction("all of it", last, 100);
        return "Yes";
      });

      await harness.run();

      expect(harness.ctx.navigateTree).not.toHaveBeenCalled();
      expect(harness.ctx.ui.editor).toHaveBeenCalledOnce();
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

    it("when another extension prevents the navigation", async () => {
      const harness = createHarness({ navigationCancelled: true });

      await expectNoChange(harness);

      expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("another extension"),
        "error",
      );
    });
  });

  it.each([
    ["outside the terminal interface", { mode: "rpc" }, "terminal interface"],
    ["while the agent runs", { idle: () => false }, "Wait for the agent"],
  ])("refuses %s", async (_name, options, message) => {
    const harness = createHarness(options);

    await harness.run();

    expect(harness.ctx.ui.custom).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(message),
      "error",
    );
  });

  it("refuses an empty conversation", async () => {
    const harness = createHarness();
    harness.session.resetLeaf();

    await harness.run();

    expect(harness.ctx.ui.custom).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "There are no messages to compact.",
      "error",
    );
  });
});
