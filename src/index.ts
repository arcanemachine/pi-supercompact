import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  convertToLlm,
  getAgentDir,
  getMarkdownTheme,
  SettingsManager,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Loader,
  Markdown,
  Spacer,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { openClaudeBridgeSession } from "./claude-bridge.js";
import {
  buildReplacementText,
  buildSectionRows,
  getReplacedEntryIds,
  getSectionEditor,
  getTokenScale,
  measureSection,
  prepareSectionEdits,
  SECTION_MARKER_TYPE,
  type SectionMarker,
  type SectionPick,
  type SectionRows,
} from "./section.js";
import { buildPickRequest, listUserRows, readPick } from "./section-agent.js";
import {
  buildSectionConfirmation,
  describeEnds,
  describeSizes,
  previewWords,
  SectionPicker,
} from "./section-picker.js";
import {
  summarizeSection,
  type AskModel,
  type SectionSummary,
} from "./section-summary.js";

const PREPARATION_REQUEST_TYPE = "pi-supercompact:preparation-request";
const DECISION_REQUEST_TYPE = "pi-supercompact:decision-request";
const SUMMARY_REQUEST_TYPE = "pi-supercompact:summary-request";
const CONTEXT_MESSAGE_TYPE = "pi-supercompact:context";
const CONTINUATION_OUTCOME_ENTRY_TYPE = "pi-supercompact:continuation-outcome";
const SESSION_PERMISSION_ENTRY_TYPE = "pi-supercompact:session-permission";
const SESSION_AUTOMATIC_ENTRY_TYPE = "pi-supercompact:session-automatic";
const SECTION_REQUEST_TYPE = "pi-supercompact:section-request";
const DECISION_TOOL_NAME = "record_supercompact_decision";
const AGENT_TOOL_NAME = "supercompact";
const SECTION_TOOL_NAME = "supercompact_section";
const SETTINGS_FILE_NAME = "settings.json";
const STATUS_KEY = "pi-supercompact";
const SECTION_WIDGET_KEY = "pi-supercompact:section";
const CLAUDE_BRIDGE_PROVIDER = "claude-bridge";
const SECTION_NEEDS_IDLE =
  "Wait for the agent to finish before compacting a section.";
const LEGACY_SUMMARY_PLACEHOLDER =
  "Super-summary prepared; compacting context.";
const MAX_WORKFLOW_ATTEMPTS = 3;
const DEFAULT_PREPARE_AT_PERCENT = 80;
const DEFAULT_FORCE_AT_PERCENT = 90;
const INVALID_THRESHOLDS_MESSAGE =
  "automatic supercompact thresholds must be between 0 and 100, with prepareAtPercent below forceAtPercent";
const USAGE =
  "Usage: /supercompact [run [-c|--continue|-s|--stop] [extra context] | force [-c|--continue|-s|--stop] [extra context] | section [instructions] | section --agent [hint] | auto-enable | auto-disable | agent-driven-allow | agent-driven-allow-once | agent-driven-deny | abort]";

const SESSION_ENDED = new Error("The session ended.");

const CONTINUATION_OPTIONS: Array<[string, ContinuationAction]> = [
  ["-c", "continue"],
  ["--continue", "continue"],
  ["-s", "stop"],
  ["--stop", "stop"],
];

export type ContinuationAction = "continue" | "stop";

interface ParsedCommandArguments {
  continuationOverride?: ContinuationAction;
  extraContext: string;
}

function parseCommandArguments(
  remainder: string,
): ParsedCommandArguments | undefined {
  let extraContext = remainder.trim();
  let continuationOverride: ContinuationAction | undefined;

  while (/^-{1,2}\S/.test(extraContext)) {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(extraContext);
    const option = match?.[1];
    const action = CONTINUATION_OPTIONS.find(([flag]) => flag === option);
    if (!action) return undefined;
    if (continuationOverride) return undefined;
    continuationOverride = action[1];
    extraContext = match?.[2]?.trim() ?? "";
  }

  return { continuationOverride, extraContext };
}

function explicitContinuationError(continuation: ContinuationAction): Error {
  return new Error(
    `The explicit --${continuation} flag requires continuation set to ${continuation}. Correct the decision to ${continuation}; do not override the user's command.`,
  );
}

function continuationOverrideNotification(
  continuation: ContinuationAction,
): string {
  return `Continuation override: --${continuation} (${continuation === "stop" ? "wait after compaction" : "continue authorized work after compaction"}).`;
}

export interface ParsedSuperSummary {
  action: ContinuationAction;
  summary: string;
  preparation?: ConfirmedPreparationContext;
}

export interface ConfirmedPreparationContext {
  authorization?:
    | "session-no-confirm"
    | "configured-no-confirm"
    | "prepared-no-confirm"
    | "one-shot-no-confirm"
    | "automatic-no-confirm";
  expectedContinuation: ContinuationAction;
  nextAction: string;
  runExtraContext?: string;
  agentExtraContext?: string;
}

type RequestPhase =
  | "queued-decision"
  | "awaiting-decision"
  | "decision-ready"
  | "queued-summary"
  | "awaiting-summary"
  | "summary-ready"
  | "compacting";

type AgentPermission = "allowed" | "allowed-noconfirm" | "denied";
type ConfiguredPermission = AgentPermission;
type SessionPermissionOverride = "allowed-noconfirm" | "denied";

interface SessionPermissionEntryData {
  permission: SessionPermissionOverride;
}

type SessionAutomaticOverride = boolean;

interface SessionAutomaticEntryData {
  enabled: SessionAutomaticOverride;
}

type PreparationOrigin = "explicit" | "automatic";

type NoConfirmAuthorization = NonNullable<
  ConfirmedPreparationContext["authorization"]
>;

interface PreparationGrant {
  id: string;
  extraContext: string;
  origin: PreparationOrigin;
  consumed: boolean;
  revoked: boolean;
  continuationOverride?: ContinuationAction;
}

interface OneShotNoConfirmGrant {
  id: string;
}

interface SupercompactRequest {
  id: string;
  phase: RequestPhase;
  compactionCompleted: boolean;
  attempts: number;
  currentBatchValid: boolean;
  extraContext: string;
  automaticForce: boolean;
  preparation?: ConfirmedPreparationContext;
  continuationOverride?: ContinuationAction;
  action?: ContinuationAction;
  summary?: string;
}

interface SummaryRequestDetails {
  requestId?: unknown;
}

interface PreparationRequestDetails {
  preparationId?: unknown;
}

interface RestoredContextDetails {
  summary?: unknown;
}

interface DecisionToolDetails {
  requestId: string;
  continuation: ContinuationAction;
}

interface AutomaticPolicy {
  enabled: boolean;
  prepareAtPercent: number;
  forceAtPercent: number;
}

interface ConfiguredPolicy {
  permission: ConfiguredPermission;
  automatic: AutomaticPolicy;
  /** Ask before a section is replaced. */
  reviewSections: boolean;
}

interface RawConfiguredPolicy {
  allowed?: boolean;
  agentRequestsRequireConfirmation?: boolean;
  automatic?: Partial<AutomaticPolicy>;
  reviewSections?: boolean;
}

type ConfigReadResult =
  | { kind: "absent" }
  | { kind: "valid"; config: RawConfiguredPolicy }
  | { kind: "invalid"; error: string };

const AgentToolParameters = Type.Object(
  {
    continuation: Type.Unsafe<ContinuationAction>({
      type: "string",
      enum: ["continue", "stop"],
      description: "Continue unfinished authorized work, or stop and wait",
    }),
    nextAction: Type.String({
      minLength: 1,
      description: "Exact next action after compaction, or waiting state",
    }),
    extraContext: Type.Optional(
      Type.String({
        description: "Optional summary focus",
      }),
    ),
  },
  { additionalProperties: false },
);

const SectionToolParameters = Type.Object(
  {
    from: Type.Integer({ description: "Number of the first message" }),
    to: Type.Integer({ description: "Number of the last message, included" }),
    instructions: Type.Optional(
      Type.String({
        description:
          "Only what the user asked the summary to keep or leave out",
      }),
    ),
  },
  { additionalProperties: false },
);

