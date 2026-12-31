import {
  convertToLlm,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";

const WRITTEN =
  "## Current state\nThe port is 8080.\n\n## Next action\nWait for the user.";
const FIXED =
  "## Current state\nThe port is 9090.\n\n## Next action\nWait for the user.";
const AGREED = "The port: right.\n\nAgreed";
const OBJECTED = "The port: wrong, it is 9090.\n\nNot agreed";
const REVISED = `1. Fixed.\n<summary>\n${FIXED}\n</summary>`;
const SUMMARY_REQUEST = "Write the Markdown handoff";
const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 1,
  cacheWrite: 0,
  totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(text: string, stopReason = "stop") {
  return {
    role: "assistant" as const,
    content: text ? [{ type: "text" as const, text }] : [],
    api: "openai-completions" as const,
    provider: "test",
    model: "test",
    usage: USAGE,
    stopReason: stopReason as "stop",
    timestamp: 0,
  };
}

const pause = () => new Promise((done) => setTimeout(done, 5));
let disposeWidgets = () => {};

function createHarness(
  options: {
    replies?: Array<string | ReturnType<typeof assistant>>;
    settings?: Record<string, unknown>;
    hasUI?: boolean;
    /** Runs while a side conversation waits for its reply. */
    onRequest?: (count: number) => void | Promise<void>;
    contextPercent?: number;
  } = {},
) {
  const session = SessionManager.inMemory("/workspace/test-project");
  session.appendMessage({
    role: "user",
    content: "use port 9090",
    timestamp: 0,
  });
  session.appendMessage(assistant("Done, on port 9090."));

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  let command: any;
  let transformer: any;
  const appendUsage = vi.fn();
  const sendMessage = vi.fn((message: any, _options?: any) => {
    session.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
    emit("message_end", { message: { role: "custom", ...message } });
  });
  vi.spyOn(SettingsManager, "create").mockImplementation(() =>
    SettingsManager.inMemory({
      "pi-supercompact": options.settings ?? {},
    } as any),
  );
  extension({
    on: (name: string, handler: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (_name: string, value: any) => (command = value),
    registerFlag: () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerEntryRenderer: () => {},
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: (value: any) => (transformer = value),
    getFlag: () => undefined,
    getThinkingLevel: () => "off",
    sendMessage,
    appendEntry: () => {},
    getActiveTools: () => [...tools.keys()],
    appendUsage,
  } as unknown as ExtensionAPI);

  const replies = [...(options.replies ?? [AGREED])];
  const requests: any[] = [];
  const widgets = new Map<string, any>();
  disposeWidgets = () => widgets.forEach((widget) => widget?.dispose?.());
  const ctx: any = {
    mode: "tui",
    hasUI: options.hasUI ?? true,
    cwd: "/workspace/test-project",
    model: { provider: "test", id: "test" },
    getContextUsage: () =>
      options.contextPercent === undefined
        ? undefined
        : { tokens: 1, contextWindow: 1, percent: options.contextPercent },
    abort: vi.fn(),
    compact: vi.fn(),
    sessionManager: session,
    isIdle: () => true,
    isProjectTrusted: () => false,
    modelRegistry: {
      streamSimple: vi.fn((_model, context, requestOptions) => {
        requests.push({
          text: JSON.stringify(context.messages),
          options: requestOptions,
        });
        return {
          result: async () => {
            await options.onRequest?.(requests.length);
            const reply = replies.shift() ?? AGREED;
            return typeof reply === "string" ? assistant(reply) : reply;
          },
        };
      }),
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWorkingMessage: vi.fn(),
      setHiddenThinkingLabel: vi.fn(),
      setWidget: vi.fn((key: string, content: any) => {
        widgets.get(key)?.dispose?.();
        widgets.set(
          key,
          typeof content === "function"
            ? content(
                { requestRender: () => {} },
                { fg: (_: string, t: string) => t },
              )
            : undefined,
        );
      }),
    },
  };
  const emit = (name: string, event: any = {}) =>
    (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  const run = (args: string) => command.handler(args, ctx) as Promise<void>;
  const reply = (message: ReturnType<typeof assistant>) => {
    session.appendMessage(message);
    emit("message_end", { message });
  };
  const decide = async (continuation: string) => {
    const call = {
      ...assistant(""),
      content: [
        {
          type: "toolCall" as const,
          id: "decision",
          name: "record_supercompact_decision",
          arguments: { continuation },
        },
      ],
    };
    emit("message_end", { message: call });
    await tools
      .get("record_supercompact_decision")
      .execute("decision", { continuation }, undefined, undefined, ctx);
    emit("agent_settled");
  };
  const write = async (summary = WRITTEN) => {
    reply(assistant(summary));
    emit("agent_settled");
    await pause();
  };
  emit("session_start", { reason: "startup" });
  return {
    ctx,
    session,
    requests,
    appendUsage,
    sendMessage,
    emit,
    run,
    decide,
    write,
    /** `force` up to the summary, with the check after it. */
    force: async (args = "", continuation = "stop") => {
      await run(`force ${args}`.trim());
      await decide(continuation);
      await write();
    },
    callAgentTool: (params: Record<string, unknown>) =>
      tools
        .get("supercompact")
        .execute(
          "call",
          { compactNext: "After the release.", ...params },
          undefined,
          undefined,
          ctx,
        ),
    readWidget: (key = "pi-supercompact:check"): string | undefined =>
      widgets.get(key)?.render(200).join("\n").trim(),
    isHidden: (text: string) =>
      transformer(text, { isStreaming: false }) === "",
    readSentContext: () => {
      const { messages } = session.buildSessionProjection();
      return JSON.stringify(
        convertToLlm(
          emit("context", { messages }).find(Boolean)?.messages ?? messages,
        ),
      );
    },
    /** What Pi does after `ctx.compact()`. */
    compact: () => {
      const preparation = {
        firstKeptEntryId: session.getEntries()[0].id,
        tokensBefore: 1,
      };
      const compaction = emit("session_before_compact", { preparation }).find(
        Boolean,
      )?.compaction;
      const summary = compaction?.summary ?? "Pi's own";
      session.appendCompaction(
        summary,
        preparation.firstKeptEntryId,
        1,
        compaction?.details,
        true,
      );
      emit("session_compact");
      ctx.compact.mock.calls.at(-1)?.[0].onComplete({ summary });
      return compaction;
    },
    readNotices: () =>
      ctx.ui.notify.mock.calls.map(([text]: [string]) => text).join("\n"),
  };
}

describe("check of a full summary", () => {
  afterEach(() => {
    disposeWidgets();
    vi.restoreAllMocks();
  });

  it("carries the agent's last plan over when the user forces it", async () => {
    const harness = createHarness();
    await harness.force();
    harness.compact();
    expect(harness.readSentContext()).not.toContain("## Next compaction");

    const say = (compactNext: string, isError: boolean) => {
      harness.session.appendMessage({
        ...assistant(""),
        content: [
          {
            type: "toolCall",
            id: compactNext,
            name: "supercompact_section",
            arguments: { compactNext },
          },
        ],
      });
      harness.session.appendMessage({
        role: "toolResult",
        toolCallId: compactNext,
        toolName: "supercompact_section",
        content: [],
        isError,
        timestamp: 0,
      });
    };
    say("Between features.", false);
    say("From a refused call.", true);
    await harness.force();
    harness.compact();
    expect(harness.readSentContext()).toContain(
      "Your plan for the next compaction: Between features.",
    );
  });

  it("uses the summary as it is when the checker agrees", async () => {
    const harness = createHarness();

    await harness.force();

    expect(harness.requests).toHaveLength(1);
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
    const compaction = harness.compact();
    expect(compaction.summary).toBe(WRITTEN);
    expect(compaction).not.toHaveProperty("details");
    expect(harness.readWidget()).toBeUndefined();
    expect(harness.appendUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "supercompact-check" }),
    );
  });

  it("gives the checker the conversation without the summary request, and the writer both", async () => {
    const harness = createHarness({ replies: [OBJECTED, REVISED, AGREED] });

    await harness.force("keep the port");

    const [check, revision, recheck] = harness.requests;
    for (const request of [check, recheck]) {
      expect(request.text).toContain("use port 9090");
      expect(request.text).not.toContain(SUMMARY_REQUEST);
    }
    expect(check.text).toContain("Recorded continuation: stop");
    expect(check.text).toContain("Asked to stress: keep the port");
    expect(check.text).not.toContain("Authorized next action");
    expect(revision.text).toContain(SUMMARY_REQUEST);
    expect(revision.text).toContain("wrong, it is 9090");
  });

  it("continues from what was sent for the summary", async () => {
    const harness = createHarness({ replies: [OBJECTED, REVISED, AGREED] });
    await harness.run("force");
    await harness.decide("stop");
    const { messages } = harness.session.buildSessionProjection();
    const added = {
      role: "user",
      content: "only in the request",
      timestamp: 0,
    };
    harness.emit("context_with_system", { messages: [added, ...messages] });

    await harness.write();

    const [check, revision] = harness.requests;
    for (const request of [check, revision]) {
      expect(request.text).toContain("only in the request");
    }
    expect(check.text).not.toContain(SUMMARY_REQUEST);
    expect(revision.text).toContain(SUMMARY_REQUEST);
  });

  it("uses the corrected summary, and hides and drops the first one, also after a restart", async () => {
    const harness = createHarness({ replies: [OBJECTED, REVISED, AGREED] });

    await harness.force();
    expect(harness.isHidden(WRITTEN)).toBe(true);
    expect(harness.compact().summary).toBe(FIXED);

    for (const restart of [false, true]) {
      if (restart) harness.emit("session_start", { reason: "resume" });
      expect(harness.isHidden(WRITTEN)).toBe(true);
      const context = harness.readSentContext();
      expect(context).toContain("9090");
      expect(context).not.toContain("8080");
    }
  });

  it("uses the latest version when they never agree, and says so", async () => {
    const harness = createHarness({
      replies: [OBJECTED, REVISED, OBJECTED, REVISED, OBJECTED],
    });

    await harness.force();

    expect(harness.requests).toHaveLength(5);
    expect(harness.readNotices()).toContain("still objects");
    expect(harness.compact().summary).toBe(FIXED);
  });

  it.each([
    ["the checker fails", [1, 2].map(() => assistant("", "error")), WRITTEN],
    [
      "the checker is cut off",
      [1, 2].map(() => assistant("x", "length")),
      WRITTEN,
    ],
    [
      "a new version has no next action",
      [OBJECTED, ...[1, 2].map(() => "<summary>\nThe port.\n</summary>")],
      WRITTEN,
    ],
    [
      "a later check fails",
      [OBJECTED, REVISED, ...[1, 2].map(() => assistant("", "error"))],
      FIXED,
    ],
  ])("still compacts when %s", async (_name, replies, expected) => {
    const harness = createHarness({ replies });

    await harness.force();

    expect(harness.readNotices()).toContain("could not be fully checked");
    expect(harness.compact().summary).toBe(expected);
  });

  it("checks nothing when the setting is off", async () => {
    const harness = createHarness({ settings: { checkSummary: false } });

    await harness.force();

    expect(harness.requests).toHaveLength(0);
    expect(harness.compact().summary).toBe(WRITTEN);
  });

  it("stays on with a setting that cannot be used", async () => {
    const harness = createHarness({ settings: { checkSummary: "no" } });

    await harness.force();

    expect(harness.readNotices()).toContain(
      "checkSummary must be true or false",
    );
    expect(harness.requests).toHaveLength(1);
  });

  it("works without a UI", async () => {
    const harness = createHarness({ hasUI: false });

    await harness.force();

    expect(harness.ctx.ui.setWidget).not.toHaveBeenCalled();
    expect(harness.compact().summary).toBe(WRITTEN);
  });

  it("goes on with the recorded continuation", async () => {
    const harness = createHarness({ replies: [OBJECTED, REVISED, AGREED] });

    await harness.force("", "continue");
    harness.compact();

    expect(harness.sendMessage.mock.calls.at(-1)).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          continuation: "continue",
          summary: FIXED,
        }),
      }),
      { triggerTurn: true, deliverAs: "steer" },
    ]);
  });

  it("does not check once Pi has compacted by itself", async () => {
    const harness = createHarness();
    await harness.run("force");
    await harness.decide("stop");
    harness.emit("session_compact");

    await harness.write();

    expect(harness.requests).toHaveLength(0);
    expect(harness.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
      "The port is 8080",
    );
  });

  describe("interrupted", () => {
    /** Stops at the first request of the check. */
    async function startCheck(args = "", options = {}) {
      let answer = () => {};
      const waiting = new Promise<void>((done) => (answer = done));
      const harness = createHarness({
        ...options,
        onRequest: (count) => (count === 1 ? waiting : undefined),
      });
      await harness.force(args);
      expect(harness.readWidget()).toMatch(
        /^\S Supercompacting: Checking the summary \(round 1 of up to 3\)\.\.\. \(\/supercompact abort to cancel\)$/,
      );
      const finishCheck = async () => {
        answer();
        await pause();
      };
      return { harness, finishCheck };
    }

    it("starts over after a turn, with a new decision and without another check", async () => {
      const { harness, finishCheck } = await startCheck("--stop keep the port");

      harness.emit("agent_start");
      await finishCheck();
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.ctx.compact).not.toHaveBeenCalled();
      harness.session.appendMessage(assistant("Changed the port."));
      harness.emit("agent_settled");

      const [decision] = harness.sendMessage.mock.calls.at(-1) ?? [];
      expect(decision.customType).toBe("pi-supercompact:decision-request");
      expect(decision.content).toContain("User set --stop");
      await harness.decide("stop");
      expect(harness.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        "keep the port",
      );
      await harness.write(FIXED);

      expect(harness.requests).toHaveLength(1);
      expect(harness.readNotices()).toContain("the summary is not checked");
      expect(harness.compact().summary).toBe(FIXED);
      expect(harness.readSentContext()).not.toContain("8080");
      expect(harness.isHidden(WRITTEN)).toBe(true);
    });

    it("keeps the flag and the context of a prepared run", async () => {
      let answer = () => {};
      const waiting = new Promise<void>((done) => (answer = done));
      const harness = createHarness({ onRequest: () => waiting });
      await harness.run("run --stop keep the port");
      await harness.callAgentTool({
        continuation: "stop",
        nextAction: "Wait for the go.",
      });
      await harness.write();
      expect(harness.requests[0].text).toContain(
        "Authorized next action: Wait for the go.",
      );

      harness.emit("agent_start");
      harness.emit("agent_settled");
      answer();
      await pause();

      expect(harness.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        "User set --stop",
      );
      expect(harness.readSentContext()).not.toContain(
        "Prepare the active work for compaction",
      );
      await harness.decide("stop");
      expect(harness.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        "keep the port",
      );
    });

    it("lets no other supercompaction start during that turn", async () => {
      const { harness } = await startCheck("", {
        contextPercent: 95,
        settings: { agentRequestsAllowed: true, automatic: { enabled: true } },
      });
      harness.emit("agent_start");
      const sent = harness.sendMessage.mock.calls.length;

      await expect(
        harness.callAgentTool({ continuation: "stop", nextAction: "Wait." }),
      ).rejects.toThrow("already in progress");
      harness.emit("turn_end");

      expect(harness.sendMessage).toHaveBeenCalledTimes(sent);
    });

    it("does not start over when Pi compacts during that turn", async () => {
      const { harness, finishCheck } = await startCheck();
      harness.emit("agent_start");
      const sent = harness.sendMessage.mock.calls.length;

      harness.emit("session_compact");
      harness.emit("agent_settled");
      await finishCheck();

      expect(harness.sendMessage).toHaveBeenCalledTimes(sent);
      expect(harness.ctx.compact).not.toHaveBeenCalled();
      expect(harness.readNotices()).toContain("does not start over");
      expect(harness.isHidden(WRITTEN)).toBe(false);
    });

    it.each([
      ["during the check", false],
      ["during the turn after it", true],
    ])("is over when the user aborts %s", async (_name, turnStarted) => {
      const { harness, finishCheck } = await startCheck();
      if (turnStarted) harness.emit("agent_start");

      await harness.run("abort");
      await finishCheck();
      harness.emit("agent_settled");

      expect(harness.ctx.compact).not.toHaveBeenCalled();
      // The user's own turn goes on.
      expect(harness.ctx.abort).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.isHidden(WRITTEN)).toBe(false);
      expect(harness.ctx.ui.setHiddenThinkingLabel).toHaveBeenCalled();
    });

    it.each([
      ["the turn that interrupted it", false],
      ["the decision after the restart", true],
    ])(
      "shows the summary again after Escape during %s",
      async (_name, restarted) => {
        const { harness, finishCheck } = await startCheck();
        harness.emit("agent_start");
        await finishCheck();
        if (restarted) harness.emit("agent_settled");
        expect(harness.isHidden(WRITTEN)).toBe(true);
        harness.ctx.ui.setHiddenThinkingLabel.mockClear();

        harness.emit("message_end", { message: assistant("", "aborted") });
        harness.emit("agent_settled");

        expect(harness.isHidden(WRITTEN)).toBe(false);
        expect(harness.ctx.ui.setHiddenThinkingLabel).toHaveBeenCalled();
        expect(harness.ctx.compact).not.toHaveBeenCalled();
      },
    );

    it("shows the summary again when it cannot start over", async () => {
      const { harness, finishCheck } = await startCheck();
      harness.emit("agent_start");
      await finishCheck();
      harness.sendMessage.mockImplementationOnce(() => {
        throw new Error("queue is full");
      });
      harness.ctx.ui.setHiddenThinkingLabel.mockClear();

      harness.emit("agent_settled");

      expect(harness.readNotices()).toContain("queue is full");
      expect(harness.isHidden(WRITTEN)).toBe(false);
      expect(harness.ctx.ui.setHiddenThinkingLabel).toHaveBeenCalled();
    });

    it("is over when the user goes elsewhere in the tree", async () => {
      const { harness, finishCheck } = await startCheck();

      harness.emit("session_tree");
      await finishCheck();

      expect(harness.ctx.compact).not.toHaveBeenCalled();
      expect(harness.readNotices()).toContain("the conversation has changed");
      await harness.run("force");
      expect(harness.readNotices()).not.toContain("already in progress");
    });

    it("finishes with the written summary when the user compacts", async () => {
      const { harness, finishCheck } = await startCheck();

      harness.emit("session_compact");
      await finishCheck();

      expect(harness.ctx.compact).not.toHaveBeenCalled();
      expect(harness.readWidget()).toBeUndefined();
      expect(harness.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
        customType: "pi-supercompact:context",
        content: expect.stringContaining("The port is 8080"),
      });
    });

    it("touches nothing after the session has ended", async () => {
      const { harness, finishCheck } = await startCheck();

      harness.emit("session_shutdown");
      harness.ctx.ui.notify.mockClear();
      harness.ctx.ui.setWidget.mockClear();
      await finishCheck();

      expect(harness.appendUsage).not.toHaveBeenCalled();
      expect(harness.ctx.compact).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).not.toHaveBeenCalled();
      expect(harness.ctx.ui.setWidget).not.toHaveBeenCalled();
    });
  });
});
