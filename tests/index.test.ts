import {
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import extension, {
  buildContinuationMessage,
  buildDecisionPrompt,
  buildSummaryPrompt,
  resolveConfiguredPolicy,
} from "../src/index.js";

type Handler = (event: any, ctx: any) => any;

const RUN_REQUEST_TYPE = "pi-supercompact:section-request";
const DECISION_REQUEST_TYPE = "pi-supercompact:decision-request";
const SUMMARY_REQUEST_TYPE = "pi-supercompact:summary-request";
const CONTEXT_MESSAGE_TYPE = "pi-supercompact:context";
const CONTINUATION_OUTCOME_ENTRY_TYPE = "pi-supercompact:continuation-outcome";
const SESSION_CHOICES = Symbol.for(
  "arcanemachine.pi-supercompact.session-choices",
);
const DECISION_TOOL_NAME = "record_supercompact_decision";
/** The tool that the agent compacts with. */
const AGENT_TOOL_NAME = "supercompact_section";
const PROJECT_CWD = "/workspace/test-project";

interface HarnessOptions {
  idle?: boolean;
  hasUI?: boolean;
  allowDecisionTool?: boolean;
  allowAgentTool?: boolean;
  projectTrusted?: boolean;
  globalConfig?: string;
  projectConfig?: string;
  flags?: Record<string, boolean>;
  contextUsage?:
    | { tokens: number | null; contextWindow: number; percent: number | null }
    | undefined;
  settingsErrors?: Array<{ scope: "global" | "project"; error: Error }>;
}

function settingsObject(config: string | undefined): unknown {
  if (config === undefined) return {};
  try {
    return { "pi-supercompact": JSON.parse(config) };
  } catch {
    return config;
  }
}

function createHarness(options: HarnessOptions = {}) {
  delete (globalThis as any)[SESSION_CHOICES];
  const globalSettings = settingsObject(options.globalConfig) as any;
  // These tests are about the workflow around the summary, not its check.
  if (globalSettings && typeof globalSettings === "object") {
    const namespace = globalSettings["pi-supercompact"] ?? {};
    if (typeof namespace === "object" && !Array.isArray(namespace)) {
      globalSettings["pi-supercompact"] = { checkSummary: false, ...namespace };
    }
  }
  const projectSettings = settingsObject(options.projectConfig);
  const manager = {
    drainErrors: vi.fn(() => options.settingsErrors ?? []),
    getGlobalSettings: vi.fn(() => globalSettings),
    getProjectSettings: vi.fn(() => projectSettings),
  };
  const createSettingsManager = SettingsManager.create as any;
  if (vi.isMockFunction(createSettingsManager)) {
    createSettingsManager.mockImplementation(() => manager);
  } else {
    vi.spyOn(SettingsManager, "create").mockImplementation(
      () => manager as any,
    );
  }

  const handlers = new Map<string, Handler>();
  const commands = new Map<string, any>();
  const flags = new Map<string, boolean>(Object.entries(options.flags ?? {}));
  let contextUsage = options.contextUsage;
  let entryRenderer: any;
  let transformer: any;
  const tools = new Map<string, any>();
  const sessionEntries: any[] = [];
  let activeTools = ["read", "bash"];
  const sendMessage = vi.fn();
  const appendEntry = vi.fn((customType: string, data: unknown) => {
    sessionEntries.push({ type: "custom", customType, data });
  });

  const pi = {
    on: vi.fn((event: string, handler: Handler) =>
      handlers.set(event, handler),
    ),
    registerCommand: vi.fn((name: string, value: any) => {
      commands.set(name, value);
    }),
    registerFlag: vi.fn(),
    getFlag: vi.fn((name: string) => flags.get(name)),
    registerTool: vi.fn((value: any) => {
      tools.set(value.name, value);
      if (!activeTools.includes(value.name)) activeTools.push(value.name);
      if (
        (options.allowDecisionTool === false &&
          value.name === DECISION_TOOL_NAME) ||
        (options.allowAgentTool === false && value.name === AGENT_TOOL_NAME)
      ) {
        activeTools = activeTools.filter((name) => name !== value.name);
      }
    }),
    registerMarkdownTransformer: vi.fn((value: any, transformerOptions) => {
      expect(transformerOptions).toEqual({ messageTypes: ["assistant"] });
      transformer = value;
    }),
    registerEntryRenderer: vi.fn((type: string, renderer: any) => {
      if (type === CONTINUATION_OUTCOME_ENTRY_TYPE) entryRenderer = renderer;
    }),
    appendEntry,
    getActiveTools: vi.fn(() => [...activeTools]),
    setActiveTools: vi.fn((toolNames: string[]) => {
      activeTools = toolNames.filter(
        (toolName) =>
          !(
            options.allowDecisionTool === false &&
            toolName === DECISION_TOOL_NAME
          ) &&
          !(options.allowAgentTool === false && toolName === AGENT_TOOL_NAME),
      );
    }),
    sendMessage,
  } as unknown as ExtensionAPI;

  const session = SessionManager.inMemory(PROJECT_CWD);
  // Long enough that the agent has something to pick from.
  for (const answer of ["an answer ".repeat(9000), "a ".repeat(45000)]) {
    session.appendMessage({ role: "user", content: "a request", timestamp: 0 });
    session.appendMessage(assistantMessage(answer).message as any);
  }

  const ctx = {
    cwd: PROJECT_CWD,
    mode: "tui",
    model: { provider: "test", id: "test" },
    hasUI: options.hasUI ?? true,
    isProjectTrusted: vi.fn(() => options.projectTrusted ?? true),
    isIdle: vi.fn(() => options.idle ?? true),
    sessionManager: Object.assign(session, {
      getBranch: vi.fn(() => [...sessionEntries]),
      getEntries: vi.fn(() => [...sessionEntries]),
      getSessionFile: vi.fn((): string | undefined => "/sessions/test.jsonl"),
    }),
    ui: {
      setWidget: vi.fn(),
      notify: vi.fn(),
      select: vi.fn(),
      editor: vi.fn(),
      setStatus: vi.fn(),
      setWorkingMessage: vi.fn(),
      setHiddenThinkingLabel: vi.fn(),
    },
    compact: vi.fn(),
    abort: vi.fn(),
    getContextUsage: vi.fn(() => contextUsage),
  };

  extension(pi);
  handlers.get("session_start")?.({ reason: "startup" }, ctx);

  return {
    pi: pi as any,
    ctx,
    handlers,
    command: () => commands.get("supercompact"),
    setContextUsage: (
      usage:
        | {
            tokens: number | null;
            contextWindow: number;
            percent: number | null;
          }
        | undefined,
    ) => {
      contextUsage = usage;
    },
    triggerTurnEnd: (outcome = "completed") =>
      handlers.get("turn_end")?.({ outcome }, ctx),
    decisionTool: () => {
      const tool = tools.get(DECISION_TOOL_NAME);
      if (!tool) throw new Error("decision tool not registered");
      return tool;
    },
    agentTool: () => {
      const tool = tools.get(AGENT_TOOL_NAME);
      if (!tool) throw new Error("agent tool not registered");
      return tool;
    },
    activeTools: () => [...activeTools],
    excludeTool: (toolName: string) => {
      activeTools = activeTools.filter((name) => name !== toolName);
    },
    registeredTools: () => [...tools.values()],
    entryRenderer: () => entryRenderer,
    shown: (text: string, isStreaming = false): string =>
      transformer(text, { messageType: "assistant", isStreaming }),
    sessionEntries,
    flags: () => flags,
    messages: (customType: string) =>
      sendMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message.customType === customType),
    messageCalls: (customType: string) =>
      sendMessage.mock.calls.filter(
        ([message]) => message.customType === customType,
      ),
  };
}

function customMessage(requestMessage: any) {
  return {
    message: {
      role: "custom",
      customType: requestMessage.customType,
      content: requestMessage.content,
      display: false,
      details: requestMessage.details,
      timestamp: Date.now(),
    },
  };
}

function assistantMessage(
  text: string,
  toolCalls: Array<{
    id: string;
    name?: string;
    arguments?: Record<string, unknown>;
  }> = [],
  stopReason = "stop",
) {
  return {
    message: {
      role: "assistant",
      content: [
        ...(text ? [{ type: "text", text }] : []),
        ...toolCalls.map((call) => ({
          type: "toolCall",
          id: call.id,
          name: call.name ?? DECISION_TOOL_NAME,
          arguments: call.arguments ?? { continuation: "continue" },
        })),
      ],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      },
      stopReason,
      timestamp: Date.now(),
    },
  };
}

function toolResultMessage(
  toolCallId: string,
  options: { isError?: boolean; toolName?: string } = {},
) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: options.toolName ?? DECISION_TOOL_NAME,
    content: [{ type: "text", text: options.isError ? "Invalid" : "Recorded" }],
    details: {},
    isError: options.isError ?? false,
    timestamp: Date.now(),
  };
}

async function startRun(
  harness: ReturnType<typeof createHarness>,
  extraContext = "",
  continuationOverride?: "continue" | "stop",
) {
  const flag = continuationOverride ? ` --${continuationOverride}` : "";
  const context = extraContext ? ` ${extraContext}` : "";
  await harness.command().handler(`run${flag}${context}`, harness.ctx);
  const message = harness.messages(RUN_REQUEST_TYPE).at(-1);
  if (!message) throw new Error("request not sent");
  return message;
}

