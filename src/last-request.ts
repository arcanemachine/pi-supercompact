import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type {
  ContextEvent,
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextEvent["messages"][number];

/** What the model last got, after all extensions had changed it. */
export interface LastRequest {
  /** The latest entry of the session at that time. */
  leafId: string | null;
  messages: ContextMessage[];
}

/**
 * Pi puts a system prompt that an extension forces in place only after the last
 * event with the messages. This does the same.
 */
export function applyForcedPrompt(
  messages: ContextMessage[],
  forced: string | undefined,
): ContextMessage[] {
  if (forced === undefined) return messages;
  const { toolsAdded, timestamp = Date.now() } =
    getCurrentSystemMessage(messages) ?? {};
  return [
    {
      role: "system",
      content: forced,
      ...(toolsAdded ? { toolsAdded } : {}),
      timestamp,
    },
    ...messages.filter((message) => message.role !== "system"),
  ];
}

const CHANGES_HISTORY = new Set<SessionEntry["type"]>([
  "context_edit",
  "compaction",
  "branch_summary",
]);

/**
 * The last request and what has been added since. Undefined when that would not
 * be the conversation anymore: after `/tree`, a compaction or an edit.
 */
export function continueLastRequest(
  request: LastRequest | undefined,
  branch: SessionEntry[],
  entries: ProjectedSessionEntry[],
): ContextMessage[] | undefined {
  if (!request) return undefined;
  const index = branch.findIndex(({ id }) => id === request.leafId);
  if (index < 0) return undefined;
  const added = branch.slice(index + 1);
  if (added.some(({ type }) => CHANGES_HISTORY.has(type))) return undefined;
  const addedIds = new Set(added.map(({ id }) => id));
  return [
    ...request.messages,
    ...entries
      .filter(({ sourceEntry }) => addedIds.has(sourceEntry.id))
      .flatMap(({ messages }) => messages),
  ];
}
