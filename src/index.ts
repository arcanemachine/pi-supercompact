import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  convertToLlm,
  getAgentDir,
  getMarkdownTheme,
  SettingsManager,
  type BeforeAgentStartEvent,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionEntry,
  type TurnEndEvent,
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
  applyForcedPrompt,
  continueLastRequest,
  type LastRequest,
} from "./last-request.js";
import {
  buildReplacementText,
  buildSectionChange,
  buildSectionRows,
  getReplacedEntryIds,
  getSectionEditor,
  getTokenScale,
  measureSection,
  SECTION_MARKER_TYPE,
  toDrafts,
  UNDO_MARKER_TYPE,
  writeSectionChanges,
  type SectionChange,
  type SectionChanges,
  type SectionEdit,
  type SectionMarker,
  type SectionPick,
  type SectionRows,
  type UndoMarker,
} from "./section.js";
import {
  buildList,
  buildPickRequest,
  buildUsedRequest,
  GO_ON_MESSAGE,
  isUsedRequest,
  leaveOutLatestRows,
  listRows,
  readPicks,
  USED_LIST,
} from "./section-agent.js";
import { buildUndoChange } from "./section-undo.js";
import {
  buildSectionConfirmation,
  describeEnds,
  describeSizes,
  previewWords,
  SectionPicker,
} from "./section-picker.js";
import { checkHandoff } from "./summary-check.js";
import {
  summarizeSection,
  type AskModel,
  type SettledSummary,
} from "./section-summary.js";

const PREPARATION_REQUEST_TYPE = "pi-supercompact:preparation-request";
const DECISION_REQUEST_TYPE = "pi-supercompact:decision-request";
const SUMMARY_REQUEST_TYPE = "pi-supercompact:summary-request";
const CONTEXT_MESSAGE_TYPE = "pi-supercompact:context";
const CONTINUATION_OUTCOME_ENTRY_TYPE = "pi-supercompact:continuation-outcome";
const SESSION_PERMISSION_ENTRY_TYPE = "pi-supercompact:session-permission";
const SESSION_AUTOMATIC_ENTRY_TYPE = "pi-supercompact:session-automatic";
const SESSION_STATUS_ENTRY_TYPE = "pi-supercompact:session-status";
const SECTION_REQUEST_TYPE = "pi-supercompact:section-request";
const SECTION_GO_ON_TYPE = "pi-supercompact:section-go-on";
const PERMISSION_TYPE = "pi-supercompact:permission";
/** For an agent that has not been told yet. Without permission, it gets none. */
const PERMISSION_AT_START: Partial<Record<ToldPermission, string>> = {
  allowed:
    "You may compact this conversation yourself, without asking: finished parts with `supercompact_section`, several at once if you like, or all of it with `supercompact`.",
  confirm:
    "You may request a full compaction of this conversation with `supercompact`. The user confirms each request.",
};
const PERMISSION_CHANGED: Record<ToldPermission, string> = {
  allowed:
    "The user now lets you compact this conversation yourself, without asking: finished parts with `supercompact_section`, several at once if you like, or all of it with `supercompact`.",
  once: "The user now lets you compact this conversation yourself one time, without asking: finished parts with `supercompact_section`, several at once if you like, or all of it with `supercompact`.",
  confirm:
    "You may now request a full compaction of this conversation with `supercompact`. The user confirms each request.",
  denied: "You may no longer compact this conversation yourself.",
};
const DECISION_TOOL_NAME = "record_supercompact_decision";
const AGENT_TOOL_NAME = "supercompact";
const SECTION_TOOL_NAME = "supercompact_section";
const SETTINGS_FILE_NAME = "settings.json";
const STATUS_KEY = "pi-supercompact";
const SECTION_WIDGET_KEY = "pi-supercompact:section";
const CHECK_WIDGET_KEY = "pi-supercompact:check";
const CLAUDE_BRIDGE_PROVIDER = "claude-bridge";
const SECTION_IS_GONE =
  "The section was not compacted: it has changed or is gone.";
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
  "Usage: /supercompact [run [-c|--continue|-s|--stop] [extra context] | force [-c|--continue|-s|--stop] [extra context] | section [instructions] | section --agent [hint] | section --undo | auto-enable | auto-disable | agent-driven-allow | agent-driven-allow-once | agent-driven-deny | status [show|hide] | abort]";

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
    | "flag-no-confirm"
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
  /** The session is idle meanwhile. */
  | "checking"
  /** A turn interrupted the check. A new decision and summary follow it. */
  | "restarting"
  | "compacting";

type AgentPermission = "allowed" | "allowed-noconfirm" | "denied";
type ConfiguredPermission = AgentPermission;
type SessionPermissionOverride = "allowed-noconfirm" | "denied";
/** What the agent is told that it may do. */
type ToldPermission = "allowed" | "once" | "confirm" | "denied";

interface SessionPermissionEntryData {
  permission: SessionPermissionOverride;
}

type SessionAutomaticOverride = boolean;