/** Fails if the agent may not compact. */
async function requestList(harness: ReturnType<typeof createHarness>) {
  return harness
    .agentTool()
    .execute("agent-1", {}, undefined, undefined, harness.ctx);
}

async function executeDecision(
  harness: ReturnType<typeof createHarness>,
  continuation: "continue" | "stop",
  toolCallId = "decision-1",
) {
  return harness
    .decisionTool()
    .execute(toolCallId, { continuation }, undefined, undefined, harness.ctx);
}

async function beginDecision(harness: ReturnType<typeof createHarness>) {
  const message = harness.messages(DECISION_REQUEST_TYPE).at(-1);
  if (!message) throw new Error("decision request not sent");
  harness.handlers.get("message_end")?.(customMessage(message), harness.ctx);
  return message;
}

async function recordDecision(
  harness: ReturnType<typeof createHarness>,
  continuation: "continue" | "stop",
  toolCallId = "decision-1",
) {
  harness.handlers.get("message_end")?.(
    assistantMessage("", [{ id: toolCallId, arguments: { continuation } }]),
    harness.ctx,
  );
  const result = await executeDecision(harness, continuation, toolCallId);
  harness.handlers.get("agent_settled")?.({}, harness.ctx);
  const summary = harness.messages(SUMMARY_REQUEST_TYPE).at(-1);
  if (!summary) throw new Error("summary request not sent");
  harness.handlers.get("message_end")?.(customMessage(summary), harness.ctx);
  return result;
}

async function beginForceSummary(
  harness: ReturnType<typeof createHarness>,
  extraContext = "",
  continuation: "continue" | "stop" = "stop",
  continuationOverride?: "continue" | "stop",
) {
  const flag = continuationOverride ? ` --${continuationOverride}` : "";
  const context = extraContext ? ` ${extraContext}` : "";
  await harness.command().handler(`force${flag}${context}`, harness.ctx);
  await beginDecision(harness);
  await recordDecision(harness, continuation);
  const message = harness.messages(SUMMARY_REQUEST_TYPE).at(-1);
  if (!message) throw new Error("summary request not sent");
  return message;
}

async function recordSummaryDecision(
  harness: ReturnType<typeof createHarness>,
  _continuation: "continue" | "stop" = "stop",
  options: { text?: string; toolCallId?: string } = {},
) {
  harness.handlers.get("message_end")?.(
    assistantMessage(options.text ?? "## State\nCanonical handoff."),
    harness.ctx,
  );
}

async function compactSuccessfully(
  harness: ReturnType<typeof createHarness>,
  continuation: "continue" | "stop" = "stop",
) {
  await recordSummaryDecision(harness, continuation);
  harness.handlers.get("agent_settled")?.({}, harness.ctx);
  harness.ctx.compact.mock.calls.at(-1)?.[0].onComplete({});
}

