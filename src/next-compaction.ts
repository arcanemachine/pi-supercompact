import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Required, so that the agent decides instead of forgetting. */
export const COMPACT_NEXT_DESCRIPTION =
  'When to compact next, such as "after the release", or that you know of no signal';

export const COMPACT_NEXT_IS_MISSING =
  "Also say in compactNext when to compact next, or that you know of no signal.";

export function describePlan(plan: string): string {
  return `Your plan for the next compaction: ${plan}`;
}

export function describeLastPlan(lastPlan: string | undefined): string[] {
  return lastPlan
    ? [
        `- Last time, you planned to compact next: "${lastPlan}". Only a reminder; decide anew in \`compactNext\`.`,
      ]
    : [];
}

/** What the agent said on this branch, in its last call that was not refused. */
export function findLastPlan(
  branch: SessionEntry[],
  toolNames: string[],
): string | undefined {
  const acceptedCalls = new Set<string>();
  for (const entry of [...branch].reverse()) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult" && !message.isError) {
      acceptedCalls.add(message.toolCallId);
    }
    if (message.role !== "assistant") continue;
    for (const block of [...message.content].reverse()) {
      if (
        block.type !== "toolCall" ||
        !toolNames.includes(block.name) ||
        !acceptedCalls.has(block.id)
      ) {
        continue;
      }
      const plan: unknown = block.arguments?.compactNext;
      if (typeof plan === "string" && plan.trim()) return plan.trim();
    }
  }
  return undefined;
}
