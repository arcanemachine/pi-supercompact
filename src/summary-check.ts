import {
  POINT_RULE,
  REPLY_RULE,
  settleSummary,
  SideThread,
  VERDICT_RULE,
  type AskModel,
  type SettledSummary,
} from "./section-summary.js";

export interface Handoff {
  summary: string;
  continuation: "continue" | "stop";
  nextAction?: string;
  /** What the user or the agent wanted the summary to stress. */
  extraContext?: string;
}

export function buildHandoffCheckPrompt(handoff: Handoff): string {
  return [
    "Another agent wrote a handoff that replaces this conversation. Check it. Agents often get handoffs wrong, and the agent that continues sees only the handoff and the latest messages.",
    REPLY_RULE,
    "",
    `Recorded continuation: ${handoff.continuation}`,
    ...(handoff.nextAction
      ? [`Authorized next action: ${handoff.nextAction}`]
      : []),
    ...(handoff.extraContext
      ? [`Asked to stress: ${handoff.extraContext}`]
      : []),
    "",
    "<summary>",
    handoff.summary,
    "</summary>",
    "",
    "First go through the conversation and list what the agent that continues needs: the objective, each constraint, prohibition and decision still in force, open work, blockers, changed files, and exact values that the open work needs. Mark each one as right, wrong or missing in the handoff. Then mark each claim in the handoff that the conversation does not show.",
    "",
    "Then give your points, if any. Report only:",
    "- what is wrong, or stated as verified but was not;",
    "- what is missing and the open work needs;",
    "- a next action that is not authorized, not the next one, or does not fit the recorded continuation;",
    "- what must go, because it is out of date or serves no later work.",
    "",
    POINT_RULE,
    VERDICT_RULE,
  ].join("\n");
}

/** Check a handoff that the agent wrote in the session, and let it be corrected. */
export function checkHandoff(options: {
  handoff: Handoff;
  askChecker: AskModel;
  /** Continues after the handoff that it wrote. */
  askWriter: AskModel;
  hasNextAction: (summary: string) => boolean;
  onProgress: (step: string) => void;
  onDraft: (summary: string) => void;
}): Promise<SettledSummary> {
  return settleSummary({
    draft: options.handoff.summary,
    checkerPrompt: buildHandoffCheckPrompt(options.handoff),
    writer: new SideThread("writer", options.askWriter),
    checker: new SideThread("checker", options.askChecker),
    onProgress: options.onProgress,
    onDraft: options.onDraft,
    requirement: {
      name: "a Next action section",
      isMet: options.hasNextAction,
    },
  });
}