async function finishQueuedSupercompact(
  harness: ReturnType<typeof createHarness>,
) {
  if (harness.messages(DECISION_REQUEST_TYPE).length > 0) {
    await beginDecision(harness);
    await recordDecision(harness, "stop");
  } else {
    const summary = harness.messages(SUMMARY_REQUEST_TYPE).at(-1);
    if (!summary) throw new Error("summary request not sent");
    harness.handlers.get("message_end")?.(customMessage(summary), harness.ctx);
  }
  await compactSuccessfully(harness);
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** Picks an entry by its name, in this dialog and the next ones. */
function pickFromMenu(
  harness: ReturnType<typeof createHarness>,
  ...names: string[]
) {
  harness.ctx.ui.select.mockImplementation(
    async (_title: string, items: string[]) => {
      const name = names.shift();
      return items.find((item) => item.startsWith(`${name}: `));
    },
  );
}

describe("commands and menu", () => {
  it("1. bare command opens the consolidated menu", async () => {
    const harness = createHarness();
    expect(harness.pi.registerCommand).toHaveBeenCalledWith(
      "supercompact",
      expect.anything(),
    );
    expect(harness.pi.registerCommand).not.toHaveBeenCalledWith(
      "supercompact-auto",
      expect.anything(),
    );
    expect(harness.command().description).toBe(
      "Summarize parts of the conversation to free up context",
    );
    harness.ctx.ui.select.mockResolvedValue(undefined);

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.select).toHaveBeenCalledWith("Supercompact", [
      "abort: Cancel a compaction being prepared or running",
      "agent-driven: Control whether the agent may compact on its own",
      "auto-when-full: Compact automatically when the context is nearly full",
      "force: Summarize the full conversation now; no wrap-up or undo",
      "run: Wrap up and summarize earlier topics in the background",
      "section: Pick specific messages to replace with a summary",
      "status: Show compaction settings and activity",
      "undo: Restore messages replaced by the latest run or section",
    ]);
  });

  it("selecting allow in the menu enables the session mode", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "agent-driven", "allow");

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );
    await requestList(harness);
  });

  it("selecting one-shot allow in the menu arms one request", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "agent-driven", "allow-once");

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow-once 🗜️ ",
    );
    const result = await requestList(harness);
    expect(result.content[0].text).toContain("Each number is a message");
  });

  it("2. menu run opens the editor and starts preparation only", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "run");
    harness.ctx.ui.editor.mockResolvedValue("focus on context");

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.editor).toHaveBeenCalledOnce();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
  });

  it("3. menu force opens the editor and starts the decision phase immediately", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "force");
    harness.ctx.ui.editor.mockResolvedValue("force context");

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.editor).toHaveBeenCalledOnce();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
    await beginDecision(harness);
    await recordDecision(harness, "stop");
    expect(harness.messages(SUMMARY_REQUEST_TYPE)[0].content).toContain(
      "force context",
    );
  });

  it("4. explicit run accepts multiline extra context", async () => {
    const harness = createHarness();
    await harness.command().handler("run first line\nsecond line", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)[0].content).toContain(
      "first line\nsecond line",
    );
  });

  it("5. explicit force accepts multiline extra context", async () => {
    const harness = createHarness();
    await harness
      .command()
      .handler("force first line\nsecond line", harness.ctx);
    await beginDecision(harness);
    await recordDecision(harness, "stop");
    expect(harness.messages(SUMMARY_REQUEST_TYPE)[0].content).toContain(
      "first line\nsecond line",
    );
  });

  it("accepts a leading continuation flag before extra context", async () => {
    const run = createHarness();
    await startRun(run, "preserve context", "stop");
    expect(run.messages(RUN_REQUEST_TYPE)[0].content).toContain(
      "The user set --stop",
    );
    expect(run.messages(RUN_REQUEST_TYPE)[0].content).toContain(
      "preserve context",
    );

    const force = createHarness();
    await force
      .command()
      .handler("force --continue preserve context", force.ctx);
    expect(force.messages(DECISION_REQUEST_TYPE)[0].content).toContain(
      "User set --continue",
    );
    await beginDecision(force);
    await recordDecision(force, "continue");
    expect(force.messages(SUMMARY_REQUEST_TYPE)[0].content).toContain(
      "preserve context",
    );
  });

  it("shows flag behavior alongside run and force notifications", async () => {
    const run = createHarness();
    await run
      .command()
      .handler("run --stop do not do anything after compaction", run.ctx);
    expect(run.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Supercompaction started.\nContinuation override: --stop (wait after compaction).\nExtra instructions: do not do anything after compaction",
      "info",
    );

    const force = createHarness();
    await force
      .command()
      .handler("force --continue preserve the active objective", force.ctx);
    expect(force.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Continuation override: --continue (continue authorized work after compaction).\nExtra instructions: preserve the active objective",
      "info",
    );
    const shorthandStop = createHarness();
    await shorthandStop
      .command()
      .handler("run -s do not do anything after compaction", shorthandStop.ctx);
    expect(shorthandStop.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Supercompaction started.\nContinuation override: --stop (wait after compaction).\nExtra instructions: do not do anything after compaction",
      "info",
    );

    const shorthandContinue = createHarness();
    await shorthandContinue
      .command()
      .handler("force -c preserve the active objective", shorthandContinue.ctx);
    expect(shorthandContinue.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Continuation override: --continue (continue authorized work after compaction).\nExtra instructions: preserve the active objective",
      "info",
    );
  });

  it("rejects conflicting or unknown leading continuation flags", async () => {
    const harness = createHarness();
    for (const command of [
      "run --stop --continue",
      "force --continue --stop context",
      "run --unknown context",
      "force --unknown context",
      "run -x context",
      "force -s -c context",
    ]) {
      await harness.command().handler(command, harness.ctx);
    }
    expect(harness.pi.sendMessage).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Usage: /supercompact <command>"),
      "error",
    );
  });

  describe("completion", () => {
    const complete = (prefix: string) =>
      createHarness()
        .command()
        .getArgumentCompletions(prefix)
        ?.map((item: { value: string }) => item.value);

    it("shows only the commands first, in alphabetical order", () => {
      const names = [
        "abort",
        "agent-driven",
        "auto-when-full",
        "force",
        "run",
        "section",
        "status",
        "undo",
      ];
      expect(complete("")).toEqual(names);
      expect([...names].sort()).toEqual(names);
      expect(complete("a")).toEqual([
        "abort",
        "agent-driven",
        "auto-when-full",
      ]);
      expect(complete("status")).toEqual(["status"]);
    });

    it("shows the options after a space", () => {
      expect(
        createHarness().command().getArgumentCompletions("status "),
      ).toEqual([
        {
          value: "status hide",
          label: "hide",
          description: "Hide supercompact status in Pi's footer",
        },
        {
          value: "status show",
          label: "show",
          description: "Show supercompact status in Pi's footer",
        },
      ]);
      expect(complete("agent-driven ")).toEqual([
        "agent-driven allow",
        "agent-driven allow-once",
        "agent-driven deny",
      ]);
      expect(complete("auto-when-full ")).toEqual([
        "auto-when-full off",
        "auto-when-full on",
      ]);
      expect(complete("run ")).toEqual(["run --continue", "run --stop"]);
      expect(complete("force --s")).toEqual(["force --stop"]);
      expect(complete("section -")).toEqual(["section --agent"]);
    });

    it("closes when nothing is left to complete", () => {
      for (const prefix of [
        "undo",
        "abort ",
        "status show",
        "run -c",
        "run keep the names",
        "nothing ",
        "nothing",
      ]) {
        expect(complete(prefix)).toBeUndefined();
      }
      // It is also the start of another one.
      expect(complete("agent-driven allow")).toHaveLength(2);
    });
  });

  it("asks for the option when it is missing", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "on");
    await harness.command().handler("auto-when-full", harness.ctx);
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      "auto-when-full is on during this session.",
      "info",
    );
  });

  it("7. removed, malformed, and legacy commands report the new usage without changing state", async () => {
    const harness = createHarness();
    for (const command of [
      "enable",
      "allow",
      "auto-enable",
      "agent-driven-allow",
      "agent-driven allow extra",
      "auto-when-full maybe",
      "section --undo",
      "section --agents",
      "status maybe",
      "abort extra",
      "undo extra",
      "legacy bare context",
    ]) {
      harness.ctx.ui.notify.mockClear();
      await harness.command().handler(command, harness.ctx);
      expect(harness.ctx.ui.notify, command).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Usage: /supercompact <command>"),
        "error",
      );
    }
    expect(harness.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("8. run and force work headlessly while the menu requires UI", async () => {
    const harness = createHarness({ hasUI: false });
    await harness.command().handler("", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(0);

    await harness.command().handler("run", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);

    await harness.command().handler("force headless", harness.ctx);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
  });
});

describe("configuration and live-session permission", () => {
  it("deep-merges nested project automatic settings", () => {
    expect(
      resolveConfiguredPolicy(
        {
          "pi-supercompact": {
            agentRequestsAllowed: true,
            automatic: {
              enabled: true,
              prepareAtPercent: 70,
              forceAtPercent: 90,
            },
          },
        },
        {
          "pi-supercompact": {
            automatic: { prepareAtPercent: 75 },
          },
        },
        true,
      ),
    ).toEqual({
      isSet: { permission: true, automatic: true },
      permission: "allowed-noconfirm",
      automatic: {
        enabled: true,
        prepareAtPercent: 75,
        forceAtPercent: 90,
      },
      reviewSections: false,
      checkSummary: true,
      showStatus: true,
      hideCompacted: true,
    });
  });

  it("ignores an untrusted project namespace", () => {
    expect(
      resolveConfiguredPolicy(
        { "pi-supercompact": { agentRequestsAllowed: true } },
        { "pi-supercompact": { agentRequestsAllowed: false } },
        false,
      ).permission,
    ).toBe("allowed-noconfirm");
  });

  it("keeps automatic compaction off, and the other settings, when only a threshold is set", () => {
    expect(
      resolveConfiguredPolicy(
        {
          "pi-supercompact": {
            agentRequestsAllowed: true,
            automatic: { prepareAtPercent: 70 },
          },
        },
        {},
        false,
      ),
    ).toEqual({
      isSet: { permission: true, automatic: false },
      permission: "allowed-noconfirm",
      automatic: {
        enabled: false,
        prepareAtPercent: 70,
        forceAtPercent: 90,
      },
      reviewSections: false,
      checkSummary: true,
      showStatus: true,
      hideCompacted: true,
    });
  });

  it("inherits enabled for a partial trusted project automatic namespace", () => {
    expect(
      resolveConfiguredPolicy(
        {
          "pi-supercompact": {
            automatic: {
              enabled: true,
              prepareAtPercent: 70,
              forceAtPercent: 90,
            },
          },
        },
        { "pi-supercompact": { automatic: { prepareAtPercent: 75 } } },
        true,
      ).automatic,
    ).toEqual({
      enabled: true,
      prepareAtPercent: 75,
      forceAtPercent: 90,
    });
  });

  it("ignores the removed legacy supercompact namespace", () => {
    expect(
      resolveConfiguredPolicy(
        {
          "pi-supercompact": {
            supercompact: {
              enabled: true,
              thresholdPercent: 70,
              forceThresholdPercent: 90,
            },
          },
        },
        {},
        true,
      ),
    ).toEqual({
      isSet: { permission: false, automatic: false },
      permission: "denied",
      automatic: {
        enabled: false,
        prepareAtPercent: 80,
        forceAtPercent: 90,
      },
      reviewSections: false,
      checkSummary: true,
      showStatus: true,
      hideCompacted: true,
    });
  });

  it("fails closed when SettingsManager reports malformed settings", async () => {
    const harness = createHarness({
      settingsErrors: [{ scope: "global", error: new Error("malformed JSON") }],
    });
    await expect(requestList(harness)).rejects.toThrow(
      "needs the user's permission",
    );
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("unable to load settings"),
      "warning",
    );
  });

  it("9. missing config defaults to denied while all schemas stay active", async () => {
    const harness = createHarness();
    expect(harness.activeTools()).toEqual([
      "read",
      "bash",
      DECISION_TOOL_NAME,
      AGENT_TOOL_NAME,
    ]);
    await expect(requestList(harness)).rejects.toThrow(
      /\/supercompact (run|agent-driven allow(?:-once)?)/,
    );
  });

  it("does not let the agent compact by itself if settings want a confirmation", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
      projectConfig: '{"agentRequestsRequireConfirmation":true}',
    });
    await expect(requestList(harness)).rejects.toThrow(
      "needs the user's permission",
    );

    await harness.command().handler("agent-driven allow", harness.ctx);
    await expect(requestList(harness)).resolves.toBeTruthy();
  });

  it("10. global true and false control permission, not schemas", async () => {
    const allowed = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    const denied = createHarness({
      globalConfig: '{"agentRequestsAllowed":false}',
    });
    expect(allowed.activeTools()).toEqual(denied.activeTools());
    await expect(requestList(allowed)).resolves.toBeTruthy();
    await expect(requestList(denied)).rejects.toThrow(
      "needs the user's permission",
    );
  });

  it("11. trusted project permission overrides global permission", async () => {
    const allowed = createHarness({
      globalConfig: '{"agentRequestsAllowed":false}',
      projectConfig: '{"agentRequestsAllowed":true}',
    });
    const denied = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
      projectConfig: '{"agentRequestsAllowed":false}',
    });
    await expect(requestList(allowed)).resolves.toBeTruthy();
    await expect(requestList(denied)).rejects.toThrow(
      "needs the user's permission",
    );
    expect(allowed.activeTools()).toEqual(denied.activeTools());
  });

  it("12. untrusted project config is ignored", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
      projectConfig: '{"agentRequestsAllowed":false}',
      projectTrusted: false,
    });
    await expect(requestList(harness)).resolves.toBeTruthy();
  });

  it("13. invalid and unrecognized permission config fail closed", async () => {
    const invalid = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
      projectConfig: '{"agentRequestsAllowed":"yes"}',
    });
    const unrecognized = createHarness({
      globalConfig: '{"unrecognizedPermission":true}',
    });
    await expect(requestList(invalid)).rejects.toThrow(
      "needs the user's permission",
    );
    await expect(requestList(unrecognized)).rejects.toThrow(
      "needs the user's permission",
    );
    expect(invalid.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring invalid supercompact config"),
      "warning",
    );
    expect(invalid.activeTools()).toEqual(unrecognized.activeTools());
  });

  it("14. allow overrides configured false only in memory", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":false}',
    });
    const reads = (SettingsManager.create as any).mock.calls.length;
    await harness.command().handler("agent-driven allow", harness.ctx);
    expect((SettingsManager.create as any).mock.calls).toHaveLength(reads);
    await expect(requestList(harness)).resolves.toBeTruthy();
  });

  it("15. deny overrides configured true only in memory", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    const reads = (SettingsManager.create as any).mock.calls.length;
    await harness.command().handler("agent-driven deny", harness.ctx);
    expect((SettingsManager.create as any).mock.calls).toHaveLength(reads);
    await expect(requestList(harness)).rejects.toThrow(
      "needs the user's permission",
    );
  });

  it("16. non-reload session initialization discards overrides and reapplies config", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    await harness.command().handler("agent-driven deny", harness.ctx);
    await expect(requestList(harness)).rejects.toThrow(
      "needs the user's permission",
    );
    harness.handlers.get("session_start")?.({ reason: "resume" }, harness.ctx);
    await expect(requestList(harness)).resolves.toBeTruthy();
  });

  it("17. repeated allow and deny keep stable, unique schemas", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await harness.command().handler("agent-driven allow", harness.ctx);
    await harness.command().handler("agent-driven allow", harness.ctx);
    await harness.command().handler("agent-driven deny", harness.ctx);
    await harness.command().handler("agent-driven deny", harness.ctx);
    expect(harness.activeTools()).toEqual(initialTools);
    expect(
      harness.activeTools().filter((name) => name === AGENT_TOOL_NAME),
    ).toHaveLength(1);
    expect(
      harness.activeTools().filter((name) => name === DECISION_TOOL_NAME),
    ).toHaveLength(1);
    expect(harness.pi.setActiveTools).not.toHaveBeenCalled();
  });

  it("shows permission status only for explicit live-session overrides", async () => {
    const harness = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });

    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      undefined,
    );

    await harness.command().handler("agent-driven deny", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      undefined,
    );

    await harness.command().handler("agent-driven allow", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );

    await harness.command().handler("agent-driven deny", harness.ctx);
    await harness.command().handler("agent-driven allow", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );
  });

  it("fails closed for invalid agent confirmation settings", async () => {
    for (const invalidProperty of ["agentRequestsRequireConfirmation"]) {
      const harness = createHarness({
        globalConfig: JSON.stringify({
          agentRequestsAllowed: true,
          [invalidProperty]: "no",
        }),
      });
      await expect(requestList(harness)).rejects.toThrow(
        "needs the user's permission",
      );
      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(`${invalidProperty} must be true or false`),
        "warning",
      );
    }
  });
});