const DecisionParameters = Type.Object(
  {
    continuation: Type.Unsafe<ContinuationAction>({
      type: "string",
      enum: ["continue", "stop"],
      description: "Continue unfinished authorized work, or stop and wait",
    }),
  },
  { additionalProperties: false },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readAgentRequestConfig(
  settings: unknown,
  sourceLabel: string,
): ConfigReadResult {
  if (!isRecord(settings)) {
    return { kind: "invalid", error: "the settings root must be an object" };
  }

  const namespace = settings[STATUS_KEY];
  if (namespace === undefined) return { kind: "absent" };
  if (!isRecord(namespace)) {
    return { kind: "invalid", error: "pi-supercompact must be an object" };
  }

  const recognizedProperties = [
    "agentRequestsAllowed",
    "agentRequestsRequireConfirmation",
    "automatic",
    "reviewSections",
  ];
  if (!recognizedProperties.some((property) => property in namespace)) {
    return { kind: "absent" };
  }

  for (const property of [
    "agentRequestsAllowed",
    "agentRequestsRequireConfirmation",
    "reviewSections",
  ]) {
    if (property in namespace && typeof namespace[property] !== "boolean") {
      return {
        kind: "invalid",
        error: `${sourceLabel}.${property} must be true or false`,
      };
    }
  }

  const automatic = namespace.automatic;
  if (automatic !== undefined && !isRecord(automatic)) {
    return {
      kind: "invalid",
      error: `${sourceLabel}.automatic must be an object`,
    };
  }
  if (isRecord(automatic)) {
    for (const property of ["enabled", "prepareAtPercent", "forceAtPercent"]) {
      if (!(property in automatic)) continue;
      const value = automatic[property];
      if (property === "enabled" && typeof value !== "boolean") {
        return {
          kind: "invalid",
          error: `${sourceLabel}.automatic.enabled must be true or false`,
        };
      }
      if (
        property !== "enabled" &&
        (typeof value !== "number" || !Number.isFinite(value))
      ) {
        return {
          kind: "invalid",
          error: `${sourceLabel}.automatic.${property} must be a finite number`,
        };
      }
    }
  }

  return {
    kind: "valid",
    config: {
      ...(typeof namespace.agentRequestsAllowed === "boolean"
        ? { allowed: namespace.agentRequestsAllowed }
        : {}),
      ...(typeof namespace.agentRequestsRequireConfirmation === "boolean"
        ? {
            agentRequestsRequireConfirmation:
              namespace.agentRequestsRequireConfirmation,
          }
        : {}),
      ...(typeof namespace.reviewSections === "boolean"
        ? { reviewSections: namespace.reviewSections }
        : {}),
      ...(isRecord(automatic)
        ? {
            automatic: {
              ...(typeof automatic.enabled === "boolean"
                ? { enabled: automatic.enabled }
                : {}),
              ...(typeof automatic.prepareAtPercent === "number"
                ? { prepareAtPercent: automatic.prepareAtPercent }
                : {}),
              ...(typeof automatic.forceAtPercent === "number"
                ? { forceAtPercent: automatic.forceAtPercent }
                : {}),
            },
          }
        : {}),
    },
  };
}

/** For settings that cannot be used: allow nothing that the user may have ruled out. */
function strictConfiguredPolicy(): ConfiguredPolicy {
  return {
    permission: "denied",
    automatic: {
      enabled: false,
      prepareAtPercent: DEFAULT_PREPARE_AT_PERCENT,
      forceAtPercent: DEFAULT_FORCE_AT_PERCENT,
    },
    reviewSections: true,
  };
}

function mergeConfiguredPolicy(
  global: RawConfiguredPolicy,
  project: RawConfiguredPolicy,
): RawConfiguredPolicy {
  return {
    ...global,
    ...project,
    automatic:
      global.automatic || project.automatic
        ? { ...global.automatic, ...project.automatic }
        : undefined,
  };
}

function policyFromConfig(
  config: RawConfiguredPolicy,
): ConfiguredPolicy | undefined {
  if (config.automatic && config.automatic.enabled === undefined) {
    return undefined;
  }
  const automatic = {
    enabled: config.automatic?.enabled ?? false,
    prepareAtPercent:
      config.automatic?.prepareAtPercent ?? DEFAULT_PREPARE_AT_PERCENT,
    forceAtPercent:
      config.automatic?.forceAtPercent ?? DEFAULT_FORCE_AT_PERCENT,
  };
  if (
    automatic.prepareAtPercent <= 0 ||
    automatic.prepareAtPercent >= 100 ||
    automatic.forceAtPercent <= 0 ||
    automatic.forceAtPercent >= 100 ||
    automatic.prepareAtPercent >= automatic.forceAtPercent
  ) {
    return undefined;
  }
  return {
    permission:
      config.allowed === true
        ? config.agentRequestsRequireConfirmation
          ? "allowed"
          : "allowed-noconfirm"
        : "denied",
    automatic,
    reviewSections: config.reviewSections ?? false,
  };
}

export function resolveConfiguredPolicy(
  globalSettings: unknown,
  projectSettings: unknown,
  projectTrusted: boolean,
): ConfiguredPolicy {
  const global = readAgentRequestConfig(globalSettings, "global settings");
  const project = projectTrusted
    ? readAgentRequestConfig(projectSettings, "trusted project settings")
    : { kind: "absent" as const };
  if (global.kind === "invalid" || project.kind === "invalid") {
    return strictConfiguredPolicy();
  }

  const merged = mergeConfiguredPolicy(
    global.kind === "valid" ? global.config : {},
    project.kind === "valid" ? project.config : {},
  );
  return policyFromConfig(merged) ?? strictConfiguredPolicy();
}

function noConfirmAuthorizationLabel(
  authorization: NoConfirmAuthorization,
): string {
  if (authorization === "session-no-confirm") {
    return "live-session no-confirm permission";
  }
  if (authorization === "configured-no-confirm") {
    return "configured no-confirm permission";
  }
  if (authorization === "one-shot-no-confirm") {
    return "one-shot no-confirm permission";
  }
  if (authorization === "automatic-no-confirm") {
    return "automatic supercompact authorization";
  }
  return "prepared /supercompact run";
}

function noConfirmAuthorizationSubject(
  authorization: NoConfirmAuthorization,
): string {
  if (authorization === "session-no-confirm") {
    return "Explicit live-session no-confirm permission";
  }
  const label = noConfirmAuthorizationLabel(authorization);
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

function notify(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}

function setWorkingMessage(ctx: ExtensionContext, message?: string): void {
  if (!ctx.hasUI) return;
  if (message === undefined) {
    ctx.ui.setWorkingMessage();
  } else {
    ctx.ui.setWorkingMessage(message);
  }
}

function textFromAssistant(message: { content: unknown }): string {
  if (!Array.isArray(message.content)) return "";

  return message.content
    .filter(
      (part): part is { type: "text"; text: string } =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n")
    .trim();
}

interface AssistantToolCall {
  id: string;
  name: string;
}

function toolCallsFromAssistant(message: {
  content: unknown;
}): AssistantToolCall[] {
  if (!Array.isArray(message.content)) return [];

  return message.content.flatMap((part) => {
    if (
      !isRecord(part) ||
      part.type !== "toolCall" ||
      typeof part.id !== "string" ||
      typeof part.name !== "string"
    ) {
      return [];
    }
    return [{ id: part.id, name: part.name }];
  });
}

function isDecisionToolCallPart(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "toolCall" &&
    value.name === DECISION_TOOL_NAME
  );
}

function staticComponent(lines: string[]) {
  return {
    render: (width: number) => {
      const maxWidth = Math.max(0, width);
      return lines.flatMap((line) =>
        line.split(/\r?\n/).map((part) => truncateToWidth(part, maxWidth, "")),
      );
    },
    invalidate: () => {},
  };
}

/** The user asked the agent to pick a section, and it has not done so yet. */
interface SectionRequest {
  state: "picking";
  requestId: string;
  ctx: ExtensionCommandContext;
  source: SectionRows;
}

/** A picked section, from the pick until it is applied or dropped. */
interface SectionJob {
  /**
   * `queued` waits for the turn in which the agent picked it, `review` for the
   * user, and `waiting` for the agent to finish.
   */
  state: "queued" | "summarizing" | "review" | "waiting" | "applying";
  /** Present when the agent picked it. */
  requestId?: string;
  /** Only the context of a command can apply it. */
  ctx: ExtensionCommandContext;
  source: SectionRows;
  pick: SectionPick;
  entryIds: string[];
  instructions: string;
  controller: AbortController;
  /** Absent until it is written. */
  summary?: SectionSummary;
}

export function buildPreparationPrompt(
  extraContext: string,
  automatic = false,
  continuationOverride?: ContinuationAction,
): string {
  const emphasis = extraContext.trim()
    ? [
        "Preparation context (prioritize within current authorization/scope):",
        "<preparation-context>",
        extraContext.trim(),
        "</preparation-context>",
      ].join("\n")
    : "";

  return [
    automatic
      ? `Automatic supercompact triggered by context usage (not user-requested). Run a focused pre-compaction checkpoint—do not compact immediately, write a handoff, or stop in prose. When no user input is needed, finish by calling ${AGENT_TOOL_NAME}; if user input is required, ask and wait.`
      : "Run a focused pre-compaction checkpoint for the active work. Do not compact immediately.",
    "Verify against current conversation, durable sources, and actual state—not memory. Don't broaden scope or do a ceremonial audit.",
    ...(emphasis ? ["", emphasis] : []),
    ...(continuationOverride
      ? [
          "",
          `User set --${continuationOverride}; continuation is fixed—call ${AGENT_TOOL_NAME} with continuation="${continuationOverride}".`,
        ]
      : []),
    "",
    "Refresh context:",
    "- Re-read applicable plans, instructions, docs, and referenced durable sources; compare against actual scoped state and verification.",
    "- Fix scoped staleness introduced by active work; keep durable docs evergreen.",
    "",
    "Close the active boundary:",
    "- Check objective, authorization boundaries, non-obvious constraints, incomplete requested work, validation/persistence, blockers, and pending decisions.",
    "- Finish only already-authorized, safe work needing no user input; verify/persist as required. Surface blockers; if user input is needed, ask and wait without calling supercompact.",
    "- Separate real remaining work from optional/speculative follow-ups.",
    "- Pick continue or stop, and one exact next action that is authorized and needs no user input.",
    ...(automatic
      ? [
          "- Auto-trigger may have interrupted active work: choose continue if authorized work is clearly unfinished and needs no input; choose stop only if done, blocked, awaiting input, or unsafe or uncertain. Never invent optional work.",
        ]
      : []),
    "- Re-read changed material if applicable.",
    "",
    `Once ready, call ${AGENT_TOOL_NAME} with continuation, nextAction, and optional extraContext. No confirmation is needed. Only call ${AGENT_TOOL_NAME} after these checks complete.`,
  ].join("\n");
}

export function buildDecisionPrompt(
  preparation?: ConfirmedPreparationContext,
  automaticForce = false,
  continuationOverride?: ContinuationAction,
): string {
  const preparationGuidance = preparation
    ? [
        preparation.authorization
          ? `${noConfirmAuthorizationSubject(preparation.authorization)} authorized:`
          : "User confirmed:",
        `<authorized-preparation>`,
        `Expected continuation: ${preparation.expectedContinuation}`,
        `Exact next action: ${preparation.nextAction}`,
        `</authorized-preparation>`,
        preparation.expectedContinuation === "stop"
          ? "Authorized stop is a hard constraint: decision must be stop."
          : "Authorized continue allows continuing; still choose stop if done, blocked, missing input, or unsafe or uncertain.",
      ].join("\n")
    : automaticForce
      ? "Automatic force threshold reached. Choose continue only for clearly unfinished authorized work needing no user input; else stop."
      : "No preparation supplied. Choose continue only for clearly unfinished authorized work needing no user input; else stop.";

  return [
    automaticForce
      ? "Automatic supercompact: record continuation decision before the handoff."
      : "Record the continuation decision before the handoff.",
    "Use current conversation and authorization boundaries; don't invent or broaden work.",
    preparationGuidance,
    ...(continuationOverride
      ? [
          `User set --${continuationOverride}; continuation is fixed—call ${DECISION_TOOL_NAME} with continuation="${continuationOverride}".`,
        ]
      : []),
    `Decision-only turn: no prose, no other tools. Call ${DECISION_TOOL_NAME} once with continuation=${continuationOverride ?? "continue|stop"}.`,
  ].join("\n\n");
}

export function buildSummaryPrompt(
  extraContext: string,
  preparation?: ConfirmedPreparationContext,
  automaticForce = false,
  continuation?: ContinuationAction,
): string {
  const emphasis = preparation
    ? [
        preparation.authorization
          ? `${noConfirmAuthorizationSubject(preparation.authorization)} authorized:`
          : "User confirmed:",
        "<authorized-preparation>",
        `Authorization: ${preparation.authorization ? noConfirmAuthorizationLabel(preparation.authorization) : "final user confirmation"}`,
        `Expected continuation: ${preparation.expectedContinuation}`,
        `Exact next action: ${preparation.nextAction}`,
        ...(preparation.runExtraContext
          ? [`Run context: ${preparation.runExtraContext}`]
          : []),
        ...(preparation.agentExtraContext
          ? [`Agent summary emphasis: ${preparation.agentExtraContext}`]
          : []),
        "</authorized-preparation>",
        preparation.expectedContinuation === "stop"
          ? "Authorized stop is a hard constraint; keep continuation as stop."
          : "Preserve this intent and exact next action in the handoff.",
        ...(continuation ? [`Recorded continuation: ${continuation}.`] : []),
      ].join("\n")
    : automaticForce
      ? `Automatic force threshold reached. Preserve objective, constraints, progress, and one exact next action. Keep recorded continuation (${continuation ?? "established"}); don't invent optional work.`
      : extraContext.trim()
        ? [
            "User extra context (prioritize within recorded continuation and scope):",
            "<extra-context>",
            extraContext.trim(),
            "</extra-context>",
          ].join("\n")
        : "";

  return [
    "Write the canonical working-memory handoff before compaction using the full current context, including earlier summaries.",
    `Continuation is already recorded${continuation ? ` as ${continuation}` : ""}. Do not change it, call tools, modify files, or continue the task—output only the Markdown handoff (no wrapper, code fence, or commentary).`,
    ...(emphasis ? ["", emphasis] : []),
    "",
    "Prioritize actionable state over closed history. Section order (omit empty sections except Next action, which is required and last):",
    "- Current objective",
    "- Current direction and authorization boundaries",
    "- Current state",
    "- Open decisions or blockers",
    "- Relevant resources by work horizon",
    "- Verified results",
    "- Reported or unverified information",
    "- Completed work, compressed to outcomes and material rationale",
    "- Next action",
    "",
    "Rules:",
    "- Separate verified facts from mutable observations (repo/env/service state—include only if continuation-relevant, noting observation time if useful) and unverified reports.",
    "- If direction changed, state current direction; mention old direction only if needed to prevent wrong continuation, marked obsolete.",
    "- Preserve established non-obvious constraints, prohibitions, source-of-truth decisions, and their rationale; don't infer new ones.",
    "- Group relevant resources by non-empty tiers: Needed now, Needed for confirmed upcoming work, Durable references. Give exact file paths and why each matters; no read ledgers or exhaustive lists.",
    "- Keep reusable environment or test recipes discovered in this session (flags, paths, harness setup) when similar work may continue, even if the task that found them is closed.",
    "- Next action (last, nothing after): one immediate action, owner if known, and required input/approval—or wait for the user if nothing is authorized.",
    "- Facts only, compact bullets, third person for the user. Omit commit/blob hashes, forensic IDs, diary narration, and irrelevant closed history.",
  ].join("\n");
}

const NEXT_ACTION_HEADING = /^#+[ \t]+next action\b.*$/gim;

/** The final Next action section, or undefined when the summary lacks one. */
function nextActionSection(summary: string): string | undefined {
  const heading = [...summary.matchAll(NEXT_ACTION_HEADING)].at(-1);
  if (!heading) return undefined;
  const section = summary.slice(heading.index + heading[0].length).trim();
  return section || undefined;
}

export function buildContinuationMessage(
  parsed: ParsedSuperSummary,
  options: {
    /** Pi's compaction entry already holds the summary, so do not repeat it. */
    summaryInCompaction?: boolean;
    /** The session is saved to a file that the agent can search. */
    hasTranscript?: boolean;
  } = {},
): string {
  const directive =
    parsed.action === "continue"
      ? "Continue the authorized incomplete work now using this summary (don't repeat completed work or merely acknowledge). Respect all recorded constraints; don't broaden scope or duplicate sources of truth."
      : "Do not auto-continue. Keep this summary as context and wait for the user.";
  const preparation = parsed.preparation
    ? [
        parsed.preparation.authorization
          ? "## Authorized preparation outcome"
          : "## Confirmed preparation outcome",
        "",
        parsed.preparation.authorization
          ? `- Authorization: ${noConfirmAuthorizationLabel(parsed.preparation.authorization)}`
          : `- User-confirmed expectation: ${parsed.preparation.expectedContinuation}`,
        ...(parsed.preparation.authorization
          ? [
              `- Authorized expectation: ${parsed.preparation.expectedContinuation}`,
            ]
          : []),
        `- Validated continuation: ${parsed.action}`,
        `- Proposed next action: ${parsed.preparation.nextAction}`,
        ...(parsed.preparation.runExtraContext
          ? [`- Preparation context: ${parsed.preparation.runExtraContext}`]
          : []),
        ...(parsed.preparation.agentExtraContext
          ? [
              `- Additional summary context: ${parsed.preparation.agentExtraContext}`,
            ]
          : []),
        ...(parsed.preparation.expectedContinuation === "continue" &&
        parsed.action === "stop"
          ? [
              "- Safety outcome: downgraded to stop; wait for user direction instead of running the proposed next action.",
            ]
          : []),
        "",
      ]
    : [];

  return [
    "# Supercompaction context",
    "",
    "## Continuation directive",
    "",
    directive,
    "",
    ...preparation,
    "## File-reference guidance",
    "",
    "Listed resources are references, not proof of current state or a reading checklist. Prior conversation was compacted, so files read earlier may no longer be in context—re-read any file whose exact contents matter.",
    "",
    ...(options.hasTranscript
      ? [
          "## Earlier transcript",
          "",
          "The full pre-compaction conversation is in this session's JSONL file (`$PI_SESSION_FILE` in bash). Search it only if a needed detail is missing. Never read the whole file: single lines can exceed 100k characters, so filter entries and truncate long fields.",
          "",
        ]
      : []),
    ...(options.summaryInCompaction
      ? [
          "## Summary",
          "",
          "The compaction summary at the start of this context describes the state at compaction. It was written after the earlier messages between it and this message, so it takes precedence over those messages where they differ. Next action:",
          "",
          nextActionSection(parsed.summary) ?? "See the summary.",
        ]
      : [parsed.summary]),
  ].join("\n");
}

type ContextMessage = ContextEvent["messages"][number];
type CustomContextMessage = Extract<ContextMessage, { role: "custom" }>;

function isPreparationRequestMessage(
  message: ContextMessage,
): message is CustomContextMessage & {
  customType: typeof PREPARATION_REQUEST_TYPE;
} {
  return (
    message.role === "custom" && message.customType === PREPARATION_REQUEST_TYPE
  );
}

function isDecisionRequestMessage(
  message: ContextMessage,
): message is CustomContextMessage & {
  customType: typeof DECISION_REQUEST_TYPE;
} {
  return (
    message.role === "custom" && message.customType === DECISION_REQUEST_TYPE
  );
}

function isSummaryRequestMessage(
  message: ContextMessage,
): message is CustomContextMessage & {
  customType: typeof SUMMARY_REQUEST_TYPE;
} {
  return (
    message.role === "custom" && message.customType === SUMMARY_REQUEST_TYPE
  );
}

function isSectionRequestMessage(
  message: ContextMessage,
): message is CustomContextMessage & {
  customType: typeof SECTION_REQUEST_TYPE;
} {
  return (
    message.role === "custom" && message.customType === SECTION_REQUEST_TYPE
  );
}

function isRestoredContextMessage(
  message: ContextMessage,
): message is CustomContextMessage & {
  customType: typeof CONTEXT_MESSAGE_TYPE;
} {
  return (
    message.role === "custom" && message.customType === CONTEXT_MESSAGE_TYPE
  );
}

function requestIdFromDetails(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  const requestId = (details as SummaryRequestDetails).requestId;
  return typeof requestId === "string" ? requestId : undefined;
}

function preparationIdFromDetails(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  const preparationId = (details as PreparationRequestDetails).preparationId;
  return typeof preparationId === "string" ? preparationId : undefined;
}

function summaryFromDetails(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  const summary = (details as RestoredContextDetails).summary;
  return typeof summary === "string" ? summary : undefined;
}

function createId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizeConfirmationValue(value: string): string {
  return value.trim().split(/\s+/).filter(Boolean).join(" ");
}

export function previewConfirmationValue(value: string): string {
  const words = normalizeConfirmationValue(value).split(" ").filter(Boolean);
  const preview = words.slice(0, 10).join(" ");
  return words.length > 10 ? `${preview}…` : preview;
}

export function buildConfirmationText(
  preparation: ConfirmedPreparationContext,
): string {
  return [
    `Post-compaction behavior: ${preparation.expectedContinuation === "continue" ? "continue authorized work" : "stop and wait"}`,
    `Next action: ${previewConfirmationValue(preparation.nextAction)}`,
    ...(preparation.runExtraContext
      ? [
          `Preparation context: ${normalizeConfirmationValue(preparation.runExtraContext)}`,
        ]
      : []),
    ...(preparation.agentExtraContext
      ? [
          `Additional summary context: ${previewConfirmationValue(preparation.agentExtraContext)}`,
        ]
      : []),
    "Confirming will begin the canonical super-summary and native compaction immediately.",
  ].join("\n\n");
}

export default function supercompactExtension(pi: ExtensionAPI): void {
  pi.registerFlag("supercompact-auto", {
    type: "boolean",
    description: "Enable automatic supercompaction for this Pi process",
  });
  pi.registerFlag("no-supercompact-auto", {
    type: "boolean",
    description: "Disable automatic supercompaction for this Pi process",
  });

  pi.registerEntryRenderer(CONTINUATION_OUTCOME_ENTRY_TYPE, (entry) => {
    const message =
      isRecord(entry.data) && typeof entry.data.message === "string"
        ? entry.data.message
        : "";
    return staticComponent(message ? [message] : []);
  });

  // Looks like Pi's own row for a compaction.
  pi.registerEntryRenderer<SectionMarker>(
    SECTION_MARKER_TYPE,
    ({ data: marker }, { expanded, keyHint }, theme) => {
      if (!marker) return undefined;
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      const addText = (text: string) =>
        box.addChild(new Text(theme.fg("customMessageText", text), 0, 0));
      box.addChild(
        new Text(
          theme.fg("customMessageLabel", theme.bold("[section compacted]")),
          0,
          0,
        ),
      );
      box.addChild(new Spacer(1));
      addText(describeSizes(marker));
      addText(describeEnds(marker.from, marker.to).join("\n"));
      if (marker.summary) {
        box.addChild(new Spacer(1));
        box.addChild(
          expanded
            ? new Markdown(marker.summary, 0, 0, getMarkdownTheme(), {
                color: (text) => theme.fg("customMessageText", text),
              })
            : new Text(
                keyHint("app.tools.expand", "to read the summary"),
                0,
                0,
              ),
        );
      }
      return box;
    },
  );

  let request: SupercompactRequest | undefined;
  /** Shown by Pi's expandable compaction row, so the reply need not repeat it. */
  let latestCompactionSummary: string | undefined;
  let configuredPermission: ConfiguredPermission = "denied";
  let configuredAutomatic: AutomaticPolicy = {
    enabled: false,
    prepareAtPercent: DEFAULT_PREPARE_AT_PERCENT,
    forceAtPercent: DEFAULT_FORCE_AT_PERCENT,
  };
  let sessionPermissionOverride: SessionPermissionOverride | undefined;
  let sessionAutomaticOverride: SessionAutomaticOverride | undefined;
  let softThresholdAttempted = false;
  let forceThresholdAttempted = false;
  let preparationGrant: PreparationGrant | undefined;
  let oneShotNoConfirmGrant: OneShotNoConfirmGrant | undefined;
  let confirmationId: string | undefined;
  let confirmationAbortController: AbortController | undefined;
  let confirmationRevoked = false;
  let sectionJob: SectionRequest | SectionJob | undefined;
  let reviewSections = false;
  let replacedSystemPrompt: ContextMessage | undefined;
  const abortedConfirmationIds = new Set<string>();
  const activeDecisionToolCallIds = new Set<string>();

  const refreshLatestCompactionSummary = (ctx: ExtensionContext): void => {
    latestCompactionSummary = ctx.sessionManager
      .getBranch()
      .flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : []))
      .at(-1)
      ?.trim();
  };

  // Display only: the session and the model keep the full reply. A reply that
  // is aborted, fails or is not used by the compaction shows when it ends.
  pi.registerMarkdownTransformer(
    (markdown, { isStreaming }) => {
      if (isStreaming) {
        return request?.phase === "awaiting-summary" ? "" : markdown;
      }
      const text = markdown.trim();
      const pending =
        request && !request.compactionCompleted
          ? request.summary?.trim()
          : undefined;
      return text && (text === pending || text === latestCompactionSummary)
        ? ""
        : markdown;
    },
    { messageTypes: ["assistant"] },
  );

  const effectivePermission = (): AgentPermission =>
    sessionPermissionOverride ?? configuredPermission;

  const cliAutomaticOverride = (): boolean | undefined => {
    const enabled = pi.getFlag("supercompact-auto") === true;
    const disabled = pi.getFlag("no-supercompact-auto") === true;
    if (disabled) return false;
    return enabled ? true : undefined;
  };

  const automaticEnabled = (): boolean =>
    sessionAutomaticOverride ??
    cliAutomaticOverride() ??
    configuredAutomatic.enabled;

  const resetAutomaticThresholds = (): void => {
    softThresholdAttempted = false;
    forceThresholdAttempted = false;
  };

  /** Runs after every change of a supercompaction's state. */
  const updateStatus = (ctx: ExtensionContext): void => {
    // It may have ended without another turn.
    continueWaitingSection();
    if (!ctx.hasUI) return;
    const status =
      confirmationId && !confirmationRevoked
        ? "Supercompact: awaiting confirmation 🗜️ "
        : preparationGrant && !preparationGrant.consumed
          ? "Supercompact: preparing 🗜️ "
          : oneShotNoConfirmGrant
            ? "Supercompact: agent-driven-allow-once 🗜️ "
            : sessionPermissionOverride === "allowed-noconfirm"
              ? "Supercompact: agent-driven-allow 🗜️ "
              : undefined;
    ctx.ui.setStatus(STATUS_KEY, status);
  };

  const persistSessionPermissionOverride = (): void => {
    if (!sessionPermissionOverride) return;
    pi.appendEntry<SessionPermissionEntryData>(SESSION_PERMISSION_ENTRY_TYPE, {
      permission: sessionPermissionOverride,
    });
  };

  const persistSessionAutomaticOverride = (): void => {
    if (sessionAutomaticOverride === undefined) return;
    pi.appendEntry<SessionAutomaticEntryData>(SESSION_AUTOMATIC_ENTRY_TYPE, {
      enabled: sessionAutomaticOverride,
    });
  };

  const restoreSessionPermissionOverride = (
    ctx: ExtensionContext,
  ): SessionPermissionOverride | undefined => {
    const branch = ctx.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (
        entry?.type !== "custom" ||
        entry.customType !== SESSION_PERMISSION_ENTRY_TYPE
      ) {
        continue;
      }

      if (!isRecord(entry.data)) return "denied";
      const permission = entry.data.permission;
      return permission === "allowed-noconfirm" || permission === "denied"
        ? permission
        : "denied";
    }
    return undefined;
  };

  const restoreSessionAutomaticOverride = (
    ctx: ExtensionContext,
  ): SessionAutomaticOverride | undefined => {
    const branch = ctx.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (
        entry?.type !== "custom" ||
        entry.customType !== SESSION_AUTOMATIC_ENTRY_TYPE
      ) {
        continue;
      }
      if (!isRecord(entry.data) || typeof entry.data.enabled !== "boolean") {
        return undefined;
      }
      return entry.data.enabled;
    }
    return undefined;
  };

  const unavailableTools = (toolNames: string[]): string[] => {
    const activeTools = pi.getActiveTools();
    return toolNames.filter((toolName) => !activeTools.includes(toolName));
  };

  const unavailableToolsMessage = (toolNames: string[]): string | undefined => {
    const missing = unavailableTools(toolNames);
    if (missing.length === 0) return undefined;

    const descriptions = missing.map((toolName) =>
      toolName === DECISION_TOOL_NAME
        ? `the internal decision tool ${DECISION_TOOL_NAME}`
        : toolName === SECTION_TOOL_NAME
          ? `the section tool ${SECTION_TOOL_NAME}`
          : `the public request tool ${AGENT_TOOL_NAME}`,
    );
    return `Supercompaction cannot start because ${descriptions.join(" and ")} ${missing.length === 1 ? "is" : "are"} unavailable in the current Pi tool selection. Re-enable ${missing.length === 1 ? "it" : "them"} or reload with the extension tools available.`;
  };

  const withNoAutomaticRetry = (message: string): string =>
    /(?:no automatic retry|do not retry automatically)/i.test(message)
      ? message
      : `${message.replace(/[.\s]+$/, "")}. No automatic retry will occur.`;

  const loadConfiguredPolicy = (ctx: ExtensionContext): ConfiguredPolicy => {
    const projectTrusted = ctx.isProjectTrusted();
    let manager: SettingsManager;
    try {
      manager = SettingsManager.create(ctx.cwd, getAgentDir(), {
        projectTrusted,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(
        ctx,
        `Ignoring invalid supercompact config: unable to load settings (${message})`,
        "warning",
      );
      return strictConfiguredPolicy();
    }
    const settingsErrors = manager.drainErrors();
    if (settingsErrors.length > 0) {
      for (const settingsError of settingsErrors) {
        const path =
          settingsError.scope === "global"
            ? join(getAgentDir(), SETTINGS_FILE_NAME)
            : join(ctx.cwd, CONFIG_DIR_NAME, SETTINGS_FILE_NAME);
        const message =
          settingsError.error instanceof Error
            ? settingsError.error.message
            : String(settingsError.error);
        notify(
          ctx,
          `Ignoring invalid supercompact config at ${path}: unable to load settings (${message})`,
          "warning",
        );
      }
      return strictConfiguredPolicy();
    }

    const globalSettings = manager.getGlobalSettings();
    const projectSettings = manager.getProjectSettings();
    const globalResult = readAgentRequestConfig(
      globalSettings,
      "global settings.pi-supercompact",
    );
    const projectResult = projectTrusted
      ? readAgentRequestConfig(
          projectSettings,
          "trusted project settings.pi-supercompact",
        )
      : { kind: "absent" as const };

    for (const [scope, result] of [
      ["global", globalResult],
      ["trusted project", projectResult],
    ] as const) {
      if (result.kind === "invalid") {
        const path =
          scope === "global"
            ? join(getAgentDir(), SETTINGS_FILE_NAME)
            : join(ctx.cwd, CONFIG_DIR_NAME, SETTINGS_FILE_NAME);
        notify(
          ctx,
          `Ignoring invalid supercompact config at ${path}: ${result.error}`,
          "warning",
        );
      }
    }

    if (globalResult.kind === "invalid" || projectResult.kind === "invalid") {
      return strictConfiguredPolicy();
    }

    const merged = mergeConfiguredPolicy(
      globalResult.kind === "valid" ? globalResult.config : {},
      projectResult.kind === "valid" ? projectResult.config : {},
    );
    const policy = policyFromConfig(merged);
    if (!policy) {
      const path =
        projectResult.kind === "valid"
          ? join(ctx.cwd, CONFIG_DIR_NAME, SETTINGS_FILE_NAME)
          : join(getAgentDir(), SETTINGS_FILE_NAME);
      notify(
        ctx,
        `Ignoring invalid supercompact config at ${path}: ${INVALID_THRESHOLDS_MESSAGE}`,
        "warning",
      );
      return strictConfiguredPolicy();
    }
    return policy;
  };

  const applyConfiguredPolicy = (ctx: ExtensionContext): void => {
    const policy = loadConfiguredPolicy(ctx);
    configuredPermission = policy.permission;
    configuredAutomatic = policy.automatic;
    reviewSections = policy.reviewSections;
  };

  const clearDecisionState = (ctx?: ExtensionContext): void => {
    activeDecisionToolCallIds.clear();
    if (ctx) setWorkingMessage(ctx);
  };

  const clearConsumedPreparation = (): void => {
    if (preparationGrant?.consumed) preparationGrant = undefined;
  };

  const cancelPreNativeWorkflow = (ctx: ExtensionContext): boolean => {
    if (
      request &&
      (request.phase === "compacting" || request.compactionCompleted)
    ) {
      return false;
    }
    if (!request && !preparationGrant) return false;

    request = undefined;
    preparationGrant = undefined;
    clearDecisionState(ctx);
    updateStatus(ctx);
    return true;
  };

  const fail = (ctx: ExtensionContext, message: string): void => {
    const hidSummary = Boolean(request?.summary);
    clearDecisionState(ctx);
    request = undefined;
    // Pi has no plain redraw call; this one redraws replies, so the hidden
    // summary appears.
    if (hidSummary && ctx.hasUI) ctx.ui.setHiddenThinkingLabel();
    confirmationAbortController?.abort();
    confirmationId = undefined;
    confirmationAbortController = undefined;
    confirmationRevoked = false;
    clearConsumedPreparation();
    updateStatus(ctx);
    notify(
      ctx,
      `Supercompact failed: ${withNoAutomaticRetry(message)}`,
      "error",
    );
  };

  pi.registerTool({
    name: DECISION_TOOL_NAME,
    label: "Supercompact Decision",
    description:
      "Internal continuation marker for the decision turn; call only when requested.",
    parameters: DecisionParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (request?.phase !== "awaiting-decision") {
        return {
          content: [],
          details: { ignored: true },
        };
      }
      if (!request.currentBatchValid) {
        throw new Error(
          `Call ${DECISION_TOOL_NAME} exactly once in the decision-only response and do not call any other tool.`,
        );
      }
      if (
        request.continuationOverride &&
        params.continuation !== request.continuationOverride
      ) {
        throw explicitContinuationError(request.continuationOverride);
      }
      if (
        request.preparation?.expectedContinuation === "stop" &&
        params.continuation === "continue"
      ) {
        throw new Error(
          "The authorized stop is a hard constraint. Correct the decision to stop; continuation is not authorized.",
        );
      }

      request.action = params.continuation;
      request.continuationOverride = undefined;
      request.phase = "decision-ready";
      request.attempts = 0;
      clearDecisionState(ctx);

      return {
        content: [
          {
            type: "text",
            text: `Recorded supercompact continuation decision: ${params.continuation}.`,
          },
        ],
        details: {
          requestId: request.id,
          continuation: params.continuation,
        } satisfies DecisionToolDetails,
        terminate: true,
      };
    },
    renderCall() {
      return staticComponent([]);
    },
    renderResult(result, _options, _theme, context) {
      if (!context.isError) return staticComponent([]);
      const message =
        isRecord(result) && Array.isArray(result.content)
          ? result.content
              .filter(
                (part): part is { type: "text"; text: string } =>
                  isRecord(part) &&
                  part.type === "text" &&
                  typeof part.text === "string",
              )
              .map((part) => part.text)
              .join(" ")
              .trim()
          : "";
      return staticComponent([
        message ||
          "Continuation metadata was invalid; correct it as instructed.",
      ]);
    },
  });

  const beginSupercompact = (
    extraContext: string,
    preparation: ConfirmedPreparationContext | undefined,
    ctx: ExtensionContext,
    automaticForce = false,
    continuationOverride?: ContinuationAction,
  ): { started: true } | { started: false; reason: string } => {
    if (request) {
      return {
        started: false,
        reason:
          "Supercompaction is already in progress. Do not submit another request; wait for the existing workflow to settle.",
      };
    }

    const unavailable = unavailableToolsMessage(
      preparation ? [] : [DECISION_TOOL_NAME],
    );
    if (unavailable) {
      return { started: false, reason: unavailable };
    }

    const idle = ctx.isIdle();
    const id = createId();
    const prepared = preparation !== undefined;
    request = {
      id,
      phase: prepared ? "queued-summary" : "queued-decision",
      compactionCompleted: false,
      attempts: 0,
      currentBatchValid: false,
      extraContext: extraContext.trim(),
      automaticForce,
      preparation,
      ...(continuationOverride ? { continuationOverride } : {}),
      ...(prepared ? { action: preparation.expectedContinuation } : {}),
    };

    if (preparationGrant && preparation) preparationGrant.consumed = true;
    updateStatus(ctx);

    const continuationNotice = continuationOverride
      ? continuationOverrideNotification(continuationOverride)
      : undefined;
    const extraInstructions = extraContext
      ? `Extra instructions: ${extraContext}`
      : undefined;
    if (!idle) {
      notify(
        ctx,
        [
          "Supercompaction queued; finishing the current tool batch first.",
          ...(continuationNotice ? [continuationNotice] : []),
          ...(extraInstructions ? [extraInstructions] : []),
        ].join("\n"),
      );
    } else if (continuationNotice || extraInstructions) {
      notify(
        ctx,
        [
          ...(continuationNotice ? [continuationNotice] : []),
          ...(extraInstructions ? [extraInstructions] : []),
        ].join("\n"),
      );
    }

    try {
      pi.sendMessage(
        prepared
          ? {
              customType: SUMMARY_REQUEST_TYPE,
              content: buildSummaryPrompt(
                extraContext,
                preparation,
                automaticForce,
                preparation.expectedContinuation,
              ),
              display: false,
              details: { version: 4, requestId: id },
            }
          : {
              customType: DECISION_REQUEST_TYPE,
              content: buildDecisionPrompt(
                preparation,
                automaticForce,
                continuationOverride,
              ),
              display: false,
              details: { version: 4, requestId: id },
            },
        idle
          ? { triggerTurn: true, deliverAs: "steer" }
          : { deliverAs: "steer" },
      );
      return { started: true };
    } catch (error) {
      clearDecisionState(ctx);
      request = undefined;
      clearConsumedPreparation();
      updateStatus(ctx);
      return {
        started: false,
        reason: `Supercompact failed: ${withNoAutomaticRetry(error instanceof Error ? error.message : String(error))}`,
      };
    }
  };

  const queueSummary = (ctx: ExtensionContext): void => {
    if (!request || request.phase !== "decision-ready" || !request.action) {
      return;
    }

    const id = request.id;
    request.phase = "queued-summary";
    request.currentBatchValid = false;
    notify(ctx, "Creating super-summary.");

    try {
      pi.sendMessage(
        {
          customType: SUMMARY_REQUEST_TYPE,
          content: buildSummaryPrompt(
            request.extraContext,
            request.preparation,
            request.automaticForce,
            request.action,
          ),
          display: false,
          details: { version: 4, requestId: id },
        },
        ctx.isIdle()
          ? { triggerTurn: true, deliverAs: "steer" }
          : { deliverAs: "steer" },
      );
    } catch (error) {
      fail(ctx, error instanceof Error ? error.message : String(error));
    }
  };

  const startCompaction = (ctx: ExtensionContext): void => {
    if (
      !request ||
      request.phase !== "summary-ready" ||
      !request.action ||
      !request.summary
    ) {
      return;
    }

    request.phase = "compacting";
    request.continuationOverride = undefined;
    setWorkingMessage(ctx);
    const outcomeMessage =
      request.action === "continue"
        ? "Super-summary prepared. After compaction, the agent will continue working."
        : "Super-summary prepared. After compaction, the agent will wait for further instructions before proceeding.";
    pi.appendEntry(CONTINUATION_OUTCOME_ENTRY_TYPE, {
      continuation: request.action,
      message: outcomeMessage,
    });

    if (request.compactionCompleted) {
      finish(ctx, undefined);
      return;
    }

    try {
      ctx.compact({
        onComplete: (result) => finish(ctx, result.summary),
        onError: (error) => fail(ctx, error.message),
      });
    } catch (error) {
      fail(ctx, error instanceof Error ? error.message : String(error));
    }
  };

  const finish = (
    ctx: ExtensionContext,
    compactionSummary: string | undefined,
  ): void => {
    if (
      !request ||
      request.phase !== "compacting" ||
      !request.action ||
      !request.summary
    ) {
      return;
    }

    const parsed: ParsedSuperSummary = {
      action: request.action,
      summary: request.summary,
      preparation: request.preparation,
    };
    const content = buildContinuationMessage(parsed, {
      summaryInCompaction: compactionSummary === parsed.summary,
      hasTranscript: ctx.sessionManager.getSessionFile() !== undefined,
    });
    request = undefined;
    clearConsumedPreparation();
    updateStatus(ctx);

    const message = {
      customType: CONTEXT_MESSAGE_TYPE,
      content,
      display: false,
      details: {
        version: 3,
        continuation: parsed.action,
        summary: parsed.summary,
        preparation: parsed.preparation,
      },
    };

    try {
      if (parsed.action === "continue") {
        pi.sendMessage(message, {
          triggerTurn: true,
          deliverAs: "steer",
        });
        return;
      }

      pi.sendMessage(
        message,
        ctx.isIdle() ? undefined : { deliverAs: "nextTurn" },
      );
    } catch (error) {
      notify(
        ctx,
        `Supercompact failed to restore its canonical context: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };

  const cancelPendingConfirmation = (): boolean => {
    if (!confirmationId) return false;
    confirmationRevoked = true;
    confirmationAbortController?.abort();
    return true;
  };

  const resolveAuthorization = (): {
    permission: AgentPermission;
    grantId?: string;
    oneShotGrantId?: string;
    noConfirmAuthorization?: NoConfirmAuthorization;
  } => {
    if (oneShotNoConfirmGrant) {
      return {
        permission: "allowed-noconfirm",
        oneShotGrantId: oneShotNoConfirmGrant.id,
        noConfirmAuthorization: "one-shot-no-confirm",
      };
    }

    const grant =
      preparationGrant &&
      !preparationGrant.consumed &&
      !preparationGrant.revoked
        ? preparationGrant
        : undefined;

    if (grant) {
      return {
        permission: "allowed-noconfirm",
        grantId: grant.id,
        noConfirmAuthorization:
          grant.origin === "automatic"
            ? "automatic-no-confirm"
            : "prepared-no-confirm",
      };
    }
    if (sessionPermissionOverride === "allowed-noconfirm") {
      return {
        permission: "allowed-noconfirm",
        noConfirmAuthorization: "session-no-confirm",
      };
    }
    const permission = effectivePermission();
    if (permission === "allowed-noconfirm") {
      return {
        permission,
        noConfirmAuthorization: "configured-no-confirm",
      };
    }
    return { permission };
  };

  pi.registerTool({
    name: SECTION_TOOL_NAME,
    label: "Supercompact Section",
    description:
      "Compact the part of the conversation you picked. Works only after the user runs /supercompact section --agent.",
    parameters: SectionToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params) {
      if (sectionJob?.state !== "picking") {
        throw new Error(
          sectionJob
            ? "A section is already being compacted."
            : "Only the user can start this, with /supercompact section --agent.",
        );
      }
      const { requestId, ctx, source } = sectionJob;
      const pick = readPick(source, params.from, params.to);
      sectionJob = {
        ...createSectionJob(source, pick, params.instructions ?? "", ctx),
        state: "queued",
        requestId,
      };
      showSectionProgress(ctx, "waiting for the agent to finish");
      const { rows } = source;
      const ends = [pick.first, ...(pick.first === pick.end ? [] : [pick.end])]
        .map((row) => `"${previewWords(rows[row].text)}"`)
        .join(" to ");
      return {
        content: [
          {
            type: "text",
            text: `Compacting ${pick.description}: ${ends}. It runs in the background after this turn; do not wait for it.`,
          },
        ],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: AGENT_TOOL_NAME,
    label: "Supercompact",
    description:
      "Request supercompaction after preparation (refresh durable context, wrap up authorized work, surface blockers, pick continue/stop and one next action). Availability is not authorization; don't retry denied, declined, revoked, busy, unavailable, or confirmation-required headless requests.",
    parameters: AgentToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (request) {
        throw new Error(
          "Supercompaction is already in progress. Do not submit another request; wait for the existing workflow to settle.",
        );
      }
      if (confirmationId) {
        throw new Error(
          "A supercompact confirmation is already awaiting the user's response. Do not open or retry another request; wait for the result.",
        );
      }

      const authorization = resolveAuthorization();
      if (authorization.permission === "denied") {
        throw new Error(
          sessionPermissionOverride === "denied"
            ? "The user explicitly denied agent-driven supercompaction requests for this live session. Only the user can reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once. Do not retry automatically; wait for the user."
            : "Agent-driven supercompaction is not authorized. The user must run /supercompact run for a prepared one-off request, /supercompact agent-driven-allow for live-session permission, or /supercompact agent-driven-allow-once for one request. Do not retry automatically; wait for the user.",
        );
      }
      const bypassConfirmation =
        authorization.permission === "allowed-noconfirm";
      if (!ctx.hasUI && !bypassConfirmation) {
        throw new Error(
          "Agent-driven supercompaction requires TUI or RPC confirmation because agentRequestsRequireConfirmation is enabled. The user must invoke /supercompact force explicitly, configure agentRequestsRequireConfirmation as false, or use /supercompact agent-driven-allow or /supercompact agent-driven-allow-once. Do not retry automatically.",
        );
      }

      const nextAction = params.nextAction.trim();
      if (!nextAction) {
        throw new Error(
          "Supply one concrete next action, or explicitly state that the agent will wait for the user.",
        );
      }
      const grantId = authorization.grantId;
      const oneShotGrantId = authorization.oneShotGrantId;
      const grantContinuationOverride =
        grantId && preparationGrant?.id === grantId
          ? preparationGrant.continuationOverride
          : undefined;
      if (
        grantContinuationOverride &&
        params.continuation !== grantContinuationOverride
      ) {
        throw explicitContinuationError(grantContinuationOverride);
      }
      const preparation: ConfirmedPreparationContext = {
        ...(authorization.noConfirmAuthorization
          ? { authorization: authorization.noConfirmAuthorization }
          : {}),
        expectedContinuation: params.continuation,
        nextAction,
        ...(grantId && preparationGrant?.extraContext
          ? { runExtraContext: preparationGrant.extraContext }
          : {}),
        ...(params.extraContext?.trim()
          ? { agentExtraContext: params.extraContext.trim() }
          : {}),
      };

      if (bypassConfirmation) {
        const currentAuthorization = resolveAuthorization();
        if (
          currentAuthorization.permission !== "allowed-noconfirm" ||
          currentAuthorization.grantId !== grantId ||
          currentAuthorization.oneShotGrantId !== oneShotGrantId ||
          currentAuthorization.noConfirmAuthorization !==
            authorization.noConfirmAuthorization
        ) {
          throw new Error(
            "Supercompaction authorization expired before execution began. Do not retry automatically; wait for the user to reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once.",
          );
        }

        const result = beginSupercompact("", preparation, ctx);
        if (!result.started) {
          if (grantId && preparationGrant?.id === grantId) {
            preparationGrant = undefined;
          }
          updateStatus(ctx);
          throw new Error(result.reason);
        }

        if (grantId && preparationGrant?.id === grantId) {
          preparationGrant.continuationOverride = undefined;
        }
        if (oneShotGrantId && oneShotNoConfirmGrant?.id === oneShotGrantId) {
          oneShotNoConfirmGrant = undefined;
          updateStatus(ctx);
        }

        const authorizationSubject = noConfirmAuthorizationSubject(
          authorization.noConfirmAuthorization!,
        );
        notify(
          ctx,
          `Supercompaction is proceeding: ${noConfirmAuthorizationLabel(authorization.noConfirmAuthorization!)}.`,
        );
        return {
          content: [
            {
              type: "text",
              text: `${authorizationSubject} authorized this request. Canonical summary and native compaction were queued without a confirmation dialog.`,
            },
          ],
          details: {
            status: "queued",
            authorization: authorization.noConfirmAuthorization,
            continuation: preparation.expectedContinuation,
            nextAction: preparation.nextAction,
          },
        };
      }

      const currentConfirmationId = createId();
      const currentConfirmationAbortController = new AbortController();
      confirmationId = currentConfirmationId;
      confirmationAbortController = currentConfirmationAbortController;
      confirmationRevoked = false;
      updateStatus(ctx);

      const dialogSignal = signal
        ? AbortSignal.any([signal, currentConfirmationAbortController.signal])
        : currentConfirmationAbortController.signal;
      let confirmed: boolean;
      try {
        confirmed = await ctx.ui.confirm(
          "Confirm agent-driven supercompaction",
          buildConfirmationText(preparation),
          { signal: dialogSignal },
        );
      } catch {
        const aborted = abortedConfirmationIds.delete(currentConfirmationId);
        const revoked =
          !aborted &&
          (confirmationId !== currentConfirmationId || confirmationRevoked);
        if (confirmationId === currentConfirmationId) {
          confirmationId = undefined;
          confirmationAbortController = undefined;
          confirmationRevoked = false;
          if (grantId && preparationGrant?.id === grantId) {
            preparationGrant = undefined;
          }
          updateStatus(ctx);
          notify(
            ctx,
            revoked
              ? "Supercompaction authorization was revoked."
              : aborted
                ? "Supercompaction was aborted."
                : "Supercompaction confirmation was canceled.",
            "warning",
          );
        }
        return {
          content: [
            {
              type: "text",
              text: revoked
                ? "Supercompaction authorization was revoked while confirmation was open. Do not retry automatically; wait for the user to reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once."
                : aborted
                  ? "Supercompaction was aborted before native compaction began. Wait for user direction."
                  : "Supercompaction confirmation was canceled. Do not retry automatically; wait for user direction.",
            },
          ],
          details: {
            status: revoked ? "revoked" : aborted ? "aborted" : "canceled",
          },
        };
      }

      if (confirmationId !== currentConfirmationId) {
        const aborted = abortedConfirmationIds.delete(currentConfirmationId);
        return {
          content: [
            {
              type: "text",
              text: aborted
                ? "Supercompaction was aborted before native compaction began. Wait for user direction."
                : "Supercompaction authorization was revoked while confirmation was open. Do not retry automatically; wait for the user to reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once.",
            },
          ],
          details: { status: aborted ? "aborted" : "revoked" },
        };
      }
      if (confirmationRevoked) {
        confirmationId = undefined;
        confirmationAbortController = undefined;
        confirmationRevoked = false;
        updateStatus(ctx);
        return {
          content: [
            {
              type: "text",
              text: "Supercompaction authorization was revoked while confirmation was open. Do not retry automatically; wait for the user to reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once.",
            },
          ],
          details: { status: "revoked" },
        };
      }

      confirmationId = undefined;
      confirmationAbortController = undefined;
      confirmationRevoked = false;
      if (!confirmed) {
        if (grantId && preparationGrant?.id === grantId) {
          preparationGrant = undefined;
        }
        updateStatus(ctx);
        notify(ctx, "Agent-driven supercompaction was declined.", "warning");
        return {
          content: [
            {
              type: "text",
              text: "The user declined supercompaction. Do not retry automatically; wait for user direction.",
            },
          ],
          details: { status: "declined" },
        };
      }

      const stillAuthorized =
        effectivePermission() !== "denied" ||
        Boolean(
          grantId &&
          preparationGrant?.id === grantId &&
          !preparationGrant.consumed &&
          !preparationGrant.revoked,
        );
      if (!stillAuthorized) {
        updateStatus(ctx);
        return {
          content: [
            {
              type: "text",
              text: "Supercompaction authorization expired before confirmation completed. Do not retry automatically; wait for the user to reauthorize with /supercompact run, /supercompact agent-driven-allow, or /supercompact agent-driven-allow-once.",
            },
          ],
          details: { status: "expired" },
        };
      }

      const result = beginSupercompact("", preparation, ctx);
      if (!result.started) {
        if (grantId && preparationGrant?.id === grantId) {
          preparationGrant = undefined;
        }
        updateStatus(ctx);
        throw new Error(result.reason);
      }

      return {
        content: [
          {
            type: "text",
            text: "Supercompaction confirmed and queued.",
          },
        ],
        details: {
          status: "queued",
          continuation: preparation.expectedContinuation,
          nextAction: preparation.nextAction,
        },
      };
    },
  });

  const setAutomaticMode = (
    enabled: SessionAutomaticOverride,
    ctx: ExtensionContext,
  ): void => {
    if (sessionAutomaticOverride === enabled) {
      notify(
        ctx,
        `Automatic supercompact is already ${enabled ? "enabled" : "disabled"} for this live session.`,
      );
      return;
    }
    sessionAutomaticOverride = enabled;
    persistSessionAutomaticOverride();
    notify(
      ctx,
      `Automatic supercompact is ${enabled ? "enabled" : "disabled"} for this live session.`,
    );
  };

  pi.on("session_tree", (_event, ctx) => {
    dropUnstartedSection(ctx);
    refreshLatestCompactionSummary(ctx);
  });

  pi.on("session_start", (event, ctx) => {
    dropUnstartedSection(ctx);
    replacedSystemPrompt = undefined;
    refreshLatestCompactionSummary(ctx);
    const canceledPreparation = Boolean(
      (preparationGrant && !preparationGrant.consumed) || confirmationId,
    );
    const canceledOneShotPermission = Boolean(oneShotNoConfirmGrant);
    clearDecisionState(ctx);
    request = undefined;
    preparationGrant = undefined;
    oneShotNoConfirmGrant = undefined;
    confirmationAbortController?.abort();
    confirmationId = undefined;
    confirmationAbortController = undefined;
    confirmationRevoked = false;
    abortedConfirmationIds.clear();
    sessionPermissionOverride =
      event.reason === "reload"
        ? restoreSessionPermissionOverride(ctx)
        : undefined;
    sessionAutomaticOverride =
      event.reason === "reload"
        ? restoreSessionAutomaticOverride(ctx)
        : undefined;
    resetAutomaticThresholds();
    applyConfiguredPolicy(ctx);
    if (
      pi.getFlag("supercompact-auto") === true &&
      pi.getFlag("no-supercompact-auto") === true
    ) {
      notify(
        ctx,
        "Both --supercompact-auto and --no-supercompact-auto were supplied; automatic supercompact is disabled.",
        "warning",
      );
    }
    updateStatus(ctx);
    if (canceledPreparation) {
      notify(ctx, "Pending pre-compaction preparation was canceled.");
    }
    if (canceledOneShotPermission) {
      notify(ctx, "Pending one-shot agent-driven permission was canceled.");
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    dropSectionJob(ctx, SESSION_ENDED);
    replacedSystemPrompt = undefined;
    latestCompactionSummary = undefined;
    const canceledPreparation = Boolean(
      (preparationGrant && !preparationGrant.consumed) || confirmationId,
    );
    const canceledOneShotPermission = Boolean(oneShotNoConfirmGrant);
    clearDecisionState(ctx);
    request = undefined;
    preparationGrant = undefined;
    oneShotNoConfirmGrant = undefined;
    confirmationAbortController?.abort();
    confirmationId = undefined;
    confirmationAbortController = undefined;
    confirmationRevoked = false;
    abortedConfirmationIds.clear();
    sessionPermissionOverride = undefined;
    sessionAutomaticOverride = undefined;
    resetAutomaticThresholds();
    applyConfiguredPolicy(ctx);
    updateStatus(ctx);
    if (canceledPreparation) {
      notify(ctx, "Pending pre-compaction preparation was canceled.");
    }
    if (canceledOneShotPermission) {
      notify(ctx, "Pending one-shot agent-driven permission was canceled.");
    }
  });

  /** Leave out what only served a finished workflow. Undefined when nothing does. */
  const removeWorkflowMessages = (
    allMessages: ContextMessage[],
  ): ContextMessage[] | undefined => {
    const activeDecisionRequestId =
      request?.phase === "queued-decision" ||
      request?.phase === "awaiting-decision"
        ? request.id
        : undefined;
    const activeSummaryRequestId =
      request?.phase === "queued-summary" ||
      request?.phase === "awaiting-summary"
        ? request.id
        : undefined;
    // Keep the preparation prompt until the request finishes. Removing it when
    // the request starts would change the history before the preparation work,
    // and the summary request would miss the prompt cache.
    const activePreparationId =
      preparationGrant && (request || !preparationGrant.consumed)
        ? preparationGrant.id
        : undefined;
    const activeSectionRequestId =
      sectionJob?.state === "picking" || sectionJob?.state === "queued"
        ? sectionJob.requestId
        : undefined;
    const preserveActiveDecisionArtifacts =
      request?.phase === "awaiting-decision";

    let latestContextIndex = -1;
    const restoredSummaries = new Set<string>();
    allMessages.forEach((message, index) => {
      if (!isRestoredContextMessage(message)) return;
      latestContextIndex = index;
      const summary = summaryFromDetails(message.details);
      if (summary) restoredSummaries.add(summary);
    });

    let changed = false;
    const messages: ContextMessage[] = [];

    allMessages.forEach((message, index) => {
      if (isPreparationRequestMessage(message)) {
        if (preparationIdFromDetails(message.details) === activePreparationId) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (isDecisionRequestMessage(message)) {
        if (requestIdFromDetails(message.details) === activeDecisionRequestId) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (isSummaryRequestMessage(message)) {
        if (requestIdFromDetails(message.details) === activeSummaryRequestId) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (isSectionRequestMessage(message)) {
        if (requestIdFromDetails(message.details) === activeSectionRequestId) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (isRestoredContextMessage(message)) {
        if (index === latestContextIndex) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (
        message.role === "toolResult" &&
        message.toolName === DECISION_TOOL_NAME
      ) {
        if (
          preserveActiveDecisionArtifacts &&
          activeDecisionToolCallIds.has(message.toolCallId)
        ) {
          messages.push(message);
        } else {
          changed = true;
        }
        return;
      }

      if (message.role === "assistant") {
        const assistantText = textFromAssistant(message);
        if (
          assistantText === LEGACY_SUMMARY_PLACEHOLDER ||
          restoredSummaries.has(assistantText)
        ) {
          changed = true;
          return;
        }

        if (!Array.isArray(message.content)) {
          messages.push(message);
          return;
        }

        const content = message.content.filter((part) => {
          if (!isDecisionToolCallPart(part)) return true;
          if (
            preserveActiveDecisionArtifacts &&
            isRecord(part) &&
            typeof part.id === "string" &&
            activeDecisionToolCallIds.has(part.id)
          ) {
            return true;
          }
          changed = true;
          return false;
        });

        if (content.length === 0) {
          if (content.length !== message.content.length) changed = true;
          return;
        }
        if (content.length !== message.content.length) {
          messages.push({ ...message, content });
        } else {
          messages.push(message);
        }
        return;
      }

      messages.push(message);
    });

    return changed ? messages : undefined;
  };

  pi.on("context", (event) => {
    const messages = removeWorkflowMessages(event.messages);
    return messages && { messages };
  });

  // Extensions can replace the whole system prompt of a run. Pi does not store
  // that, so a side conversation needs a copy to share the prompt cache.
  pi.on("context_with_system", (event) => {
    const system = event.messages.filter(
      (message) => message.role === "system",
    );
    replacedSystemPrompt =
      system.length === 1 && system[0].content ? system[0] : undefined;
  });

  pi.on("tool_call", (event) => {
    if (request?.phase === "awaiting-decision") {
      if (event.toolName === DECISION_TOOL_NAME && request.currentBatchValid) {
        return;
      }

      return {
        block: true,
        reason:
          event.toolName === DECISION_TOOL_NAME
            ? `Call ${DECISION_TOOL_NAME} exactly once in the decision-only response and do not emit prose or call other tools.`
            : `Tools other than ${DECISION_TOOL_NAME} are disabled while recording the supercompact continuation decision.`,
      };
    }

    if (request?.phase === "awaiting-summary") {
      return {
        block: true,
        reason:
          "Tools are disabled while writing the canonical supercompact Markdown handoff. Emit only the non-empty handoff.",
      };
    }
  });

  pi.on("turn_end", (_event, ctx) => {
    if (!automaticEnabled()) return;
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null || usage.percent === null) return;

    if (usage.percent < configuredAutomatic.prepareAtPercent) {
      resetAutomaticThresholds();
      return;
    }

    const forceReached = usage.percent >= configuredAutomatic.forceAtPercent;
    if (
      request ||
      confirmationId ||
      oneShotNoConfirmGrant ||
      (preparationGrant && preparationGrant.origin !== "automatic")
    ) {
      if (forceReached) {
        softThresholdAttempted = true;
        forceThresholdAttempted = true;
      } else {
        softThresholdAttempted = true;
      }
      return;
    }

    if (forceReached && !forceThresholdAttempted) {
      softThresholdAttempted = true;
      forceThresholdAttempted = true;
      startForce("", ctx, true);
      return;
    }

    if (!softThresholdAttempted) {
      softThresholdAttempted = true;
      startPreparation("", ctx, true);
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (
      event.message.role === "assistant" &&
      event.message.stopReason === "aborted"
    ) {
      if (cancelPreNativeWorkflow(ctx)) {
        notify(
          ctx,
          "Supercompaction was aborted before native compaction began.",
          "warning",
        );
      }
      return;
    }

    if (!request) return;

    if (
      event.message.role === "custom" &&
      event.message.customType === DECISION_REQUEST_TYPE &&
      requestIdFromDetails(event.message.details) === request.id
    ) {
      request.phase = "awaiting-decision";
      setWorkingMessage(ctx, "Beginning supercompaction...");
      return;
    }

    if (
      (request.phase === "queued-summary" ||
        request.phase === "awaiting-summary") &&
      event.message.role === "custom" &&
      event.message.customType === SUMMARY_REQUEST_TYPE &&
      requestIdFromDetails(event.message.details) === request.id
    ) {
      request.phase = "awaiting-summary";
      setWorkingMessage(ctx, "Compacting…");
      return;
    }

    if (
      (request.phase !== "awaiting-decision" &&
        request.phase !== "awaiting-summary") ||
      event.message.role !== "assistant"
    ) {
      return;
    }

    request.attempts += 1;

    if (
      event.message.stopReason === "error" ||
      event.message.stopReason === "length"
    ) {
      request.currentBatchValid = false;
      return;
    }
    const assistantText = textFromAssistant(event.message);
    const toolCalls = toolCallsFromAssistant(event.message);

    if (request.phase === "awaiting-decision") {
      for (const toolCall of toolCalls) {
        if (toolCall.name === DECISION_TOOL_NAME) {
          activeDecisionToolCallIds.add(toolCall.id);
        }
      }
      request.currentBatchValid =
        toolCalls.length === 1 && toolCalls[0].name === DECISION_TOOL_NAME;
      return;
    }

    if (!request.summary && assistantText && toolCalls.length === 0) {
      request.summary = assistantText;
    }
    request.currentBatchValid =
      assistantText.length > 0 && toolCalls.length === 0;
  });

  // Use the canonical summary as Pi's compaction summary. Pi's own covers only
  // the dropped messages, so it misses recent work and can contradict this one.
  // Without a next action the summary is probably broken: let Pi write its own.
  pi.on("session_before_compact", (event) => {
    if (request?.phase !== "compacting" || !request.summary) return;
    if (!nextActionSection(request.summary)) return;
    return {
      compaction: {
        summary: request.summary,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    };
  });

  pi.on("session_compact", (_event, ctx) => {
    dropUnstartedSection(ctx);
    refreshLatestCompactionSummary(ctx);
    resetAutomaticThresholds();
    if (request) {
      request.compactionCompleted = true;
      return;
    }
    if (
      preparationGrant?.origin === "automatic" &&
      !preparationGrant.consumed
    ) {
      preparationGrant = undefined;
      updateStatus(ctx);
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    continueWaitingSection();
    if (!request) return;

    if (request.phase === "decision-ready") {
      queueSummary(ctx);
      return;
    }

    if (
      request.phase === "queued-decision" ||
      request.phase === "awaiting-decision"
    ) {
      if (
        request.phase === "awaiting-decision" &&
        request.attempts < MAX_WORKFLOW_ATTEMPTS
      ) {
        request.currentBatchValid = false;
        try {
          pi.sendMessage(
            {
              customType: DECISION_REQUEST_TYPE,
              content: request.continuationOverride
                ? `Call ${DECISION_TOOL_NAME} exactly once now with continuation set to ${request.continuationOverride}, as required by the explicit command flag. Emit no prose and call no other tool.`
                : `Call ${DECISION_TOOL_NAME} exactly once now with continuation set to continue or stop. Emit no prose and call no other tool.`,
              display: false,
              details: { version: 4, requestId: request.id, correction: true },
            },
            { triggerTurn: true, deliverAs: "steer" },
          );
        } catch (error) {
          fail(ctx, error instanceof Error ? error.message : String(error));
        }
        return;
      }

      clearDecisionState(ctx);
      return;
    }

    if (
      request.phase === "queued-summary" ||
      request.phase === "awaiting-summary"
    ) {
      if (
        request.phase === "awaiting-summary" &&
        request.summary &&
        request.currentBatchValid
      ) {
        request.phase = "summary-ready";
      } else if (
        request.phase === "awaiting-summary" &&
        request.attempts < MAX_WORKFLOW_ATTEMPTS
      ) {
        request.currentBatchValid = false;
        try {
          pi.sendMessage(
            {
              customType: SUMMARY_REQUEST_TYPE,
              content: request.summary
                ? "The Markdown super-summary has been captured. Do not repeat it. Emit no tools or additional commentary."
                : "Write the non-empty Markdown super-summary now. Emit no tools or additional commentary.",
              display: false,
              details: { version: 4, requestId: request.id, correction: true },
            },
            { triggerTurn: true, deliverAs: "steer" },
          );
        } catch (error) {
          fail(ctx, error instanceof Error ? error.message : String(error));
        }
        return;
      } else {
        clearDecisionState(ctx);
        return;
      }
    }

    if (request.phase === "summary-ready") startCompaction(ctx);
  });

  const clearOneShotNoConfirmGrant = (ctx: ExtensionContext): boolean => {
    if (!oneShotNoConfirmGrant) return false;
    oneShotNoConfirmGrant = undefined;
    updateStatus(ctx);
    return true;
  };

  const supersedeOneShotNoConfirmGrant = (ctx: ExtensionContext): void => {
    if (!clearOneShotNoConfirmGrant(ctx)) return;
    notify(ctx, "Pending one-shot agent-driven permission was canceled.");
  };

  const startPreparation = (
    extraContext: string,
    ctx: ExtensionContext,
    automatic = false,
    continuationOverride?: ContinuationAction,
  ): void => {
    if (!automatic) supersedeOneShotNoConfirmGrant(ctx);
    if (request || confirmationId || preparationGrant) {
      notify(
        ctx,
        "A supercompact preparation, confirmation, or compaction is already active.",
        "warning",
      );
      return;
    }

    const unavailable = unavailableToolsMessage([AGENT_TOOL_NAME]);
    if (unavailable) {
      notify(ctx, unavailable, "error");
      return;
    }

    const idle = ctx.isIdle();
    const id = createId();
    preparationGrant = {
      id,
      extraContext: extraContext.trim(),
      origin: automatic ? "automatic" : "explicit",
      consumed: false,
      revoked: false,
      ...(continuationOverride ? { continuationOverride } : {}),
    };
    updateStatus(ctx);

    const notification = automatic
      ? idle
        ? "Automatic pre-compaction wrap started."
        : "Automatic pre-compaction wrap queued; finishing the current tool batch first."
      : idle
        ? "Pre-compaction wrap started."
        : "Pre-compaction wrap queued; finishing the current tool batch first.";
    notify(
      ctx,
      [
        notification,
        ...(continuationOverride
          ? [continuationOverrideNotification(continuationOverride)]
          : []),
        ...(extraContext.trim()
          ? [`Extra instructions: ${extraContext.trim()}`]
          : []),
      ].join("\n"),
    );

    try {
      pi.sendMessage(
        {
          customType: PREPARATION_REQUEST_TYPE,
          content: buildPreparationPrompt(
            extraContext,
            automatic,
            continuationOverride,
          ),
          display: false,
          details: { version: 1, preparationId: id },
        },
        idle
          ? { triggerTurn: true, deliverAs: "steer" }
          : { deliverAs: "steer" },
      );
    } catch (error) {
      preparationGrant = undefined;
      updateStatus(ctx);
      notify(
        ctx,
        `Supercompact preparation failed: ${withNoAutomaticRetry(error instanceof Error ? error.message : String(error))}`,
        "error",
      );
    }
  };

  const startForce = (
    extraContext: string,
    ctx: ExtensionContext,
    automatic = false,
    continuationOverride?: ContinuationAction,
  ): void => {
    if (!automatic) supersedeOneShotNoConfirmGrant(ctx);
    if (confirmationId) {
      notify(
        ctx,
        "Cannot force supercompaction while agent confirmation is open.",
        "warning",
      );
      return;
    }
    if (request) {
      notify(
        ctx,
        "Supercompaction is already in progress; wait for the existing workflow to settle.",
        "warning",
      );
      return;
    }

    const unavailable = unavailableToolsMessage([DECISION_TOOL_NAME]);
    if (unavailable) {
      notify(ctx, unavailable, "error");
      return;
    }

    if (preparationGrant && !preparationGrant.consumed) {
      if (preparationGrant.continuationOverride) {
        notify(
          ctx,
          "Cannot force supercompaction while flagged preparation is active; use /supercompact abort first.",
          "warning",
        );
        return;
      }
      if (!automatic || preparationGrant.origin === "automatic") {
        preparationGrant = undefined;
        updateStatus(ctx);
        notify(ctx, "Pending pre-compaction preparation was canceled.");
      } else {
        notify(
          ctx,
          "Cannot force automatic supercompaction while explicit preparation is active.",
          "warning",
        );
        return;
      }
    }

    const result = beginSupercompact(
      extraContext.trim(),
      undefined,
      ctx,
      automatic,
      continuationOverride,
    );
    if (result.started) return;
    notify(
      ctx,
      result.reason,
      result.reason.startsWith("Supercompact failed:") ? "error" : "warning",
    );
  };

  const notifyPermission = (ctx: ExtensionContext, message: string): void => {
    const unavailable = unavailableTools([AGENT_TOOL_NAME]);
    if (unavailable.length === 0) {
      notify(ctx, message);
      return;
    }

    notify(
      ctx,
      `${message} Execution remains unavailable until ${unavailable.join(" and ")} ${unavailable.length === 1 ? "is" : "are"} re-enabled in the current Pi tool selection.`,
      "warning",
    );
  };

  const allowAgentRequests = (ctx: ExtensionContext): void => {
    supersedeOneShotNoConfirmGrant(ctx);
    const alreadyAllowed = sessionPermissionOverride === "allowed-noconfirm";
    sessionPermissionOverride = "allowed-noconfirm";
    if (!alreadyAllowed) persistSessionPermissionOverride();
    updateStatus(ctx);
    notifyPermission(
      ctx,
      alreadyAllowed
        ? "Agent-driven supercompaction requests are already allowed for this live session."
        : "Agent-driven supercompaction requests are allowed for this live session and will not open a confirmation dialog.",
    );
  };

  const allowAgentRequestsOnce = (ctx: ExtensionContext): void => {
    if (request || confirmationId || preparationGrant) {
      notify(
        ctx,
        "A supercompact preparation, confirmation, or compaction is already active; one-shot agent-driven permission was not armed.",
        "warning",
      );
      return;
    }
    if (oneShotNoConfirmGrant) {
      notify(
        ctx,
        "One-shot agent-driven permission is already armed.",
        "warning",
      );
      return;
    }
    if (effectivePermission() === "allowed-noconfirm") {
      notify(
        ctx,
        "Agent-driven supercompaction requests are already allowed without a confirmation dialog by the effective configured or live-session permission; one-shot permission was not armed.",
        "warning",
      );
      return;
    }

    oneShotNoConfirmGrant = { id: createId() };
    updateStatus(ctx);
    notifyPermission(
      ctx,
      "One-shot agent-driven permission is armed for the next valid supercompaction request without a confirmation dialog.",
    );
  };

  const denyAgentRequests = (ctx: ExtensionContext): void => {
    const permissionWasDenied = sessionPermissionOverride === "denied";
    const canceledOneShotPermission = clearOneShotNoConfirmGrant(ctx);
    const wasAlreadyDenied =
      permissionWasDenied &&
      !preparationGrant &&
      !confirmationId &&
      !canceledOneShotPermission;
    sessionPermissionOverride = "denied";
    if (!permissionWasDenied) persistSessionPermissionOverride();

    const canceledConfirmation = cancelPendingConfirmation();
    const canceledPreparation = Boolean(
      preparationGrant &&
      preparationGrant.origin === "explicit" &&
      !preparationGrant.consumed,
    );
    if (canceledPreparation) {
      preparationGrant = undefined;
    } else if (
      preparationGrant?.origin === "explicit" &&
      preparationGrant.consumed
    ) {
      preparationGrant.revoked = true;
    }
    updateStatus(ctx);

    if (canceledConfirmation || canceledPreparation) {
      notify(ctx, "Pending pre-compaction preparation was canceled.");
    }
    if (canceledOneShotPermission) {
      notify(ctx, "Pending one-shot agent-driven permission was canceled.");
    }
    notifyPermission(
      ctx,
      wasAlreadyDenied
        ? "Agent-driven supercompaction requests are already denied."
        : "Agent-driven supercompaction requests are denied for this live session.",
    );
  };

  const abortSupercompact = (ctx: ExtensionContext): void => {
    const hadSection = dropSectionJob(ctx);
    if (hadSection) notify(ctx, "Section compaction was canceled.");
    if (
      request &&
      (request.phase === "compacting" || request.compactionCompleted)
    ) {
      notify(
        ctx,
        "Native compaction has begun and cannot be canceled by /supercompact abort. Press Escape in the TUI, or use the host's native cancellation mechanism when available.",
        "warning",
      );
      return;
    }

    const hadPreparation = Boolean(preparationGrant);
    const hadOneShotPermission = Boolean(oneShotNoConfirmGrant);
    const hadConfirmation = Boolean(confirmationId);
    const hadRequest = Boolean(request);
    if (
      !hadPreparation &&
      !hadOneShotPermission &&
      !hadConfirmation &&
      !hadRequest
    ) {
      if (!hadSection) notify(ctx, "No supercompaction is active.", "error");
      return;
    }

    const shouldAbortAgentTurn =
      hadRequest || ((hadPreparation || hadConfirmation) && !ctx.isIdle());
    if (confirmationId) abortedConfirmationIds.add(confirmationId);
    confirmationAbortController?.abort();
    confirmationId = undefined;
    confirmationAbortController = undefined;
    confirmationRevoked = false;
    if (preparationGrant) preparationGrant.revoked = true;
    preparationGrant = undefined;
    oneShotNoConfirmGrant = undefined;
    request = undefined;
    clearDecisionState(ctx);
    updateStatus(ctx);
    notify(
      ctx,
      hadOneShotPermission && !hadPreparation && !hadConfirmation && !hadRequest
        ? "Pending one-shot agent-driven permission was canceled."
        : "Supercompaction was aborted before native compaction began.",
    );
    if (shouldAbortAgentTurn) ctx.abort();
  };

  const showSectionProgress = (ctx: ExtensionContext, step: string): void => {
    ctx.ui.setWidget(SECTION_WIDGET_KEY, (tui, theme) => {
      const loader = new Loader(
        tui,
        (text) => theme.fg("accent", text),
        (text) => theme.fg("muted", text),
        `Compacting section: ${step}… (/supercompact abort to cancel)`,
      );
      return {
        // Pi already puts an empty line above a widget.
        render: (width) => loader.render(width).slice(1),
        invalidate: () => loader.invalidate(),
        dispose: () => loader.stop(),
      };
    });
  };

  const dropSectionJob = (ctx: ExtensionContext, reason?: Error): boolean => {
    if (!sectionJob) return false;
    if (sectionJob.state !== "picking") sectionJob.controller.abort(reason);
    sectionJob = undefined;
    ctx.ui.setWidget(SECTION_WIDGET_KEY, undefined);
    return true;
  };

  /** The messages that the agent chose from, or is choosing from, may be gone. */
  const dropUnstartedSection = (ctx: ExtensionContext): void => {
    if (sectionJob?.state !== "picking" && sectionJob?.state !== "queued") {
      return;
    }
    dropSectionJob(ctx);
    notify(
      ctx,
      "Section compaction was canceled: the conversation has changed.",
      "warning",
    );
  };

  /** Leave the decision to the user, who runs the command again for it. */
  const askForReview = (
    job: SectionJob,
    message: string,
    type?: "error",
  ): void => {
    job.state = "review";
    job.ctx.ui.setWidget(SECTION_WIDGET_KEY, [
      "Section ready: run /supercompact section to check and apply it",
    ]);
    notify(job.ctx, message, type);
  };

  const readSectionRows = (ctx: ExtensionContext): SectionRows => {
    const { entries, messages } = ctx.sessionManager.buildSessionProjection();
    const sent = removeWorkflowMessages(messages) ?? messages;
    return buildSectionRows(
      entries,
      new Set(sent),
      getTokenScale(sent, ctx.getContextUsage()?.tokens),
    );
  };

  /** The first message after these entries, which may be newer than the pick. */
  const readTextAfter = (
    entryIds: string[],
    ctx: ExtensionContext,
  ): string | undefined => {
    const { rows } = readSectionRows(ctx);
    const last = rows.findIndex((row) =>
      row.replaceableEntryIds.includes(entryIds.at(-1) ?? ""),
    );
    return last < 0 ? undefined : rows[last + 1]?.text;
  };

  /**
   * Side conversations that all continue from the conversation as it is now, so
   * they share its prompt cache while it goes on.
   */
  const openSideConversations = (
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): { ask: AskModel; close: () => void } => {
    const { model, modelRegistry } = ctx;
    if (!model) throw new Error("No model is selected.");
    const { messages } = ctx.sessionManager.buildSessionProjection();
    const sent = removeWorkflowMessages(messages) ?? messages;
    const conversation = convertToLlm(
      replacedSystemPrompt
        ? [
            replacedSystemPrompt,
            ...sent.filter((message) => message.role !== "system"),
          ]
        : sent,
    );
    const thinkingLevel = pi.getThinkingLevel();
    const sessionId = ctx.sessionManager.getSessionId();
    const sideSession =
      model.provider === CLAUDE_BRIDGE_PROVIDER
        ? openClaudeBridgeSession(sessionId, getAgentDir())
        : undefined;
    return {
      ask: async (thread) => {
        const reply = await modelRegistry
          .streamSimple(
            model,
            { messages: [...conversation, ...thread] },
            {
              // Providers use the session's own ID to find its prompt cache.
              sessionId: sideSession?.id ?? sessionId,
              reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
              signal,
            },
          )
          .result();
        // The usage of a stopped request counts too, but not in another session.
        if (reply.usage.totalTokens > 0 && signal.reason !== SESSION_ENDED) {
          pi.appendUsage({
            kind: "supercompact-section",
            provider: reply.provider,
            model: reply.model,
            usage: reply.usage,
          });
        }
        signal.throwIfAborted();
        return reply;
      },
      close: () => sideSession?.close(),
    };
  };

  const measureJob = (
    { source, pick, entryIds }: SectionJob,
    summary: string,
    ctx: ExtensionContext,
  ) => {
    const sessionIsSaved = Boolean(ctx.sessionManager.getSessionFile());
    const replacement = buildReplacementText(summary, entryIds, sessionIsSaved);
    const size = measureSection(source, pick, replacement);
    return {
      replacement,
      size,
      problem:
        size.after >= size.before
          ? `the summary (~${size.after} tokens) is not smaller than the section (~${size.before})`
          : undefined,
    };
  };

  const supercompactionIsActive = (): boolean =>
    Boolean(
      request ||
      confirmationId ||
      (preparationGrant && !preparationGrant.consumed),
    );

  /** Apply the summary now, or once the agent has finished. */
  const applySection = async (
    job: SectionJob,
    summary: SectionSummary,
  ): Promise<void> => {
    const { ctx, pick, entryIds } = job;
    const { rows } = job.source;
    const wait = () => {
      job.state = "waiting";
      showSectionProgress(ctx, "waiting for the agent to finish");
    };
    if (!ctx.isIdle() || supercompactionIsActive()) {
      wait();
      return;
    }

    const editor = getSectionEditor(ctx.sessionManager);
    const current = new Set(
      readSectionRows(ctx).rows.flatMap((row) => row.replaceableEntryIds),
    );
    if (!editor || !entryIds.every((id) => current.has(id))) {
      dropSectionJob(ctx);
      notify(
        ctx,
        "The section was not compacted: it has changed or is gone.",
        "warning",
      );
      return;
    }

    job.state = "applying";
    let problem: string | undefined;
    try {
      const { replacement, size } = measureJob(job, summary.text, ctx);
      const markerId = prepareSectionEdits(
        editor,
        {
          ...size,
          from: previewWords(rows[pick.first].text),
          to:
            pick.first === pick.end
              ? undefined
              : previewWords(rows[pick.end].text),
          entryIds,
          summary: summary.text,
        },
        replacement,
      );
      const { cancelled } = await ctx.navigateTree(markerId);
      if (cancelled) problem = "another extension prevented it.";
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (sectionJob !== job) return;
    if (!problem) {
      dropSectionJob(ctx);
      // Takes the place of Pi's "Navigated to selected point".
      notify(ctx, "Section compacted. The agent now sees the summary.");
    } else if (!ctx.isIdle()) {
      // A turn started at the same moment.
      wait();
    } else {
      askForReview(
        job,
        `The section was not compacted: ${problem} The summary is kept.`,
        "error",
      );
    }
  };

  const continueWaitingSection = (): void => {
    const job = sectionJob;
    if (job?.state !== "waiting" && job?.state !== "queued") return;
    // Whatever calls this comes first, and so does Pi's own work after a turn.
    setTimeout(() => {
      if (sectionJob !== job) return;
      if (job.state === "waiting" && job.summary) {
        void applySection(job, job.summary);
      } else if (
        job.state === "queued" &&
        job.ctx.isIdle() &&
        !supercompactionIsActive()
      ) {
        job.state = "summarizing";
        void summarizeInBackground(job);
      }
    });
  };

  /**
   * The conversation can go on meanwhile. Once the job was dropped, the session
   * may be gone too, so nothing here may use `ctx` or `pi` then.
   */
  const summarizeInBackground = async (job: SectionJob): Promise<void> => {
    const { pick, controller, ctx, instructions } = job;
    const { rows } = job.source;
    let side: ReturnType<typeof openSideConversations> | undefined;
    try {
      side = openSideConversations(ctx, controller.signal);
      const summary = await summarizeSection(
        {
          firstMessage: rows[pick.first].text,
          lastMessage: rows[pick.last].text,
          messageBefore: rows[pick.first - 1]?.text,
          messageAfter:
            rows[pick.last + 1]?.text ?? readTextAfter(job.entryIds, ctx),
          instructions: instructions || undefined,
        },
        side.ask,
        (step) => {
          if (sectionJob !== job) return;
          showSectionProgress(ctx, `${step[0].toLowerCase()}${step.slice(1)}`);
        },
      );
      if (sectionJob !== job) return;
      const { problem } = measureJob(job, summary.text, ctx);
      if (problem) {
        dropSectionJob(ctx);
        notify(ctx, `The section was not compacted: ${problem}.`, "warning");
        return;
      }
      job.summary = summary;
      if (summary.openPoints) {
        askForReview(
          job,
          "The section is not compacted yet: the writer and the checker did not agree on the summary.",
        );
      } else if (reviewSections) {
        askForReview(job, "The section summary is ready.");
      } else {
        await applySection(job, summary);
      }
    } catch (error) {
      if (sectionJob !== job) return;
      dropSectionJob(ctx);
      notify(
        ctx,
        `The section was not compacted. ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      side?.close();
    }
  };

  const createSectionJob = (
    source: SectionRows,
    pick: SectionPick,
    instructions: string,
    ctx: ExtensionCommandContext,
  ): SectionJob => ({
    state: "summarizing",
    ctx,
    source,
    pick,
    entryIds: getReplacedEntryIds(source.rows, pick),
    instructions,
    controller: new AbortController(),
  });

  /** Why no section can be picked now, if so. */
  const findSectionObstacle = (
    pickable: number,
    ctx: ExtensionContext,
  ): string | undefined =>
    !getSectionEditor(ctx.sessionManager)
      ? "This version of Pi cannot compact a section."
      : !ctx.model
        ? "No model is selected."
        : !ctx.isIdle()
          ? SECTION_NEEDS_IDLE
          : supercompactionIsActive()
            ? "Another supercompaction is active."
            : pickable === 0
              ? "There are no messages to compact."
              : undefined;

  const pickSection = async (
    instructions: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    const source = readSectionRows(ctx);
    const obstacle = findSectionObstacle(source.rows.length, ctx);
    if (obstacle) {
      notify(ctx, obstacle, "error");
      return;
    }

    const pick = await ctx.ui.custom<SectionPick | undefined>(
      (tui, theme, keybindings, done) =>
        new SectionPicker(tui, theme, keybindings, source, done),
    );
    if (!pick) return;
    // Another extension can start a turn while the list is open.
    if (!ctx.isIdle()) {
      notify(ctx, SECTION_NEEDS_IDLE, "error");
      return;
    }

    const job = createSectionJob(source, pick, instructions, ctx);
    sectionJob = job;
    void summarizeInBackground(job);
  };

  /** The agent answers with its tool, now or after it has asked the user. */
  const letAgentPickSection = (
    hint: string,
    ctx: ExtensionCommandContext,
  ): void => {
    const source = readSectionRows(ctx);
    const obstacle =
      findSectionObstacle(listUserRows(source).length, ctx) ??
      unavailableToolsMessage([SECTION_TOOL_NAME]);
    if (obstacle) {
      notify(ctx, obstacle, "error");
      return;
    }

    const requestId = createId();
    sectionJob = { state: "picking", requestId, ctx, source };
    // No spinner: it may be waiting for the user.
    ctx.ui.setWidget(SECTION_WIDGET_KEY, [
      "The agent is picking a section (/supercompact abort to cancel)",
    ]);
    try {
      pi.sendMessage(
        {
          customType: SECTION_REQUEST_TYPE,
          content: buildPickRequest(source, hint),
          display: false,
          details: { requestId },
        },
        { triggerTurn: true },
      );
    } catch (error) {
      dropSectionJob(ctx);
      notify(
        ctx,
        `The agent could not be asked: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };

  const confirmSection = async (
    job: SectionJob,
    summary: SectionSummary,
  ): Promise<void> => {
    const { ctx, pick } = job;
    const { rows } = job.source;
    const yes = "Yes";
    const view = "View or edit the summary";
    const discard = "Discard the summary";
    for (;;) {
      const { size, problem } = measureJob(job, summary.text, ctx);
      const choice = await ctx.ui.select(
        buildSectionConfirmation(
          {
            description: pick.description,
            from: rows[pick.first].text,
            to: pick.first === pick.end ? undefined : rows[pick.end].text,
          },
          size,
          summary.openPoints,
        ),
        [yes, view, discard],
      );
      if (sectionJob !== job) return;
      if (choice === view) {
        const edited = await ctx.ui.editor("Section summary", summary.text);
        if (sectionJob !== job) return;
        summary.text = edited?.trim() || summary.text;
        continue;
      }
      if (choice === discard) {
        dropSectionJob(ctx);
        notify(ctx, "The section summary was discarded.");
      } else if (choice === yes && problem) {
        notify(ctx, `The section was not compacted: ${problem}.`, "warning");
      } else if (choice === yes) {
        await applySection(job, summary);
      }
      return;
    }
  };

  const compactSection = async (
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    const agent = /^--agent(?:\s+([\s\S]*))?$/.exec(args);
    if (ctx.mode !== "tui") {
      notify(ctx, "Section compaction needs Pi's terminal interface.", "error");
    } else if (!sectionJob) {
      if (agent) letAgentPickSection(agent[1]?.trim() ?? "", ctx);
      else await pickSection(args, ctx);
    } else if (sectionJob.state === "review" && sectionJob.summary && !agent) {
      await confirmSection(sectionJob, sectionJob.summary);
    } else {
      const progress = {
        picking: "The agent is still picking a section.",
        queued: "A section is still being summarized.",
        summarizing: "A section is still being summarized.",
        review:
          "An earlier section waits for you. To check it, run /supercompact section.",
        waiting: "The summary is applied when the agent finishes.",
        applying: "The summary is applied when the agent finishes.",
      }[sectionJob.state];
      notify(ctx, `${progress} To cancel it, run /supercompact abort.`);
    }
  };

  const showContextEditor = async (
    title: string,
    ctx: ExtensionContext,
  ): Promise<string | undefined> => ctx.ui.editor(title, "");

  const showCommandMenu = async (
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    if (!ctx.hasUI) {
      notify(
        ctx,
        `The supercompact menu requires TUI or RPC mode. ${USAGE}`,
        "error",
      );
      return;
    }

    const run = "Run pre-compaction wrap";
    const force = "Force supercompaction now";
    const section = "Compact a section";
    const allow = "Allow agent-driven requests for this session";
    const allowOnce = "Allow the next agent-driven request";
    const deny = "Deny agent-driven supercompaction requests for this session";
    const automatic = automaticEnabled()
      ? "Disable automatic supercompact for this session"
      : "Enable automatic supercompact for this session";
    const abort = "Abort active pre-native supercompaction";
    const cancel = "Cancel";
    const choice = await ctx.ui.select("Supercompact", [
      run,
      force,
      section,
      allow,
      allowOnce,
      deny,
      automatic,
      abort,
      cancel,
    ]);

    if (choice === run) {
      const extraContext = await showContextEditor(
        "Optional context for the pre-compaction wrap",
        ctx,
      );
      if (extraContext !== undefined) startPreparation(extraContext, ctx);
    } else if (choice === force) {
      const extraContext = await showContextEditor(
        "Optional extra context for the super-summary",
        ctx,
      );
      if (extraContext !== undefined) startForce(extraContext, ctx);
    } else if (choice === section) {
      await compactSection("", ctx);
    } else if (choice === allow) {
      allowAgentRequests(ctx);
    } else if (choice === allowOnce) {
      allowAgentRequestsOnce(ctx);
    } else if (choice === deny) {
      denyAgentRequests(ctx);
    } else if (choice === automatic) {
      setAutomaticMode(!automaticEnabled(), ctx);
    } else if (choice === abort) {
      abortSupercompact(ctx);
    }
  };

  pi.registerCommand("supercompact", {
    description: "Prepare, force, abort, or manage supercompaction",
    getArgumentCompletions: (prefix) => {
      // The completion value replaces the full argument prefix, so it must
      // include the subcommand, not just the flag token.
      const flagMatch = /^(run|force)\s+(-{1,2}\S*)$/.exec(prefix);
      if (flagMatch) {
        const flags = ["-c", "--continue", "-s", "--stop"].filter((flag) =>
          flag.startsWith(flagMatch[2]),
        );
        const descriptions: Record<string, string> = {
          "-c": "Shorthand for --continue",
          "--continue": "First option; override continuation to continue",
          "-s": "Shorthand for --stop",
          "--stop": "First option; override continuation to stop",
        };
        return flags.length === 0
          ? null
          : flags.map((flag) => ({
              value: `${flagMatch[1]} ${flag}`,
              label: flag,
              description: descriptions[flag],
            }));
      }

      const commands = [
        {
          value: "run",
          label: "run [-c | --continue | -s | --stop]",
          description:
            "Prepare a checkpoint; use flags to override continuation",
        },
        {
          value: "force",
          label: "force [-c | --continue | -s | --stop]",
          description: "Compact now; use flags to override continuation",
        },
        {
          value: "section",
          label: "section [instructions]",
          description: "Pick a part of the conversation and compact only that",
        },
        {
          value: "section --agent",
          label: "section --agent [hint]",
          description: "Let the agent pick the part to compact",
        },
        {
          value: "auto-enable",
          description: "Enable automatic supercompaction",
        },
        {
          value: "auto-disable",
          description: "Disable automatic supercompaction",
        },
        {
          value: "agent-driven-allow",
          description: "Allow autonomous agent-driven supercompaction",
        },
        {
          value: "agent-driven-allow-once",
          description: "Allow a single autonomous agent-driven supercompaction",
        },
        {
          value: "agent-driven-deny",
          description: "Deny agent requests and cancel pending supercompaction",
        },
        {
          value: "abort",
          description: "Cancel supercompaction",
        },
      ];
      const matches = commands.filter((command) =>
        command.value.startsWith(prefix),
      );
      return matches.length === 0
        ? null
        : matches.map(({ value, label, description }) => ({
            value,
            label: label ?? value,
            description,
          }));
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        await showCommandMenu(ctx);
        return;
      }

      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      const action = match?.[1]?.toLowerCase();
      const remainder = match?.[2]?.trim() ?? "";

      if (action === "run" || action === "force") {
        const parsed = parseCommandArguments(remainder);
        if (!parsed) {
          notify(ctx, USAGE, "error");
          return;
        }
        if (action === "run") {
          startPreparation(
            parsed.extraContext,
            ctx,
            false,
            parsed.continuationOverride,
          );
        } else {
          startForce(
            parsed.extraContext,
            ctx,
            false,
            parsed.continuationOverride,
          );
        }
      } else if (action === "section") {
        await compactSection(remainder, ctx);
      } else if (action === "auto-enable" && !remainder) {
        setAutomaticMode(true, ctx);
      } else if (action === "auto-disable" && !remainder) {
        setAutomaticMode(false, ctx);
      } else if (action === "agent-driven-allow" && !remainder) {
        allowAgentRequests(ctx);
      } else if (action === "agent-driven-allow-once" && !remainder) {
        allowAgentRequestsOnce(ctx);
      } else if (action === "agent-driven-deny" && !remainder) {
        denyAgentRequests(ctx);
      } else if (action === "abort" && !remainder) {
        abortSupercompact(ctx);
      } else {
        notify(ctx, USAGE, "error");
      }
    },
  });
}