/** A switch that the user set for this session. */
interface SessionSwitchEntryData {
  enabled: boolean;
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
  /** As the agent wrote it in the session. */
  summary?: string;
  /** The latest version from the check, if that changed it. */
  checkedSummary?: string;
  check?: AbortController;
  /** Present after a restart, which is not checked again. */
  earlierSummaries: string[];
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

/** Replies in the session that the final summary replaces, but does not equal. */
interface WrittenSummariesDetails {
  writtenSummaries: string[];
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
  /** Check the summary of a full supercompaction before it is used. */
  checkSummary: boolean;
  /** Show the state in the footer. */
  showStatus: boolean;
}

interface RawConfiguredPolicy {
  allowed?: boolean;
  agentRequestsRequireConfirmation?: boolean;
  automatic?: Partial<AutomaticPolicy>;
  reviewSections?: boolean;
  checkSummary?: boolean;
  showStatus?: boolean;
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
    sections: Type.Optional(
      Type.Array(
        Type.Object(
          {
            from: Type.Integer({ description: "Number of the first message" }),
            to: Type.Integer({
              description: "Number of the last message, included",
            }),
            instructions: Type.Optional(
              Type.String({
                description:
                  "Only what the user asked the summary to keep or leave out",
              }),
            ),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, description: "Leave out to get the list" },
      ),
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
    "checkSummary",
    "showStatus",
  ];
  if (!recognizedProperties.some((property) => property in namespace)) {
    return { kind: "absent" };
  }

  for (const property of [
    "agentRequestsAllowed",
    "agentRequestsRequireConfirmation",
    "reviewSections",
    "checkSummary",
    "showStatus",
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
      ...(typeof namespace.checkSummary === "boolean"
        ? { checkSummary: namespace.checkSummary }
        : {}),
      ...(typeof namespace.showStatus === "boolean"
        ? { showStatus: namespace.showStatus }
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
    checkSummary: true,
    showStatus: true,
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
    checkSummary: config.checkSummary ?? true,
    showStatus: config.showStatus ?? true,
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
  if (authorization === "flag-no-confirm") {
    return "no-confirm permission by flag";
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
  ctx: ExtensionCommandContext;
}

/** One of the sections that are compacted together. */
interface SectionPart {
  pick: SectionPick;
  entryIds: string[];
  instructions: string;
  /** Absent until it is written. */
  summary?: SettledSummary;
}

/** The picked sections, from the pick until they are applied or dropped. */
interface SectionJob {
  /**
   * `queued` waits for the turn in which the agent picked them, `review` for the
   * user, and `waiting` for the agent to finish a step.
   */
  state: "queued" | "summarizing" | "review" | "waiting" | "applying";
  ctx: ExtensionContext;
  /** Absent if the agent started it. Only a command can change an idle session. */
  commandCtx?: ExtensionCommandContext;
  source: SectionRows;
  parts: SectionPart[];
  /** Set if the agent picked: the tool call that gave it the list, if one did. */
  agentPick?: { listCallId?: string };
  /** The agent is told to go on if it has stopped by then. */
  agentGoesOn: boolean;
  controller: AbortController;
}

/** What the numbers in the agent's list stand for. */
interface SectionList {
  source: SectionRows;
  callId?: string;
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
      ? "The context is nearly full, so supercompaction started by itself (not user-requested). Prepare the active work for it; don't compact or write a handoff yet."
      : "Prepare the active work for compaction; don't compact or write a handoff yet.",
    "Check against the conversation, the files and the actual state, not memory. Don't broaden the scope.",
    ...(emphasis ? ["", emphasis] : []),
    ...(continuationOverride
      ? [
          "",
          `User set --${continuationOverride}; continuation is fixed—call ${AGENT_TOOL_NAME} with continuation="${continuationOverride}".`,
        ]
      : []),
    "",
    "- Reread the plans, instructions and docs that apply, and fix what this work made stale.",
    "- Finish only authorized, safe work that needs no user input, then verify and save it.",
    `- Find the constraints, unfinished work, blockers and open decisions. If this preparation itself needs the user, ask and wait without calling ${AGENT_TOOL_NAME}.`,
    "- Choose continue, with one exact next action that is authorized and needs no user input; or stop, if the work is done, blocked, uncertain or waits for the user.",
    ...(automatic
      ? [
          "- This may have interrupted you: choose continue if authorized work is clearly unfinished. Never invent work.",
        ]
      : []),
    "",
    `Then call ${AGENT_TOOL_NAME} with continuation, nextAction, and optional extraContext. No confirmation is needed.`,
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
          ? "The stop is fixed: record stop."
          : "Still record stop if the work is done, blocked, uncertain or needs the user.",
      ].join("\n")
    : "Choose continue only for clearly unfinished, authorized work that needs no user input; else stop.";

  return [
    automaticForce
      ? "Automatic supercompact: record continuation decision before the handoff."
      : "Record the continuation decision before the handoff.",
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
  continuation?: ContinuationAction,
): string {
  const emphasis = preparation
    ? [
        preparation.authorization
          ? `${noConfirmAuthorizationSubject(preparation.authorization)} authorized:`
          : "User confirmed:",
        "<authorized-preparation>",
        `Expected continuation: ${preparation.expectedContinuation}`,
        `Exact next action: ${preparation.nextAction}`,
        ...(preparation.runExtraContext
          ? [`Run context: ${preparation.runExtraContext}`]
          : []),
        ...(preparation.agentExtraContext
          ? [`Agent summary emphasis: ${preparation.agentExtraContext}`]
          : []),
        "</authorized-preparation>",
        ...(continuation === "stop"
          ? []
          : ["Keep this next action in the handoff."]),
      ].join("\n")
    : extraContext.trim()
      ? [
          "From the user, to prioritize within the scope:",
          "<extra-context>",
          extraContext.trim(),
          "</extra-context>",
        ].join("\n")
      : "";

  return [
    "Write the Markdown handoff that replaces this conversation, from the full context including earlier summaries. The agent that continues sees only the handoff and the latest messages.",
    `Output only the handoff: no wrapper, code fence, comment or tool call. The continuation is already recorded${continuation ? ` as ${continuation}` : ""}; don't change it or go on with the task.`,
    ...(emphasis ? ["", emphasis] : []),
    "",
    "Sections, each with a `##` heading, in this order. Leave out empty ones, except Next action:",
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
    "- Facts only, in compact bullets. Keep apart what was verified, what was not tested, what was only reported, and what may have changed since.",
    "- Give the current direction. Mention an old one only if that prevents a wrong turn, and mark it obsolete.",
    "- Keep constraints, prohibitions and decisions with their reasons; don't infer new ones.",
    "- Resources: exact file paths and why each matters, grouped as needed now, needed for confirmed upcoming work, and reference. No list of everything read.",
    "- Keep recipes for environments and tests that similar work could reuse (flags, paths, setup).",
    "- Next action: one immediate action, its owner, and the input or approval it needs; or wait for the user. Nothing comes after it.",
    "- Write about the user in the third person. Leave out how the work went, closed history that no longer matters, and hashes and IDs that later work doesn't need.",
  ].join("\n");
}

/** As a heading, or as a list item or label, which some models write instead. */
const NEXT_ACTION_HEADING =
  /^(?:#+[ \t]+(?:\*\*)?next action\b[^\n:]*:?|[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?(?:\*\*)?next action(?:\*\*)?[ \t]*(?::|$))(?:\*\*)?/gim;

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
      ? "Continue the authorized unfinished work now, within the recorded constraints. Don't only acknowledge this, and don't repeat finished work."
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
    "Listed resources are references, not proof of the current state or a reading list. Since files read earlier may no longer be in context, re-read any file whose exact contents matter.",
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
          "The compaction summary at the start of this context is newer than the messages between it and this one, and wins where they differ. Next action:",
          "",
          nextActionSection(parsed.summary) ?? "See the summary.",
        ]
      : [parsed.summary]),
  ].join("\n");
}

type ContextMessage = ContextEvent["messages"][number];
type Theme = ExtensionContext["ui"]["theme"];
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

function writtenSummariesFromDetails(details: unknown): string[] {
  const written = isRecord(details) ? details.writtenSummaries : undefined;
  return Array.isArray(written)
    ? written.filter((item): item is string => typeof item === "string")
    : [];
}

/** The replies that would otherwise stay beside the final summary. */
function describeWrittenSummaries(
  request: SupercompactRequest,
): Partial<WrittenSummariesDetails> {
  const writtenSummaries = [
    ...request.earlierSummaries,
    ...(request.checkedSummary && request.summary ? [request.summary] : []),
  ];
  return writtenSummaries.length > 0 ? { writtenSummaries } : {};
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
  pi.registerFlag("supercompact-agent-allow", {
    type: "boolean",
    description: "Let the agent compact by itself in this Pi process",
  });

  pi.registerEntryRenderer(CONTINUATION_OUTCOME_ENTRY_TYPE, (entry) => {
    const message =
      isRecord(entry.data) && typeof entry.data.message === "string"
        ? entry.data.message
        : "";
    return staticComponent(message ? [message] : []);
  });

  // Like Pi's own row for a compaction.
  const renderSectionRow = (
    title: string,
    marker: SectionMarker | UndoMarker,
    theme: Theme,
  ): Box => {
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    const addText = (text: string) => box.addChild(new Text(text, 0, 0));
    addText(theme.fg("customMessageLabel", theme.bold(title)));
    box.addChild(new Spacer(1));
    addText(theme.fg("customMessageText", describeSizes(marker)));
    addText(
      theme.fg(
        "customMessageText",
        describeEnds(marker.from, marker.to).join("\n"),
      ),
    );
    return box;
  };

  pi.registerEntryRenderer<SectionMarker>(
    SECTION_MARKER_TYPE,
    ({ data: marker }, { expanded, keyHint }, theme) => {
      if (!marker) return undefined;
      const box = renderSectionRow("[section compacted]", marker, theme);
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

  pi.registerEntryRenderer<UndoMarker>(
    UNDO_MARKER_TYPE,
    ({ data: marker }, _options, theme) =>
      marker && renderSectionRow("[section restored]", marker, theme),
  );

  let request: SupercompactRequest | undefined;
  /** Shown by Pi's expandable compaction row, so the reply need not repeat it. */
  let latestCompactionSummaries: string[] = [];
  let configuredPermission: ConfiguredPermission = "denied";
  let configuredAutomatic: AutomaticPolicy = {
    enabled: false,
    prepareAtPercent: DEFAULT_PREPARE_AT_PERCENT,
    forceAtPercent: DEFAULT_FORCE_AT_PERCENT,
  };
  let sessionPermissionOverride: SessionPermissionOverride | undefined;
  let sessionAutomaticOverride: SessionAutomaticOverride | undefined;
  let sessionShowStatus: boolean | undefined;
  let softThresholdAttempted = false;
  let forceThresholdAttempted = false;
  let preparationGrant: PreparationGrant | undefined;
  let oneShotNoConfirmGrant: OneShotNoConfirmGrant | undefined;
  let confirmationId: string | undefined;
  let confirmationAbortController: AbortController | undefined;
  let confirmationRevoked = false;
  let sectionJob: SectionRequest | SectionJob | undefined;
  /** The latest one, until sections are picked from it or the history changes. */
  let sectionList: SectionList | undefined;
  /** The request to pick sections, while the agent works on it. */
  let sectionMessageId: string | undefined;
  let reviewSections = false;
  let checkSummary = true;
  let showStatus = true;
  let lastRequest: LastRequest | undefined;
  /** Shared by all extensions, so it has what later ones change, too. */
  let runPromptOptions:
    | BeforeAgentStartEvent["systemPromptOptions"]
    | undefined;
  const abortedConfirmationIds = new Set<string>();
  const activeDecisionToolCallIds = new Set<string>();

  const refreshLatestCompactionSummary = (ctx: ExtensionContext): void => {
    const entry = ctx.sessionManager
      .getBranch()
      .filter((item) => item.type === "compaction")
      .at(-1);
    latestCompactionSummaries = entry
      ? [entry.summary, ...writtenSummariesFromDetails(entry.details)].map(
          (summary) => summary.trim(),
        )
      : [];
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
          ? [...request.earlierSummaries, request.summary?.trim()]
          : [];
      return text &&
        (pending.includes(text) || latestCompactionSummaries.includes(text))
        ? ""
        : markdown;
    },
    { messageTypes: ["assistant"] },
  );

  const isAllowedByFlag = (): boolean =>
    pi.getFlag("supercompact-agent-allow") === true;

  const effectivePermission = (): AgentPermission =>
    sessionPermissionOverride ??
    (isAllowedByFlag() ? "allowed-noconfirm" : configuredPermission);

  /**
   * What to tell the agent about its permission, if it does not know yet. The
   * message comes last and then stays, so it costs no prompt cache.
   */
  const createPermissionMessage = (ctx: ExtensionContext) => {
    // Its own prompts say what to do. The agent is told afterwards.
    if (supercompactionIsActive()) return undefined;

    const configured = effectivePermission();
    const permission: ToldPermission = oneShotNoConfirmGrant
      ? "once"
      : configured === "allowed-noconfirm"
        ? "allowed"
        : configured === "allowed" && ctx.hasUI
          ? "confirm"
          : "denied";
    const namedTools = {
      allowed: [AGENT_TOOL_NAME, SECTION_TOOL_NAME],
      once: [AGENT_TOOL_NAME, SECTION_TOOL_NAME],
      confirm: [AGENT_TOOL_NAME],
      denied: [],
    }[permission];
    if (unavailableToolsMessage(namedTools)) return undefined;

    const readLastTold = (entries: SessionEntry[]) =>
      entries
        .flatMap((entry) =>
          entry.type === "custom_message" &&
          entry.customType === PERMISSION_TYPE &&
          isRecord(entry.details)
            ? [entry.details]
            : [],
        )
        .at(-1);
    // A compaction can have removed the message from the context.
    const lastTold = readLastTold(
      ctx.sessionManager
        .buildSessionProjection()
        .entries.flatMap(({ sourceEntry, messages }) =>
          messages.length > 0 ? [sourceEntry] : [],
        ),
    );
    // Each one-time permission is a new one.
    const grantId = oneShotNoConfirmGrant?.id;
    if (
      (lastTold?.permission ?? "denied") === permission &&
      lastTold?.grantId === grantId
    ) {
      return undefined;
    }

    const branch = ctx.sessionManager.getBranch();
    const isChange =
      lastTold !== undefined ||
      (!readLastTold(branch) &&
        branch.some(
          (entry) =>
            entry.type === "message" && entry.message.role === "assistant",
        ));
    return {
      customType: PERMISSION_TYPE,
      content:
        (isChange ? undefined : PERMISSION_AT_START[permission]) ??
        PERMISSION_CHANGED[permission],
      display: false,
      details: { permission, ...(grantId ? { grantId } : {}) },
    };
  };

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

  const statusIsShown = (): boolean => sessionShowStatus ?? showStatus;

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
            : effectivePermission() === "allowed-noconfirm" &&
                (sessionPermissionOverride || isAllowedByFlag())
              ? "Supercompact: agent-driven-allow 🗜️ "
              : undefined;
    ctx.ui.setStatus(STATUS_KEY, statusIsShown() ? status : undefined);
  };

  const persistSessionPermissionOverride = (): void => {
    if (!sessionPermissionOverride) return;
    pi.appendEntry<SessionPermissionEntryData>(SESSION_PERMISSION_ENTRY_TYPE, {
      permission: sessionPermissionOverride,
    });
  };

  const persistSessionAutomaticOverride = (): void => {
    if (sessionAutomaticOverride === undefined) return;
    pi.appendEntry<SessionSwitchEntryData>(SESSION_AUTOMATIC_ENTRY_TYPE, {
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

  const restoreSessionSwitch = (
    ctx: ExtensionContext,
    entryType: string,
  ): boolean | undefined => {
    const branch = ctx.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (entry?.type !== "custom" || entry.customType !== entryType) {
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
    checkSummary = policy.checkSummary;
    showStatus = policy.showStatus;
  };

  const clearDecisionState = (ctx?: ExtensionContext): void => {
    activeDecisionToolCallIds.clear();
    if (ctx) setWorkingMessage(ctx);
  };

  const clearConsumedPreparation = (): void => {
    if (preparationGrant?.consumed) preparationGrant = undefined;
  };

  const stopCheck = (ctx: ExtensionContext, reason?: Error): void => {
    if (request?.phase !== "checking") return;
    request.check?.abort(reason);
    if (ctx.hasUI) ctx.ui.setWidget(CHECK_WIDGET_KEY, undefined);
  };

  /** Drop the request, and show the summaries again that it kept hidden. */
  const dropRequest = (ctx: ExtensionContext): void => {
    stopCheck(ctx);
    const hidSummary = Boolean(
      request?.summary || request?.earlierSummaries.length,
    );
    request = undefined;
    // Pi has no plain redraw call; this one redraws replies.
    if (hidSummary && ctx.hasUI) ctx.ui.setHiddenThinkingLabel();
  };

  /** End a supercompaction outside its own turns. */
  const dropSettledRequest = (ctx: ExtensionContext, message: string): void => {
    dropRequest(ctx);
    clearConsumedPreparation();
    updateStatus(ctx);
    notify(ctx, message, "warning");
  };

  const cancelPreNativeWorkflow = (ctx: ExtensionContext): boolean => {
    if (
      request &&
      (request.phase === "compacting" || request.compactionCompleted)
    ) {
      return false;
    }
    if (!request && !preparationGrant) return false;

    dropRequest(ctx);
    preparationGrant = undefined;
    clearDecisionState(ctx);
    updateStatus(ctx);
    return true;
  };

  const fail = (ctx: ExtensionContext, message: string): void => {
    clearDecisionState(ctx);
    dropRequest(ctx);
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
    earlierSummaries: string[] = [],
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
    // Kept for a restart, which decides again.
    const keptOverride =
      continuationOverride ??
      (prepared ? preparationGrant?.continuationOverride : undefined);
    request = {
      id,
      phase: prepared ? "queued-summary" : "queued-decision",
      compactionCompleted: false,
      attempts: 0,
      currentBatchValid: false,
      extraContext: extraContext.trim(),
      automaticForce,
      preparation,
      earlierSummaries,
      ...(keptOverride ? { continuationOverride: keptOverride } : {}),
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
      summary: request.checkedSummary ?? request.summary,
      preparation: request.preparation,
    };
    const written = describeWrittenSummaries(request);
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
        ...written,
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
        noConfirmAuthorization: isAllowedByFlag()
          ? "flag-no-confirm"
          : "configured-no-confirm",
      };
    }
    return { permission };
  };

  /** Why the agent cannot compact sections now, if so. */
  const findAgentObstacle = (ctx: ExtensionContext): string | undefined => {
    if (sectionJob?.state === "picking") return undefined;
    if (sectionJob) {
      return "Sections are already being compacted. Go on with your work; they are applied by themselves.";
    }
    if (supercompactionIsActive()) return "A supercompaction is active.";
    if (!getSectionEditor(ctx.sessionManager) || !ctx.model) {
      return "Sections cannot be compacted in this session.";
    }
    return oneShotNoConfirmGrant ||
      effectivePermission() === "allowed-noconfirm"
      ? undefined
      : "This needs the user's permission. The user can run /supercompact agent-driven-allow, /supercompact agent-driven-allow-once, or /supercompact section --agent. Do not retry; tell the user.";
  };

  pi.registerTool({
    name: SECTION_TOOL_NAME,
    label: "Supercompact Section",
    description:
      "Compact finished parts of this conversation, and keep the rest word for word. Call it without arguments for the list to pick from. Needs the user's permission, or /supercompact section --agent.",
    parameters: SectionToolParameters,
    executionMode: "sequential",
    async execute(toolCallId, { sections }, _signal, _onUpdate, ctx) {
      const obstacle = findAgentObstacle(ctx);
      if (obstacle) throw new Error(obstacle);
      const reply = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: undefined,
      });

      if (!sections) {
        // After the command, the agent already has a list, and keeps that one.
        const source =
          sectionJob && sectionList
            ? sectionList.source
            : leaveOutLatestRows(readSectionRows(ctx));
        if (listRows(source).length === 0) {
          throw new Error("There is nothing to compact yet.");
        }
        sectionList = { source, callId: toolCallId };
        return reply(buildList(source));
      }
      if (!sectionList) {
        throw new Error(
          "There is no current list. Call this without arguments first.",
        );
      }

      const { source, callId } = sectionList;
      const picks = readPicks(source, sections);
      const commandCtx =
        sectionJob?.state === "picking" ? sectionJob.ctx : undefined;
      sectionJob = {
        state: "queued",
        ctx: commandCtx ?? ctx,
        commandCtx,
        source,
        parts: picks.map(({ instructions, ...pick }) =>
          createPart(source, pick, instructions),
        ),
        agentPick: { listCallId: callId },
        agentGoesOn: true,
        controller: new AbortController(),
      };
      sectionList = undefined;
      if (!commandCtx && oneShotNoConfirmGrant) {
        oneShotNoConfirmGrant = undefined;
        updateStatus(ctx);
      }
      showSectionProgress(sectionJob, "waiting for the agent's next step");
      const names = sectionJob.parts.map((part) => describePart(source, part));
      return reply(
        `Compacting ${names.join("; ")}. It runs in the background and is applied by itself. Go on with your work meanwhile; do not wait for it.`,
      );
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

  const setStatusShown = (shown: boolean, ctx: ExtensionContext): void => {
    sessionShowStatus = shown;
    pi.appendEntry<SessionSwitchEntryData>(SESSION_STATUS_ENTRY_TYPE, {
      enabled: shown,
    });
    updateStatus(ctx);
    notify(
      ctx,
      `The footer status is ${shown ? "shown" : "hidden"} for this live session.`,
    );
  };

  pi.on("session_tree", (_event, ctx) => {
    dropUnstartedSection(ctx);
    if (request?.phase === "checking") {
      dropSettledRequest(
        ctx,
        "Supercompaction was canceled: the conversation has changed.",
      );
    }
    refreshLatestCompactionSummary(ctx);
  });

  pi.on("session_start", (event, ctx) => {
    dropUnstartedSection(ctx);
    stopCheck(ctx, SESSION_ENDED);
    lastRequest = undefined;
    runPromptOptions = undefined;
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
        ? restoreSessionSwitch(ctx, SESSION_AUTOMATIC_ENTRY_TYPE)
        : undefined;
    sessionShowStatus =
      event.reason === "reload"
        ? restoreSessionSwitch(ctx, SESSION_STATUS_ENTRY_TYPE)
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
    stopCheck(ctx, SESSION_ENDED);
    lastRequest = undefined;
    runPromptOptions = undefined;
    latestCompactionSummaries = [];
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
    sessionShowStatus = undefined;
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
      request?.phase === "awaiting-summary" ||
      request?.phase === "checking"
        ? request.id
        : undefined;
    // Keep the preparation prompt until the request finishes. Removing it when
    // the request starts would change the history before the preparation work,
    // and the summary request would miss the prompt cache.
    const activePreparationId =
      preparationGrant && (request || !preparationGrant.consumed)
        ? preparationGrant.id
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
      for (const written of writtenSummariesFromDetails(message.details)) {
        restoredSummaries.add(written);
      }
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
        if (
          requestIdFromDetails(message.details) === sectionMessageId ||
          isUsedRequest(message.content)
        ) {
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

  pi.on("before_agent_start", (event) => {
    runPromptOptions = event.systemPromptOptions;
  });

  // Before the user's message, so that this is still the last one in `/tree`.
  // Picking the hidden message there would put its text into the editor.
  pi.on("input", (_event, ctx) => {
    if (!ctx.isIdle()) return;
    const message = createPermissionMessage(ctx);
    if (message) pi.sendMessage(message, { triggerTurn: false });
  });

  // The last event before a request, so it has the changes of other extensions.
  pi.on("context_with_system", (event, ctx) => {
    lastRequest = {
      leafId: ctx.sessionManager.getLeafId(),
      messages: applyForcedPrompt(
        event.messages,
        runPromptOptions?.forceSystemPrompt,
      ),
    };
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

  pi.on("turn_end", (event, ctx) => {
    if (event.outcome === "completed") startQueuedSection();
    const applied = applyDuringRun(event);
    // The context size below is still the old one.
    if (applied) return applied;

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
    const summary = request.checkedSummary ?? request.summary;
    if (!nextActionSection(summary)) return;
    const written = describeWrittenSummaries(request);
    return {
      compaction: {
        summary,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(written.writtenSummaries ? { details: written } : {}),
      },
    };
  });

  pi.on("session_compact", (_event, ctx) => {
    dropUnstartedSection(ctx);
    refreshLatestCompactionSummary(ctx);
    resetAutomaticThresholds();
    if (request?.phase === "restarting") {
      dropSettledRequest(
        ctx,
        "Supercompaction does not start over: Pi has compacted the conversation.",
      );
      return;
    }
    if (request) {
      request.compactionCompleted = true;
      if (request.phase !== "checking") return;
      // No turn ends after this, so finish once Pi is done with its own work.
      stopCheck(ctx);
      request.phase = "summary-ready";
      const current = request;
      setTimeout(() => {
        if (request === current) startCompaction(ctx);
      });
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

  // The summary, its next action and the choice to continue may be out of date
  // after this turn.
  pi.on("agent_start", (_event, ctx) => {
    if (request?.phase !== "checking") return;
    stopCheck(ctx);
    request.phase = "restarting";
    notify(
      ctx,
      "The conversation went on, so supercompaction starts over after this turn.",
    );
  });

  pi.on("agent_settled", (_event, ctx) => {
    runPromptOptions = undefined;
    if (sectionJob?.state !== "picking") sectionMessageId = undefined;
    continueWaitingSection();
    if (!request) return;

    if (request.phase === "restarting") {
      startOver(request, ctx);
      return;
    }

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

    if (request.phase !== "summary-ready") return;
    // After a restart, another check could go on forever. And once Pi has
    // compacted by itself, the messages to compare with are gone.
    if (
      checkSummary &&
      request.earlierSummaries.length === 0 &&
      !request.compactionCompleted
    ) {
      void checkBeforeCompaction(request, ctx);
    } else {
      startCompaction(ctx);
    }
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

    // The turn that interrupted a check is not part of the supercompaction.
    const isBetweenTurns =
      request?.phase === "checking" || request?.phase === "restarting";
    const shouldAbortAgentTurn =
      !isBetweenTurns &&
      (hadRequest || ((hadPreparation || hadConfirmation) && !ctx.isIdle()));
    if (confirmationId) abortedConfirmationIds.add(confirmationId);
    confirmationAbortController?.abort();
    confirmationId = undefined;
    confirmationAbortController = undefined;
    confirmationRevoked = false;
    if (preparationGrant) preparationGrant.revoked = true;
    preparationGrant = undefined;
    oneShotNoConfirmGrant = undefined;
    dropRequest(ctx);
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

  const showProgress = (
    ctx: ExtensionContext,
    key: string,
    text: string,
  ): void => {
    if (!ctx.hasUI) return;
    ctx.ui.setWidget(key, (tui, theme) => {
      const loader = new Loader(
        tui,
        (part) => theme.fg("accent", part),
        (part) => theme.fg("muted", part),
        `${text}… (/supercompact abort to cancel)`,
      );
      return {
        // Pi already puts an empty line above a widget.
        render: (width) => loader.render(width).slice(1),
        invalidate: () => loader.invalidate(),
        dispose: () => loader.stop(),
      };
    });
  };

  const showSectionProgress = (
    { ctx, parts }: SectionJob,
    step: string,
  ): void => {
    const what = parts.length === 1 ? "section" : `${parts.length} sections`;
    showProgress(ctx, SECTION_WIDGET_KEY, `Compacting ${what}: ${step}`);
  };

  const dropSectionJob = (ctx: ExtensionContext, reason?: Error): boolean => {
    sectionList = undefined;
    if (!sectionJob) return false;
    if (sectionJob.state !== "picking") sectionJob.controller.abort(reason);
    sectionJob = undefined;
    // During a run, a change of what was sent would miss the prompt cache.
    if (ctx.isIdle()) sectionMessageId = undefined;
    if (ctx.hasUI) ctx.ui.setWidget(SECTION_WIDGET_KEY, undefined);
    return true;
  };

  /** The messages that the agent chose from, or is choosing from, may be gone. */
  const dropUnstartedSection = (ctx: ExtensionContext): void => {
    sectionList = undefined;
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
    job.agentGoesOn = false;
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
   * The conversation as the model got it. The session alone does not show what
   * other extensions leave out or change, and any difference misses the cache.
   */
  const readSentMessages = (ctx: ExtensionContext): ContextMessage[] => {
    const { entries, messages } = ctx.sessionManager.buildSessionProjection();
    const branch = ctx.sessionManager.getBranch();
    const continued = continueLastRequest(lastRequest, branch, entries);
    if (continued) return continued;
    // After a reload or a change of the history. Extensions that start a turn with
    // an empty message, such as pi-retry, keep it from the model.
    return (removeWorkflowMessages(messages) ?? messages).filter(
      (message) => message.role !== "custom" || message.content.length > 0,
    );
  };

  /**
   * Side conversations that all continue from the same messages, so they share
   * the prompt cache of the conversation while it goes on.
   */
  const openSideConversations = (
    ctx: ExtensionContext,
    signal: AbortSignal,
    sent: ContextMessage[],
    usageKind: string,
  ): { ask: AskModel; close: () => void } => {
    const { model, modelRegistry } = ctx;
    if (!model) throw new Error("No model is selected.");
    const conversation = convertToLlm(sent);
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
            kind: usageKind,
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

  const measurePart = (
    { source, ctx }: SectionJob,
    { pick, entryIds }: SectionPart,
    summary: string,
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

  /**
   * The compaction follows in any case, with the latest version there is. Once
   * the check was stopped, the session may be gone, so `ctx` is not used then.
   */
  const checkBeforeCompaction = async (
    current: SupercompactRequest,
    ctx: ExtensionContext,
  ): Promise<void> => {
    const { summary, action, preparation } = current;
    if (!summary || !action) return;
    const controller = new AbortController();
    current.phase = "checking";
    current.check = controller;
    const sides: Array<ReturnType<typeof openSideConversations>> = [];
    const open = (messages: ContextMessage[]) => {
      const side = openSideConversations(
        ctx,
        controller.signal,
        messages,
        "supercompact-check",
      );
      sides.push(side);
      return side;
    };
    let warning: string | undefined;
    try {
      const sent = readSentMessages(ctx);
      const summaryRequest = sent.findIndex(isSummaryRequestMessage);
      if (summaryRequest < 0) throw new Error("the summary's request is gone");
      const checker = open(sent.slice(0, summaryRequest));
      let writer: ReturnType<typeof openSideConversations> | undefined;
      const { openPoints } = await checkHandoff({
        handoff: {
          summary,
          continuation: action,
          nextAction: preparation?.nextAction,
          extraContext: [
            current.extraContext,
            preparation?.runExtraContext,
            preparation?.agentExtraContext,
          ]
            .filter(Boolean)
            .join("\n"),
        },
        askChecker: checker.ask,
        askWriter: (thread) => {
          writer ??= open(sent);
          return writer.ask(thread);
        },
        hasNextAction: (text) => nextActionSection(text) !== undefined,
        onProgress: (step) => {
          if (controller.signal.aborted || !ctx.hasUI) return;
          showProgress(
            ctx,
            CHECK_WIDGET_KEY,
            `Supercompacting: ${step[0].toLowerCase()}${step.slice(1)}`,
          );
        },
        onDraft: (text) => {
          current.checkedSummary = text;
        },
      });
      if (openPoints) {
        warning =
          "The checker still objects to the summary. Its latest version is used.";
      }
    } catch (error) {
      warning = `The summary could not be fully checked, and its latest version is used: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      for (const side of sides) side.close();
    }
    if (controller.signal.aborted) return;
    if (ctx.hasUI) ctx.ui.setWidget(CHECK_WIDGET_KEY, undefined);
    if (warning) notify(ctx, warning, "warning");
    current.phase = "summary-ready";
    startCompaction(ctx);
  };

  const startOver = (
    interrupted: SupercompactRequest,
    ctx: ExtensionContext,
  ): void => {
    clearConsumedPreparation();
    // Its summary stays hidden, unless the restart fails.
    request = undefined;
    const result = beginSupercompact(
      interrupted.extraContext ||
        interrupted.preparation?.runExtraContext ||
        "",
      undefined,
      ctx,
      interrupted.automaticForce,
      interrupted.continuationOverride,
      interrupted.summary ? [interrupted.summary.trim()] : [],
    );
    if (result.started) {
      notify(
        ctx,
        "Supercompaction starts over. This time, the summary is not checked.",
      );
      return;
    }
    if (ctx.hasUI) ctx.ui.setHiddenThinkingLabel();
    updateStatus(ctx);
    notify(ctx, result.reason, "error");
  };

  const supercompactionIsActive = (): boolean =>
    Boolean(
      request ||
      confirmationId ||
      (preparationGrant && !preparationGrant.consumed),
    );

  const createPart = (
    { rows }: SectionRows,
    pick: SectionPick,
    instructions = "",
  ): SectionPart => ({
    pick,
    entryIds: getReplacedEntryIds(rows, pick),
    instructions,
  });

  const describePart = ({ rows }: SectionRows, { pick }: SectionPart): string =>
    [pick.first, ...(pick.first === pick.end ? [] : [pick.end])]
      .map((row) => `"${previewWords(rows[row].text)}"`)
      .join(" to ");

  /** What the job changes. Leaves out parts that are not there anymore. */
  const buildJobChanges = (job: SectionJob): SectionChanges => {
    const { ctx, source, parts, agentPick } = job;
    const current = new Set(
      readSectionRows(ctx).rows.flatMap((row) => row.replaceableEntryIds),
    );
    const changes = parts.flatMap((part): SectionChange<SectionMarker>[] => {
      const { pick, entryIds, summary } = part;
      if (!summary || !entryIds.every((id) => current.has(id))) return [];
      const { replacement, size } = measurePart(job, part, summary.text);
      const from = previewWords(source.rows[pick.first].text);
      const to =
        pick.first === pick.end
          ? undefined
          : previewWords(source.rows[pick.end].text);
      const marker = { ...size, from, to, entryIds, summary: summary.text };
      return [buildSectionChange(marker, replacement)];
    });
    // These go now, since the history changes anyway: later would miss the
    // prompt cache once more.
    const extraEdits = ctx.sessionManager
      .getBranch()
      .flatMap((entry): SectionEdit[] => {
        const targetId = entry.id;
        if (
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolCallId === agentPick?.listCallId &&
          current.has(targetId)
        ) {
          return [{ targetId, replacement: { content: USED_LIST } }];
        }
        if (
          entry.type === "custom_message" &&
          sectionMessageId &&
          requestIdFromDetails(entry.details) === sectionMessageId &&
          typeof entry.content === "string"
        ) {
          const content = buildUsedRequest(entry.content);
          return [{ targetId, replacement: { content } }];
        }
        return [];
      });
    return { changes, extraEdits };
  };

  const notifyApplied = (ctx: ExtensionContext, applied: number): void => {
    if (applied === 0) notify(ctx, SECTION_IS_GONE, "warning");
    else {
      notify(
        ctx,
        applied === 1
          ? "Section compacted. The agent now sees the summary."
          : `${applied} sections compacted. The agent now sees the summaries.`,
      );
    }
  };

  /** Make a change count in an idle session. Returns what went wrong, if anything. */
  const navigateToChange = async (
    ctx: ExtensionCommandContext,
    buildChanges: () => SectionChanges,
  ): Promise<string | undefined> => {
    try {
      const editor = getSectionEditor(ctx.sessionManager);
      if (!editor) return "this version of Pi cannot do that.";
      const { cancelled } = await ctx.navigateTree(
        writeSectionChanges(editor, buildChanges()),
      );
      return cancelled ? "another extension prevented it." : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  /**
   * Apply finished summaries between two requests of a run. After its last step,
   * an idle session follows, which is left to a command if there is one.
   */
  const applyDuringRun = (event: TurnEndEvent) => {
    const job = sectionJob;
    if (
      job?.state !== "waiting" ||
      event.outcome !== "completed" ||
      supercompactionIsActive()
    ) {
      return undefined;
    }
    const isLastStep = event.toolResults.length === 0;
    if (isLastStep && job.commandCtx) return undefined;
    const all = buildJobChanges(job);
    dropSectionJob(job.ctx);
    notifyApplied(job.ctx, all.changes.length);
    if (all.changes.length === 0) return undefined;
    const entries = [...event.entries, ...toDrafts(all)];
    if (!isLastStep || !job.agentGoesOn) return { entries };
    return {
      entries: [...entries, { type: "custom_message" as const, ...GO_ON }],
      continue: true,
    };
  };

  /** Apply the summaries now, or once the agent has finished a step. */
  const applySections = async (job: SectionJob): Promise<void> => {
    const { ctx, commandCtx } = job;
    const wait = () => {
      job.state = "waiting";
      showSectionProgress(job, "waiting for the agent's next step");
    };
    if (!ctx.isIdle() || supercompactionIsActive()) {
      wait();
      return;
    }
    if (!commandCtx) {
      wait();
      if (job.agentGoesOn) {
        job.agentGoesOn = false;
        pi.sendMessage(GO_ON, { triggerTurn: true });
      }
      return;
    }

    const all = buildJobChanges(job);
    if (all.changes.length === 0) {
      dropSectionJob(ctx);
      notifyApplied(ctx, 0);
      return;
    }

    job.state = "applying";
    const problem = await navigateToChange(commandCtx, () => all);
    if (sectionJob !== job) return;
    if (!problem) {
      dropSectionJob(ctx);
      // Takes the place of Pi's "Navigated to selected point".
      notifyApplied(ctx, all.changes.length);
      if (job.agentGoesOn) pi.sendMessage(GO_ON, { triggerTurn: true });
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

  /** Not during a turn: the conversation would end in a call without a result. */
  const startQueuedSection = (): void => {
    if (sectionJob?.state !== "queued" || supercompactionIsActive()) return;
    sectionJob.state = "summarizing";
    void summarizeInBackground(sectionJob);
  };

  const continueWaitingSection = (): void => {
    const job = sectionJob;
    if (job?.state !== "waiting" && job?.state !== "queued") return;
    // Whatever calls this comes first, and so does Pi's own work after a turn.
    setTimeout(() => {
      if (sectionJob !== job) return;
      if (job.state === "waiting") {
        void applySections(job);
      } else if (job.state === "queued" && job.ctx.isIdle()) {
        startQueuedSection();
      }
    });
  };

  /**
   * The conversation can go on meanwhile. Once the job was dropped, the session
   * may be gone too, so nothing here may use `ctx` or `pi` then.
   */
  const summarizeInBackground = async (job: SectionJob): Promise<void> => {
    const { ctx, parts, source, agentPick } = job;
    const sent = readSentMessages(ctx);
    let ready = 0;
    const problems = await Promise.all(
      parts.map(async (part) => {
        const problem = await summarizePart(job, part, sent);
        ready += 1;
        if (sectionJob === job && parts.length > 1) {
          showSectionProgress(job, `${ready} of ${parts.length} ready`);
        }
        return problem;
      }),
    );
    if (sectionJob !== job) return;

    problems.forEach((problem, index) => {
      if (!problem) return;
      const subject =
        parts.length === 1
          ? "The section"
          : `The section ${describePart(source, parts[index])}`;
      const text = problem.replace(/\.$/, "");
      notify(ctx, `${subject} was not compacted: ${text}.`, "warning");
    });
    job.parts = parts.filter((_, index) => !problems[index]);
    if (job.parts.length === 0) {
      dropSectionJob(ctx);
    } else if (
      !agentPick &&
      job.parts.some((part) => part.summary?.openPoints)
    ) {
      askForReview(
        job,
        "The section is not compacted yet: the writer and the checker did not agree on the summary.",
      );
    } else if (reviewSections && job.commandCtx) {
      askForReview(job, "The section summary is ready.");
    } else {
      await applySections(job);
    }
  };

  /** Returns why the part stays as it is, if so. */
  const summarizePart = async (
    job: SectionJob,
    part: SectionPart,
    sent: ContextMessage[],
  ): Promise<string | undefined> => {
    const { ctx, controller, source, parts, agentPick } = job;
    const { pick, entryIds, instructions } = part;
    const { rows } = source;
    let side: ReturnType<typeof openSideConversations> | undefined;
    try {
      side = openSideConversations(
        ctx,
        controller.signal,
        sent,
        "supercompact-section",
      );
      const summary = await summarizeSection(
        {
          firstMessage: rows[pick.first].text,
          lastMessage: rows[pick.last].text,
          messageBefore: rows[pick.first - 1]?.text,
          messageAfter:
            rows[pick.last + 1]?.text ?? readTextAfter(entryIds, ctx),
          instructions: instructions || undefined,
        },
        side.ask,
        (step) => {
          if (sectionJob !== job || parts.length > 1) return;
          showSectionProgress(job, `${step[0].toLowerCase()}${step.slice(1)}`);
        },
      );
      if (sectionJob !== job) return undefined;
      part.summary = summary;
      return summary.openPoints && agentPick
        ? "the writer and the checker did not agree on the summary"
        : measurePart(job, part, summary.text).problem;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      side?.close();
    }
  };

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

    const job: SectionJob = {
      state: "summarizing",
      ctx,
      commandCtx: ctx,
      source,
      parts: [createPart(source, pick, instructions)],
      agentGoesOn: false,
      controller: new AbortController(),
    };
    sectionJob = job;
    void summarizeInBackground(job);
  };

  /** Hidden. It stays in the agent's context, so that the prompt cache holds. */
  const GO_ON = {
    customType: SECTION_GO_ON_TYPE,
    content: GO_ON_MESSAGE,
    display: false,
  };

  /** The agent answers with its tool, now or after it has asked the user. */
  const letAgentPickSection = (
    hint: string,
    ctx: ExtensionCommandContext,
  ): void => {
    const source = readSectionRows(ctx);
    const obstacle =
      findSectionObstacle(listRows(source).length, ctx) ??
      unavailableToolsMessage([SECTION_TOOL_NAME]);
    if (obstacle) {
      notify(ctx, obstacle, "error");
      return;
    }

    sectionJob = { state: "picking", ctx };
    sectionList = { source };
    // No spinner: it may be waiting for the user.
    ctx.ui.setWidget(SECTION_WIDGET_KEY, [
      "The agent is picking a section (/supercompact abort to cancel)",
    ]);
    try {
      sectionMessageId = createId();
      pi.sendMessage(
        {
          customType: SECTION_REQUEST_TYPE,
          content: buildPickRequest(source, hint),
          display: false,
          details: { requestId: sectionMessageId },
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

  const confirmSections = async (job: SectionJob): Promise<void> => {
    for (const part of [...job.parts]) {
      const isAccepted = await confirmPart(job, part);
      if (isAccepted === undefined || sectionJob !== job) return;
      if (!isAccepted) job.parts = job.parts.filter((other) => other !== part);
    }
    if (job.parts.length > 0) await applySections(job);
    else {
      dropSectionJob(job.ctx);
      notify(job.ctx, "The section summary was discarded.");
    }
  };

  /** Undefined if the user leaves it open. */
  const confirmPart = async (
    job: SectionJob,
    part: SectionPart,
  ): Promise<boolean | undefined> => {
    const { ctx, source } = job;
    const { pick, summary } = part;
    if (!summary) return false;
    const { rows } = source;
    const yes = "Yes";
    const view = "View or edit the summary";
    const discard = "Discard the summary";
    for (;;) {
      const { size, problem } = measurePart(job, part, summary.text);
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
      if (sectionJob !== job) return undefined;
      if (choice === view) {
        const edited = await ctx.ui.editor("Section summary", summary.text);
        if (sectionJob !== job) return undefined;
        summary.text = edited?.trim() || summary.text;
        continue;
      }
      if (choice === yes && problem) {
        notify(ctx, `The section was not compacted: ${problem}.`, "warning");
        return undefined;
      }
      return choice === yes ? true : choice === discard ? false : undefined;
    }
  };

  const undoSection = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (!ctx.isIdle() || supercompactionIsActive()) {
      notify(
        ctx,
        "Wait for the agent to finish before bringing back a section.",
        "error",
      );
      return;
    }
    const problem = await navigateToChange(ctx, () => {
      const { entries } = ctx.sessionManager.buildSessionProjection();
      const change = buildUndoChange(
        ctx.sessionManager.getBranch(),
        new Set(entries.map(({ sourceEntry }) => sourceEntry.id)),
      );
      return { changes: [change] };
    });
    notify(
      ctx,
      problem
        ? `Nothing was brought back: ${problem}`
        : "Section restored. The agent sees its messages again.",
      problem ? "error" : "info",
    );
  };

  const compactSection = async (
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    const agent = /^--agent(?:\s+([\s\S]*))?$/.exec(args);
    if (ctx.mode !== "tui") {
      notify(ctx, "Section compaction needs Pi's terminal interface.", "error");
    } else if (!sectionJob) {
      if (args === "--undo") await undoSection(ctx);
      else if (agent) letAgentPickSection(agent[1]?.trim() ?? "", ctx);
      else await pickSection(args, ctx);
    } else if (sectionJob.state === "review" && !args.startsWith("--")) {
      await confirmSections(sectionJob);
    } else {
      const progress = {
        picking: "The agent is still picking a section.",
        queued: "A section is still being summarized.",
        summarizing: "A section is still being summarized.",
        review:
          "An earlier section waits for you. To check it, run /supercompact section.",
        waiting: "The summary is applied at the agent's next step.",
        applying: "The summary is applied at the agent's next step.",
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
          value: "section --undo",
          description: "Bring back the last compacted section",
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
          value: "status",
          description: "Show or hide the footer status",
        },
        { value: "status show", description: "Show the footer status" },
        { value: "status hide", description: "Hide the footer status" },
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
      } else if (action === "status" && !remainder) {
        setStatusShown(!statusIsShown(), ctx);
      } else if (action === "status" && /^(show|hide)$/i.test(remainder)) {
        setStatusShown(remainder.toLowerCase() === "show", ctx);
      } else if (action === "abort" && !remainder) {
        abortSupercompact(ctx);
      } else {
        notify(ctx, USAGE, "error");
      }
    },
  });
}