describe("session-only no-confirm permission", () => {
  it("keeps allow dialog-free and deny revokes the session permission", async () => {
    const allowed = createHarness();
    await allowed.command().handler("agent-driven allow", allowed.ctx);
    await allowed.command().handler("agent-driven allow", allowed.ctx);
    await requestList(allowed);

    const deniedNoConfirm = createHarness();
    await deniedNoConfirm
      .command()
      .handler("agent-driven allow", deniedNoConfirm.ctx);
    await deniedNoConfirm
      .command()
      .handler("agent-driven deny", deniedNoConfirm.ctx);
    await expect(requestList(deniedNoConfirm)).rejects.toThrow(
      "needs the user's permission",
    );

    const deniedAllowed = createHarness();
    await deniedAllowed
      .command()
      .handler("agent-driven allow", deniedAllowed.ctx);
    await deniedAllowed
      .command()
      .handler("agent-driven deny", deniedAllowed.ctx);
    await expect(requestList(deniedAllowed)).rejects.toThrow(
      "needs the user's permission",
    );
  });

  it("restores each explicit session mode and its status after reload", async () => {
    const noConfirm = createHarness({
      globalConfig: '{"agentRequestsAllowed":false}',
    });
    await noConfirm.command().handler("agent-driven allow", noConfirm.ctx);
    noConfirm.handlers.get("session_start")?.(
      { reason: "reload" },
      noConfirm.ctx,
    );
    await requestList(noConfirm);
    expect(noConfirm.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );

    const denied = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    await denied.command().handler("agent-driven deny", denied.ctx);
    denied.handlers.get("session_start")?.({ reason: "reload" }, denied.ctx);
    await expect(requestList(denied)).rejects.toThrow(
      "needs the user's permission",
    );
    expect(denied.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      undefined,
    );

    // A choice does not come back when its session is opened again later.
    const start = (reason: string) =>
      denied.handlers.get("session_start")?.({ reason }, denied.ctx);
    start("resume");
    start("reload");
    await requestList(denied);
    expect(denied.pi.appendEntry).not.toHaveBeenCalled();
  });
});

describe("one-shot no-confirm permission", () => {
  it("warns and does not arm when effective permission already skips confirmation", async () => {
    const configured = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    await configured
      .command()
      .handler("agent-driven allow-once", configured.ctx);
    expect(configured.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("may already compact"),
      "warning",
    );
    expect(configured.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      undefined,
    );
    await expect(requestList(configured)).resolves.toBeTruthy();

    const liveSession = createHarness();
    await liveSession.command().handler("agent-driven allow", liveSession.ctx);
    await liveSession
      .command()
      .handler("agent-driven allow-once", liveSession.ctx);
    expect(liveSession.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("may already compact"),
      "warning",
    );
    expect(liveSession.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );
    await expect(requestList(liveSession)).resolves.toBeTruthy();

    const overriddenConfig = createHarness({
      globalConfig: '{"agentRequestsAllowed":true}',
    });
    await overriddenConfig
      .command()
      .handler("agent-driven deny", overriddenConfig.ctx);
    await overriddenConfig
      .command()
      .handler("agent-driven allow-once", overriddenConfig.ctx);
    expect(overriddenConfig.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow-once 🗜️ ",
    );
  });

  it("does not arm while another workflow is active", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);
    await harness.command().handler("agent-driven allow-once", harness.ctx);
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("already under way"),
      "warning",
    );
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
  });

  it("abort, agent-driven denial, and superseding commands clear an unused grant", async () => {
    const aborted = createHarness();
    await aborted.command().handler("agent-driven allow-once", aborted.ctx);
    await aborted.command().handler("abort", aborted.ctx);
    expect(aborted.ctx.ui.notify).toHaveBeenLastCalledWith(
      "The permission to compact one time was canceled.",
      "info",
    );
    await expect(requestList(aborted)).rejects.toThrow(
      /\/supercompact (run|agent-driven allow(?:-once)?)/,
    );

    const denied = createHarness();
    await denied.command().handler("agent-driven allow-once", denied.ctx);
    await denied.command().handler("agent-driven deny", denied.ctx);
    await expect(requestList(denied)).rejects.toThrow(
      "needs the user's permission",
    );

    const run = createHarness();
    await run.command().handler("agent-driven allow-once", run.ctx);
    await startRun(run);
    await run.command().handler("abort", run.ctx);
    await expect(requestList(run)).rejects.toThrow(
      "needs the user's permission",
    );

    const force = createHarness();
    await force.command().handler("agent-driven allow-once", force.ctx);
    await force.command().handler("force", force.ctx);
    await force.command().handler("abort", force.ctx);
    await expect(requestList(force)).rejects.toThrow(
      "needs the user's permission",
    );

    const allowed = createHarness();
    await allowed.command().handler("agent-driven allow-once", allowed.ctx);
    await allowed.command().handler("agent-driven allow", allowed.ctx);
    await requestList(allowed);
  });

  it("lifecycle replacement clears rather than persists an unused grant", async () => {
    for (const event of [
      { name: "session_start", payload: { reason: "reload" } },
      { name: "session_start", payload: { reason: "resume" } },
      { name: "session_shutdown", payload: {} },
    ]) {
      const harness = createHarness();
      await harness.command().handler("agent-driven allow-once", harness.ctx);
      expect(harness.pi.appendEntry).not.toHaveBeenCalled();
      harness.handlers.get(event.name)?.(event.payload, harness.ctx);
      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        "The permission to compact one time was canceled.",
        "info",
      );
      await expect(requestList(harness)).rejects.toThrow(
        "needs the user's permission",
      );
    }
  });
});

describe("force path", () => {
  it("37. force starts the decision phase without preparation or confirmation", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
  });

  it("records the decision before the long handoff and compacts after summary prose alone", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);

    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(0);

    await beginDecision(harness);
    await recordDecision(harness, "stop");
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)[0].content).not.toContain(
      `Call ${DECISION_TOOL_NAME}`,
    );

    await recordSummaryDecision(harness, "stop", {
      text: "## Next action\nWait for the user.",
    });
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
  });

  it.each(["stop", "continue"] as const)(
    "enforces force --%s through the decision tool",
    async (continuation) => {
      const harness = createHarness();
      await harness.command().handler(`force --${continuation}`, harness.ctx);
      const decision = await beginDecision(harness);
      expect(decision.content).toContain(`User set --${continuation}`);
      await expect(
        recordDecision(harness, continuation === "stop" ? "continue" : "stop"),
      ).rejects.toThrow(`explicit --${continuation} flag`);
      await expect(
        recordDecision(harness, continuation),
      ).resolves.toBeDefined();
      expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);
    },
  );

  it("clears a force flag after the workflow completes", async () => {
    const harness = createHarness();
    await beginForceSummary(harness, "", "stop", "stop");
    await compactSuccessfully(harness, "stop");

    await harness.command().handler("force", harness.ctx);
    expect(
      harness.messages(DECISION_REQUEST_TYPE).at(-1).content,
    ).not.toContain("explicitly selected --stop");
  });

  it("clears a force flag when aborted", async () => {
    const harness = createHarness();
    await harness.command().handler("force --continue", harness.ctx);
    await harness.command().handler("abort", harness.ctx);

    await harness.command().handler("force", harness.ctx);
    expect(
      harness.messages(DECISION_REQUEST_TYPE).at(-1).content,
    ).not.toContain("explicitly selected --continue");
  });

  it("38. force remains usable while agent requests are denied", async () => {
    const harness = createHarness();
    await harness.command().handler("agent-driven deny", harness.ctx);
    await harness.command().handler("force", harness.ctx);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
  });

  it("40. force retains busy steering and extra-context behavior", async () => {
    const harness = createHarness({ idle: false });
    await harness.command().handler("force preserve this", harness.ctx);
    const [, options] = harness.messageCalls(DECISION_REQUEST_TYPE)[0];
    expect(options).toEqual({ deliverAs: "steer" });
    await beginDecision(harness);
    await recordDecision(harness, "stop");
    expect(harness.messages(SUMMARY_REQUEST_TYPE)[0].content).toContain(
      "preserve this",
    );
  });
});

describe("abort command", () => {
  it("reports idle abort as a normal Pi error notification", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();

    await harness.command().handler("abort", harness.ctx);

    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      "No supercompaction is active.",
      "error",
    );
    expect(harness.activeTools()).toEqual(initialTools);
  });

  it("supports abort from the command menu", async () => {
    const harness = createHarness();
    pickFromMenu(harness, "abort");

    await harness.command().handler("", harness.ctx);

    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      "No supercompaction is active.",
      "error",
    );
  });

  it("cancels queued and active canonical-summary work", async () => {
    const queued = createHarness();
    await queued.command().handler("force", queued.ctx);
    const queuedMessage = queued.messages(DECISION_REQUEST_TYPE)[0];
    await queued.command().handler("abort", queued.ctx);
    queued.handlers.get("message_end")?.(
      customMessage(queuedMessage),
      queued.ctx,
    );
    queued.handlers.get("agent_settled")?.({}, queued.ctx);
    expect(queued.ctx.abort).toHaveBeenCalledOnce();
    expect(queued.ctx.compact).not.toHaveBeenCalled();

    const active = createHarness();
    await beginForceSummary(active);
    await active.command().handler("abort", active.ctx);
    await expect(executeDecision(active, "stop")).resolves.toEqual({
      content: [],
      details: { ignored: true },
    });
    active.handlers.get("agent_settled")?.({}, active.ctx);
    expect(active.ctx.abort).toHaveBeenCalledOnce();
    expect(active.ctx.compact).not.toHaveBeenCalled();
  });

  it("cancels a recorded summary before native compaction starts", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");

    await harness.command().handler("abort", harness.ctx);
    harness.handlers.get("agent_settled")?.({}, harness.ctx);

    expect(harness.ctx.abort).toHaveBeenCalledOnce();
    expect(harness.ctx.compact).not.toHaveBeenCalled();
  });

  it("delegates cancellation after native compaction starts to the host", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).toHaveBeenCalledOnce();

    await harness.command().handler("abort", harness.ctx);

    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/Press Escape.*native cancellation mechanism/),
      "warning",
    );
    expect(harness.ctx.abort).not.toHaveBeenCalled();
  });
});

describe("workflow and caching-sensitive state", () => {
  it("41. both schemas stay active through summary validation", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    expect(harness.activeTools()).toEqual(initialTools);
  });

  it("42. successful compaction keeps the active tool vector stable", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await beginForceSummary(harness);
    await compactSuccessfully(harness);
    expect(harness.activeTools()).toEqual(initialTools);
  });

  it("43. workflow failure keeps the active tool vector stable", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    harness.ctx.compact.mock.calls[0][0].onError(new Error("provider failed"));
    expect(harness.activeTools()).toEqual(initialTools);
  });

  it("44. session allow remains active after workflow success and failure", async () => {
    const success = createHarness();
    await success.command().handler("agent-driven allow", success.ctx);
    await beginForceSummary(success);
    await compactSuccessfully(success);
    expect(success.activeTools()).toContain(AGENT_TOOL_NAME);

    const failure = createHarness();
    await failure.command().handler("agent-driven allow", failure.ctx);
    await beginForceSummary(failure);
    await recordSummaryDecision(failure, "stop");
    failure.handlers.get("agent_settled")?.({}, failure.ctx);
    failure.ctx.compact.mock.calls[0][0].onError(new Error("failed"));
    expect(failure.activeTools()).toContain(AGENT_TOOL_NAME);
  });

  it("46. deny during active summary revokes future access without corruption", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await beginForceSummary(harness);
    await harness.command().handler("agent-driven deny", harness.ctx);
    expect(harness.activeTools()).toEqual(initialTools);
    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
  });

  it("47. internal decision cleanup leaves both schemas active", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    await harness.command().handler("agent-driven allow", harness.ctx);
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    expect(harness.activeTools()).toEqual(initialTools);
  });

  it("48. continuation, auto-compaction, retries, filtering, and failure cleanup regressions pass", async () => {
    const automatic = createHarness();
    await beginForceSummary(automatic);
    await recordSummaryDecision(automatic, "stop", {
      text: "## State\nDone.",
    });
    automatic.handlers.get("session_compact")?.({}, automatic.ctx);
    automatic.handlers.get("agent_settled")?.({}, automatic.ctx);
    expect(automatic.ctx.compact).not.toHaveBeenCalled();
    expect(automatic.messages(CONTEXT_MESSAGE_TYPE)).toHaveLength(1);

    const correction = createHarness();
    await beginForceSummary(correction);
    correction.handlers.get("message_end")?.(
      assistantMessage("## State\nCaptured.", [
        { id: "unexpected-tool", name: "bash" },
      ]),
      correction.ctx,
    );
    correction.handlers.get("agent_settled")?.({}, correction.ctx);
    expect(correction.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(2);

    const filtering = createHarness();
    const oldContext = restoredContext("Old summary", "stop", 1);
    const newContext = restoredContext("New summary", "continue", 2);
    const duplicate = assistantMessage("Old summary").message;
    const unrelated = assistantMessage("Keep this message").message;
    const filtered = filtering.handlers.get("context")?.(
      {
        type: "context",
        messages: [oldContext, duplicate, unrelated, newContext],
      },
      filtering.ctx,
    );
    expect(filtered.messages).toEqual([unrelated, newContext]);

    const failure = createHarness();
    await beginForceSummary(failure);
    await recordSummaryDecision(failure, "stop");
    failure.handlers.get("agent_settled")?.({}, failure.ctx);
    failure.ctx.compact.mock.calls[0][0].onError(new Error("provider failed"));
    expect(failure.activeTools()).toContain(AGENT_TOOL_NAME);
    expect(failure.activeTools()).toContain(DECISION_TOOL_NAME);
    expect(failure.ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith();
    expect(failure.pi.setActiveTools).not.toHaveBeenCalled();
  });
});

function restoredContext(
  summary: string,
  continuation: "continue" | "stop",
  timestamp: number,
) {
  return {
    role: "custom",
    customType: CONTEXT_MESSAGE_TYPE,
    content: buildContinuationMessage({ action: continuation, summary }),
    display: false,
    details: { version: 3, continuation, summary },
    timestamp,
  };
}

describe("preserved workflow regressions", () => {
  it("cleans up when the agent cannot be asked", async () => {
    const harness = createHarness();
    harness.pi.sendMessage.mockImplementationOnce(() => {
      throw new Error("queue failed");
    });
    await harness.command().handler("run", harness.ctx);
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      "The agent could not be asked: queue failed",
      "error",
    );
    await harness.command().handler("run", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(2);
  });

  it("cleans up a synchronous native compaction failure", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    harness.ctx.compact.mockImplementationOnce(() => {
      throw new Error("compact threw");
    });
    const initialTools = harness.activeTools();
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.activeTools()).toEqual(initialTools);
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Supercompact failed: compact threw. No automatic retry will occur.",
      "error",
    );
  });

  it("force fails before starting when the internal decision tool is excluded", async () => {
    const run = createHarness({ allowDecisionTool: false });
    await run.command().handler("run", run.ctx);
    expect(run.messages(RUN_REQUEST_TYPE)).toHaveLength(1);

    const force = createHarness({ allowDecisionTool: false });
    await force.command().handler("force", force.ctx);
    expect(force.messages(DECISION_REQUEST_TYPE)).toHaveLength(0);
    expect(force.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/re-enable it or reload/i),
      "error",
    );
  });

  it("fails before run when the section tool is excluded", async () => {
    const harness = createHarness({ allowAgentTool: false });
    await harness.command().handler("run", harness.ctx);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("the section tool"),
      "error",
    );
  });

  it("reports host exclusion while all permission commands still update state", async () => {
    const harness = createHarness({ allowAgentTool: false });
    await harness.command().handler("agent-driven allow", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Execution remains unavailable"),
      "warning",
    );
    await harness.command().handler("agent-driven allow", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      "Supercompact: agent-driven allow 🗜️ ",
    );
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Execution remains unavailable"),
      "warning",
    );
    await harness.command().handler("agent-driven deny", harness.ctx);
    expect(harness.ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-supercompact",
      undefined,
    );
    expect(harness.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Execution remains unavailable"),
      "warning",
    );
  });

  it("renders successful internal metadata without visible lines", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);
    const tool = harness.decisionTool();
    expect(tool.renderCall({}, {}, {}).render(80)).toEqual([]);
    expect(
      tool.renderResult({}, {}, {}, { isError: false }).render(80),
    ).toEqual([]);
    expect(
      tool
        .renderResult(
          {
            content: [
              {
                type: "text",
                text: "The decision call was mixed with another tool.",
              },
            ],
          },
          {},
          {},
          { isError: true },
        )
        .render(80),
    ).toEqual(["The decision call was mixed with another tool."]);
  });

  it("keeps custom renderer lines within the requested width", () => {
    const harness = createHarness();
    const width = 154;
    const longMessage = "x".repeat(width + 5);
    const tool = harness.decisionTool();

    const toolLines = tool
      .renderResult(
        { content: [{ type: "text", text: longMessage }] },
        {},
        {},
        { isError: true },
      )
      .render(width);
    expect(toolLines).toHaveLength(1);
    expect(visibleWidth(toolLines[0]!)).toBe(width);
    expect(toolLines[0]).toContain("x".repeat(width));

    const entryLines = harness
      .entryRenderer()({ data: { message: `${longMessage}\nshort` } }, {}, {})
      .render(width);
    expect(entryLines.map((line: string) => visibleWidth(line))).toEqual([
      width,
      5,
    ]);
    expect(entryLines[1]).toBe("short");
  });

  it("does not duplicate active phase progress notifications", async () => {
    const idle = createHarness();
    await idle.command().handler("force", idle.ctx);
    expect(idle.ctx.ui.notify).not.toHaveBeenCalledWith(
      "Recording continuation decision.",
      "info",
    );

    const prepared = createHarness();
    await startRun(prepared);
    await requestList(prepared);
    expect(prepared.ctx.ui.notify).not.toHaveBeenCalledWith(
      "Creating super-summary...",
      "info",
    );

    const idleWithContext = createHarness();
    await idleWithContext
      .command()
      .handler("force preserve the current constraints", idleWithContext.ctx);
    expect(idleWithContext.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Extra instructions: preserve the current constraints",
      "info",
    );
    expect(idleWithContext.ctx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("Recording continuation decision."),
      "info",
    );

    const busy = createHarness({ idle: false });
    await busy.command().handler("force", busy.ctx);
    expect(busy.ctx.ui.notify).toHaveBeenLastCalledWith(
      "Supercompaction queued; finishing the current tool batch first.",
      "info",
    );
  });

  it("restores the default working message before native compaction", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);

    expect(harness.ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith();
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
  });

  it("ignores a delayed summary request after compaction starts", async () => {
    const harness = createHarness();
    const summaryRequest = await beginForceSummary(harness);
    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);

    harness.handlers.get("message_end")?.(
      customMessage(summaryRequest),
      harness.ctx,
    );

    expect(harness.ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith();
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
  });

  it("restores the exact visible summary and continues after compaction", async () => {
    const harness = createHarness();
    await beginForceSummary(harness, "", "continue");
    await recordSummaryDecision(harness, "continue", {
      text: "## State\nKeep going.",
    });
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    harness.ctx.compact.mock.calls[0][0].onComplete({});
    const [message, options] = harness.messageCalls(CONTEXT_MESSAGE_TYPE)[0];
    expect(message.details.summary).toBe("## State\nKeep going.");
    expect(message.content).toContain("## State\nKeep going.");
    expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  });

  describe("compaction summary", () => {
    const preparation = { firstKeptEntryId: "kept", tokensBefore: 1234 };
    const beforeCompact = (harness: ReturnType<typeof createHarness>) =>
      harness.handlers.get("session_before_compact")?.(
        { preparation, reason: "manual" },
        harness.ctx,
      );
    const startCompacting = async (text: string) => {
      const harness = createHarness();
      await beginForceSummary(harness, "", "continue");
      await recordSummaryDecision(harness, "continue", { text });
      expect(beforeCompact(harness)).toBeUndefined();
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      return harness;
    };
    const complete = (
      harness: ReturnType<typeof createHarness>,
      summary: string,
    ) => {
      harness.ctx.compact.mock.calls[0][0].onComplete({ summary });
      return harness.messages(CONTEXT_MESSAGE_TYPE)[0];
    };
    const summary = "## State\nUnique state.\n\n## Next action\n\nRun it.";

    it("replaces Pi's summary and is not repeated after it", async () => {
      const harness = await startCompacting(summary);
      expect(beforeCompact(harness)).toEqual({
        compaction: { summary, ...preparation },
      });
      const message = complete(harness, summary);
      expect(message.content).not.toContain("Unique state.");
      expect(message.content).toContain("Run it.");
      expect(message.content).toContain("$PI_SESSION_FILE");
      expect(message.details.summary).toBe(summary);
      expect(beforeCompact(harness)).toBeUndefined();
    });

    it.each([
      "## Next action\n- Run it.",
      "## Next action: Run it.",
      "### **Next action**\nRun it.",
      "- Next action\n  - Run it.",
      "- Next action: Run it.",
      "- **Next action:** Run it.",
      "**Next action**\n\nRun it.",
      "9. Next action\nRun it.",
    ])("finds the next action in %j", async (ending) => {
      const text = `- Current state: done.\n${ending}`;
      const harness = await startCompacting(text);

      expect(beforeCompact(harness).compaction.summary).toBe(text);
      expect(complete(harness, text).content).toMatch(
        /Next action:\n\n(?:- )?Run it\.$/,
      );
    });

    it.each([
      "## State\nNo action.",
      "## State\nEmpty.\n\n## Next action\n",
      "- The next action is unclear.",
      "Next actions were discussed.",
      "- Next action items are open.",
    ])("leaves the summary to Pi without a next action: %j", async (text) => {
      const harness = await startCompacting(text);
      expect(beforeCompact(harness)).toBeUndefined();
      expect(complete(harness, "Pi's summary").content).toContain(text.trim());
    });

    it("restores the full summary when another one was used", async () => {
      const harness = await startCompacting(summary);
      expect(complete(harness, "Other summary").content).toContain(
        "Unique state.",
      );
    });

    it("leaves plain compaction to Pi", () => {
      expect(beforeCompact(createHarness())).toBeUndefined();
    });

    it("does not point to a transcript in an unsaved session", async () => {
      const harness = await startCompacting(summary);
      harness.ctx.sessionManager.getSessionFile.mockReturnValue(undefined);
      expect(complete(harness, summary).content).not.toContain(
        "$PI_SESSION_FILE",
      );
    });
  });

  describe("summary display", () => {
    const summary = "## State\nLong.\n\n## Next action\n\nWait.";
    const compacted = (
      harness: ReturnType<typeof createHarness>,
      text: string,
    ) => {
      harness.sessionEntries.push({ type: "compaction", summary: text });
      harness.handlers.get("session_compact")?.({}, harness.ctx);
    };
    const captured = async (text = summary) => {
      const harness = createHarness();
      await beginForceSummary(harness, "", "stop");
      await recordSummaryDecision(harness, "stop", { text });
      return harness;
    };

    it("hides the summary while it is written and once it is captured", async () => {
      const harness = createHarness();
      expect(harness.shown("Hi", true)).toBe("Hi");
      const ready = await captured();
      expect(ready.shown("## Sta", true)).toBe("");
      expect(ready.ctx.ui.setWorkingMessage).toHaveBeenCalledWith(
        "Compacting...",
      );
      expect(ready.shown(`${summary}\n`)).toBe("");
      expect(ready.shown("Earlier reply")).toBe("Earlier reply");
    });

    it("keeps it hidden after compaction and reload, but not on a branch without it", async () => {
      const harness = await captured();
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      compacted(harness, summary);
      expect(harness.shown(summary)).toBe("");
      harness.ctx.compact.mock.calls[0][0].onComplete({ summary });
      expect(harness.shown(summary)).toBe("");
      expect(harness.ctx.ui.setHiddenThinkingLabel).not.toHaveBeenCalled();

      harness.handlers.get("session_shutdown")?.({}, harness.ctx);
      expect(harness.shown(summary)).toBe(summary);
      harness.handlers.get("session_start")?.(
        { reason: "reload" },
        harness.ctx,
      );
      expect(harness.shown(summary)).toBe("");

      harness.ctx.sessionManager.getBranch.mockReturnValue([]);
      harness.handlers.get("session_tree")?.({}, harness.ctx);
      expect(harness.shown(summary)).toBe(summary);
    });

    it("shows it when Pi used another summary", async () => {
      const harness = await captured();
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      compacted(harness, "Pi's summary");
      expect(harness.shown(summary)).toBe(summary);
    });

    it("shows it again when compaction fails", async () => {
      const harness = await captured();
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      expect(harness.shown(summary)).toBe("");
      harness.ctx.ui.setHiddenThinkingLabel.mockImplementation(() => {
        expect(harness.shown(summary)).toBe(summary);
      });
      harness.ctx.compact.mock.calls[0][0].onError(new Error("no"));
      expect(harness.ctx.ui.setHiddenThinkingLabel).toHaveBeenCalledOnce();
    });

    it("shows a partial summary when the reply is aborted", async () => {
      const harness = createHarness();
      await beginForceSummary(harness, "", "stop");
      harness.handlers.get("message_end")?.(
        assistantMessage("Partial", [], "aborted"),
        harness.ctx,
      );
      expect(harness.shown("Partial")).toBe("Partial");
    });
  });

  it("cancels a queued decision workflow after an aborted assistant turn", async () => {
    const harness = createHarness({ idle: false });
    await harness.command().handler("force", harness.ctx);

    harness.handlers.get("message_end")?.(
      assistantMessage("", [], "aborted"),
      harness.ctx,
    );
    harness.handlers.get("agent_settled")?.({}, harness.ctx);

    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "Supercompaction was aborted before native compaction began.",
      "warning",
    );
  });

  it("cancels the summary workflow after an aborted assistant turn", async () => {
    const harness = createHarness();
    const summaryRequest = await beginForceSummary(harness);
    harness.handlers.get("message_end")?.(
      assistantMessage("", [], "aborted"),
      harness.ctx,
    );
    harness.handlers.get("agent_settled")?.({}, harness.ctx);

    expect(harness.ctx.abort).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "Supercompaction was aborted before native compaction began.",
      "warning",
    );
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);
    expect(
      harness.handlers.get("context")?.(
        {
          type: "context",
          messages: [customMessage(summaryRequest).message],
        },
        harness.ctx,
      ),
    ).toEqual({ messages: [] });

    harness.handlers.get("message_end")?.(
      assistantMessage("## State\nShould be ignored."),
      harness.ctx,
    );
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
  });

  it.each(["error", "length"])(
    "keeps the summary workflow active after a %s response",
    async (stopReason) => {
      const harness = createHarness();
      const summaryRequest = await beginForceSummary(harness);
      harness.handlers.get("message_end")?.(
        assistantMessage("", [], stopReason),
        harness.ctx,
      );
      harness.handlers.get("agent_settled")?.({}, harness.ctx);

      expect(harness.ctx.abort).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Supercompact failed"),
        "error",
      );
      expect(
        harness.handlers.get("context")?.(
          {
            type: "context",
            messages: [customMessage(summaryRequest).message],
          },
          harness.ctx,
        ),
      ).toBeUndefined();

      await recordSummaryDecision(harness, "stop");
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      expect(harness.ctx.compact).toHaveBeenCalledOnce();
    },
  );

  it.each(["error", "length"])(
    "bounds %s correction turns while preserving recovery",
    async (stopReason) => {
      const harness = createHarness();
      await beginForceSummary(harness);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        harness.handlers.get("message_end")?.(
          assistantMessage("", [], stopReason),
          harness.ctx,
        );
        harness.handlers.get("agent_settled")?.({}, harness.ctx);
      }

      expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(3);
      expect(harness.ctx.abort).not.toHaveBeenCalled();
      await recordSummaryDecision(harness, "stop");
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
      expect(harness.ctx.compact).toHaveBeenCalledOnce();
    },
  );

  it("keeps requesting an omitted Markdown handoff without failing the workflow", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);

    harness.handlers.get("message_end")?.(assistantMessage(""), harness.ctx);
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(2);

    harness.handlers.get("message_end")?.(assistantMessage(""), harness.ctx);
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(3);

    harness.handlers.get("message_end")?.(assistantMessage(""), harness.ctx);
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(3);
    expect(harness.ctx.abort).not.toHaveBeenCalled();
    expect(harness.ctx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("Supercompact failed"),
      "error",
    );

    await recordSummaryDecision(harness, "stop");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).toHaveBeenCalledOnce();
  });

  it("accepts incidental prose around the sole valid decision call", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);
    await beginDecision(harness);
    const response = assistantMessage("Recording continuation-decision logic", [
      { id: "decision-1" },
    ]).message;
    harness.handlers.get("message_end")?.({ message: response }, harness.ctx);
    expect(
      harness.handlers.get("tool_call")?.(
        {
          toolCallId: "decision-1",
          toolName: DECISION_TOOL_NAME,
          input: { continuation: "stop" },
        },
        harness.ctx,
      ),
    ).toBeUndefined();
    await expect(
      executeDecision(harness, "stop", "decision-1"),
    ).resolves.toMatchObject({ terminate: true });
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);
  });

  it("keeps invalid decision responses recoverable after bounded automatic attempts", async () => {
    const harness = createHarness();
    await harness.command().handler("force", harness.ctx);
    await beginDecision(harness);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      harness.handlers.get("message_end")?.(
        assistantMessage("prose", [{ id: `invalid-${attempt}` }]),
        harness.ctx,
      );
      harness.handlers.get("agent_settled")?.({}, harness.ctx);
    }

    expect(harness.ctx.abort).not.toHaveBeenCalled();
    harness.handlers.get("message_end")?.(
      assistantMessage("", [
        { id: "decision-recovered", arguments: { continuation: "stop" } },
      ]),
      harness.ctx,
    );
    await executeDecision(harness, "stop", "decision-recovered");
    harness.handlers.get("agent_settled")?.({}, harness.ctx);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
    expect(harness.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.activeTools()).toContain(AGENT_TOOL_NAME);
    expect(harness.activeTools()).toContain(DECISION_TOOL_NAME);
  });

  it("blocks all tools while writing the canonical summary", async () => {
    const harness = createHarness();
    await beginForceSummary(harness);
    expect(
      harness.handlers.get("tool_call")?.(
        {
          toolCallId: "decision-1",
          toolName: DECISION_TOOL_NAME,
          input: { continuation: "continue" },
        },
        harness.ctx,
      ),
    ).toEqual({ block: true, reason: expect.stringContaining("Markdown") });
    expect(
      harness.handlers.get("tool_call")?.(
        { toolCallId: "bash-1", toolName: "bash", input: {} },
        harness.ctx,
      ),
    ).toEqual({
      block: true,
      reason: expect.stringContaining("Markdown"),
    });
  });

  it("filters completed decision artifacts without unrelated messages", () => {
    const harness = createHarness();
    const decision = assistantMessage("", [{ id: "decision-old" }]).message;
    const result = toolResultMessage("decision-old");
    const unrelated = assistantMessage("Keep this message").message;
    const filtered = harness.handlers.get("context")?.(
      { type: "context", messages: [decision, result, unrelated] },
      harness.ctx,
    );
    expect(filtered.messages).toEqual([unrelated]);
  });
});

describe("durable continuation outcome", () => {
  it.each([
    [
      "continue",
      "Super-summary prepared. After compaction, the agent will continue working.",
    ],
    [
      "stop",
      "Super-summary prepared. After compaction, the agent will wait for further instructions before proceeding.",
    ],
  ] as const)(
    "persists and renders the %s outcome without adding model context",
    async (continuation, expectedMessage) => {
      const harness = createHarness();
      await beginForceSummary(harness, "", continuation);
      await recordSummaryDecision(harness, continuation);
      harness.handlers.get("agent_settled")?.({}, harness.ctx);

      expect(harness.pi.registerEntryRenderer).toHaveBeenCalledWith(
        CONTINUATION_OUTCOME_ENTRY_TYPE,
        expect.any(Function),
      );
      expect(harness.pi.appendEntry).toHaveBeenCalledOnce();
      expect(harness.pi.appendEntry).toHaveBeenCalledWith(
        CONTINUATION_OUTCOME_ENTRY_TYPE,
        { continuation, message: expectedMessage },
      );
      expect(
        harness
          .entryRenderer()(
            { data: { continuation, message: expectedMessage } },
            {},
            {},
          )
          .render(200),
      ).toEqual([expectedMessage]);
      expect(harness.ctx.ui.notify).not.toHaveBeenCalledWith(
        expectedMessage,
        "info",
      );
      expect(harness.messages(CONTINUATION_OUTCOME_ENTRY_TYPE)).toHaveLength(0);
    },
  );
});

describe("summary helper contracts", () => {
  it("keeps permanent prompts and tool descriptions evergreen", () => {
    const harness = createHarness();
    const summary = buildSummaryPrompt("context");
    const continuation = buildContinuationMessage({
      action: "continue",
      summary: "## Next action\nContinue authorized work.",
    });
    const descriptions = harness
      .registeredTools()
      .map((tool) => tool.description)
      .join("\n");
    const permanentText = [summary, continuation, descriptions].join("\n");

    expect(permanentText).not.toMatch(
      /n-skill|private workflow|personal workflow/i,
    );
    expect(permanentText).not.toMatch(/migration|formerly|superseded/i);
    expect(descriptions).toContain("call only when requested");
  });
});

describe("stable-schema runtime gates", () => {
  it("registers each tool once and never changes active tools", async () => {
    const harness = createHarness();
    const initialTools = harness.activeTools();
    expect(harness.pi.registerTool).toHaveBeenCalledTimes(2);
    expect(harness.registeredTools().map((tool) => tool.name)).toEqual([
      DECISION_TOOL_NAME,
      AGENT_TOOL_NAME,
    ]);

    await startRun(harness);
    await harness.command().handler("agent-driven deny", harness.ctx);
    await harness.command().handler("agent-driven allow", harness.ctx);
    harness.handlers.get("session_start")?.({ reason: "reload" }, harness.ctx);
    harness.handlers.get("session_shutdown")?.({}, harness.ctx);

    expect(harness.activeTools()).toEqual(initialTools);
    expect(harness.pi.setActiveTools).not.toHaveBeenCalled();
  });

  it("silently ignores internal calls outside the decision phase", async () => {
    const expected = { content: [], details: { ignored: true } };

    const absent = createHarness();
    await expect(executeDecision(absent, "stop")).resolves.toEqual(expected);
    expect(absent.ctx.abort).not.toHaveBeenCalled();
    expect(absent.ctx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("decision"),
      "error",
    );

    const queued = createHarness();
    await queued.command().handler("force", queued.ctx);
    await expect(executeDecision(queued, "stop")).resolves.toEqual(expected);
    await expect(executeDecision(queued, "stop", "ignored-2")).resolves.toEqual(
      expected,
    );
    expect(queued.ctx.abort).not.toHaveBeenCalled();
    expect(queued.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);

    const advanced = createHarness();
    await beginForceSummary(advanced);
    await expect(
      executeDecision(advanced, "stop", "decision-2"),
    ).resolves.toEqual(expected);
    expect(advanced.messages(SUMMARY_REQUEST_TYPE)).toHaveLength(1);

    const awaiting = createHarness();
    await awaiting.command().handler("force", awaiting.ctx);
    await beginDecision(awaiting);
    await expect(executeDecision(awaiting, "stop")).rejects.toThrow(
      "decision-only response",
    );
  });
});

describe("automatic supercompact", () => {
  const automaticConfig = JSON.stringify({
    automatic: {
      enabled: true,
      prepareAtPercent: 80,
      forceAtPercent: 90,
    },
  });

  it("registers both process flags and defaults enabled policy thresholds", () => {
    const harness = createHarness({
      globalConfig: '{"automatic":{"enabled":true}}',
    });
    expect(harness.pi.registerFlag).toHaveBeenCalledWith("supercompact-auto", {
      type: "boolean",
      description: expect.stringContaining("Enable automatic"),
    });
    expect(harness.pi.registerFlag).toHaveBeenCalledWith(
      "no-supercompact-auto",
      {
        type: "boolean",
        description: expect.stringContaining("Disable automatic"),
      },
    );
    harness.setContextUsage({ tokens: 80, contextWindow: 100, percent: 80 });
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
  });

  it("uses force directly at the force threshold and never opens a dialog", () => {
    const harness = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
    });
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(DECISION_REQUEST_TYPE)[0].content).toContain(
      "Automatic supercompact",
    );
    expect(harness.messages(DECISION_REQUEST_TYPE)[0].content).toContain(
      "Choose continue only for clearly unfinished, authorized work",
    );
  });

  it("prepares once at the soft threshold, and needs no permission for it", async () => {
    const harness = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 80, contextWindow: 100, percent: 80 },
    });
    harness.triggerTurnEnd();
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(RUN_REQUEST_TYPE)[0].content).toContain(
      "started by itself (not user-requested)",
    );
    await harness.command().handler("agent-driven deny", harness.ctx);
    await expect(requestList(harness)).resolves.toBeTruthy();
  });

  it("escalates only automatic preparation and does not duplicate force", () => {
    const harness = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 80, contextWindow: 100, percent: 80 },
    });
    harness.triggerTurnEnd();
    harness.setContextUsage({ tokens: 90, contextWindow: 100, percent: 90 });
    harness.triggerTurnEnd();
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
  });

  it("rearms only below the soft threshold or after compaction", () => {
    const harness = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 80, contextWindow: 100, percent: 80 },
    });
    harness.triggerTurnEnd();
    harness.handlers.get("session_compact")?.({}, harness.ctx);
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(2);

    const below = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 80, contextWindow: 100, percent: 80 },
    });
    below.triggerTurnEnd();
    below.command().handler("abort", below.ctx);
    below.setContextUsage({ tokens: 79, contextWindow: 100, percent: 79 });
    below.triggerTurnEnd();
    below.setContextUsage({ tokens: 80, contextWindow: 100, percent: 80 });
    below.triggerTurnEnd();
    expect(below.messages(RUN_REQUEST_TYPE)).toHaveLength(2);
  });

  it("honors flag and session-command precedence and ignores unknown usage", async () => {
    const disabledByFlag = createHarness({
      globalConfig: automaticConfig,
      flags: { "no-supercompact-auto": true },
      contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
    });
    disabledByFlag.triggerTurnEnd();
    expect(disabledByFlag.messages(DECISION_REQUEST_TYPE)).toHaveLength(0);

    const disabledBySession = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
    });
    await disabledBySession
      .command()
      .handler("auto-when-full off", disabledBySession.ctx);
    disabledBySession.triggerTurnEnd();
    expect(disabledBySession.messages(DECISION_REQUEST_TYPE)).toHaveLength(0);

    const enabledBySession = createHarness({
      flags: { "no-supercompact-auto": true },
      contextUsage: undefined,
    });
    await enabledBySession
      .command()
      .handler("auto-when-full on", enabledBySession.ctx);
    enabledBySession.setContextUsage({
      tokens: null,
      contextWindow: 100,
      percent: null,
    });
    enabledBySession.triggerTurnEnd();
    expect(enabledBySession.messages(RUN_REQUEST_TYPE)).toHaveLength(0);
    enabledBySession.setContextUsage({
      tokens: 80,
      contextWindow: 100,
      percent: 80,
    });
    enabledBySession.triggerTurnEnd();
    expect(enabledBySession.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
  });

  it("describes settings and activity, also with the footer hidden", async () => {
    const harness = createHarness();
    const run = (args: string) => harness.command().handler(args, harness.ctx);
    const status = async () => {
      await run("status");
      return harness.ctx.ui.notify.mock.calls.at(-1)?.[0];
    };
    await run("status hide");

    expect(await status()).toBe(
      [
        "Supercompact",
        "Agent may compact: No, by default",
        "Auto when full: Off, by default",
        "Running now: Nothing",
      ].join("\n"),
    );
    await run("agent-driven allow-once");
    expect(await status()).toContain("Agent may compact: One time");
    await run("agent-driven deny");
    expect(await status()).toContain(
      "Agent may compact: No, during this session",
    );
    await run("agent-driven allow");
    await run("auto-when-full on");
    expect(await status()).toContain(
      "Agent may compact: Yes, during this session\nAuto when full: On, during this session (run at 80%, force at 90%)",
    );
    await run("run");
    expect(await status()).toContain("Running now: The agent is wrapping up");
    await run("force");
    expect(await status()).toContain(
      "Running now: Summarizing the full conversation",
    );
  });

  it("says when a flag or a setting decides", async () => {
    const harness = createHarness({
      flags: { "supercompact-agent-allow": true },
      globalConfig: JSON.stringify({ automatic: { enabled: true } }),
    });
    harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
    await harness.command().handler("status", harness.ctx);
    expect(harness.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
      "Agent may compact: Yes, by flag\nAuto when full: On, by settings",
    );

    const turnedOff = createHarness({
      globalConfig: JSON.stringify({
        agentRequestsAllowed: false,
        automatic: { enabled: false },
      }),
    });
    turnedOff.handlers.get("session_start")?.(
      { reason: "startup" },
      turnedOff.ctx,
    );
    await turnedOff.command().handler("status", turnedOff.ctx);
    expect(turnedOff.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
      "Agent may compact: No, by settings\nAuto when full: Off, by settings",
    );
  });

  it("hides and shows the footer status", async () => {
    const harness = createHarness();
    const status = () => harness.ctx.ui.setStatus.mock.calls.at(-1)?.[1];
    const run = (args: string) => harness.command().handler(args, harness.ctx);
    const start = (reason: string) =>
      harness.handlers.get("session_start")?.({ reason }, harness.ctx);

    await run("agent-driven allow");
    expect(status()).toContain("agent-driven allow");
    await run("status hide");
    expect(status()).toBeUndefined();
    await run("status");
    expect(status()).toBeUndefined();
    start("reload");
    expect(status()).toBeUndefined();
    await run("status show");
    expect(status()).toContain("agent-driven allow");

    await run("status hide");
    start("resume");
    await run("agent-driven allow");
    expect(status()).toContain("agent-driven allow");
  });

  it("hides the footer status by setting", async () => {
    const harness = createHarness({
      globalConfig: JSON.stringify({ showStatus: false }),
    });
    const { setStatus } = harness.ctx.ui;
    await harness.command().handler("agent-driven allow", harness.ctx);
    expect(setStatus.mock.calls.at(-1)?.[1]).toBeUndefined();
    await harness.command().handler("status show", harness.ctx);
    expect(setStatus.mock.calls.at(-1)?.[1]).toContain("agent-driven allow");
  });

  it("preserves live automatic overrides across reload and clears them otherwise", async () => {
    const harness = createHarness();
    await harness.command().handler("auto-when-full on", harness.ctx);
    harness.handlers.get("session_start")?.({ reason: "reload" }, harness.ctx);
    harness.setContextUsage({ tokens: 80, contextWindow: 100, percent: 80 });
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);

    harness.handlers.get("session_start")?.({ reason: "resume" }, harness.ctx);
    harness.handlers.get("session_compact")?.({}, harness.ctx);
    harness.triggerTurnEnd();
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
  });

  it("does not supersede explicit preparation at the force threshold", async () => {
    const harness = createHarness({
      globalConfig: automaticConfig,
      contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
    });
    await startRun(harness);
    harness.triggerTurnEnd();
    expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(0);
    expect(harness.messages(RUN_REQUEST_TYPE)).toHaveLength(1);
  });

  it.each(["aborted", "error"])(
    "does not start after a step that ended with: %s",
    (outcome) => {
      const harness = createHarness({
        globalConfig: automaticConfig,
        contextUsage: { tokens: 95, contextWindow: 100, percent: 95 },
      });
      harness.triggerTurnEnd(outcome);
      expect(harness.pi.sendMessage).not.toHaveBeenCalled();
      harness.triggerTurnEnd();
      expect(harness.messages(DECISION_REQUEST_TYPE)).toHaveLength(1);
    },
  );

  it("fails closed for invalid automatic configuration", () => {
    for (const automatic of [
      true,
      { enabled: "yes" },
      { enabled: true, prepareAtPercent: 90, forceAtPercent: 80 },
      { enabled: true, prepareAtPercent: 0 },
      { enabled: true, forceAtPercent: Number.POSITIVE_INFINITY },
    ]) {
      const harness = createHarness({
        globalConfig: JSON.stringify({ automatic }),
        contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
      });
      harness.triggerTurnEnd();
      expect(harness.pi.sendMessage).not.toHaveBeenCalled();
      expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Ignoring invalid supercompact config"),
        "warning",
      );
    }
  });
});
