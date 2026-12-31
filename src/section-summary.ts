import type { convertToLlm } from "@earendil-works/pi-coding-agent";

export type ModelMessage = ReturnType<typeof convertToLlm>[number];
export type ModelReply = Extract<ModelMessage, { role: "assistant" }>;

/** Continue the conversation with these extra messages and return the reply. */
export type AskModel = (thread: ModelMessage[]) => Promise<ModelReply>;

export interface SectionDescription {
  /** The first message, and the ones around the section, to find it by. */
  firstMessage: string;
  lastMessage: string;
  messageBefore?: string;
  /** Absent when the section reaches the end of the conversation. */
  messageAfter?: string;
  /** From whoever picked the section. */
  instructions?: string;
}

export interface SettledSummary {
  text: string;
  /** What the checker still objects to after the last round. */
  openPoints?: string;
}

const MAX_CHECKS = 3;
const QUOTE_LENGTH = 400;
const SUMMARY_PLACE = "text between <summary> and </summary>";

function quote(text: string): string {
  return JSON.stringify(
    text.length > QUOTE_LENGTH ? `${text.slice(0, QUOTE_LENGTH)}…` : text,
  );
}

function describeSection(section: SectionDescription): string {
  return [
    "<section>",
    section.messageBefore
      ? `Not included, just before it: ${quote(section.messageBefore)}`
      : "It starts at the beginning of the conversation.",
    `First message: ${quote(section.firstMessage)}`,
    `Last message: ${quote(section.lastMessage)}, with the tool results that belong to it`,
    section.messageAfter
      ? `Not included, just after it: ${quote(section.messageAfter)}`
      : "It ends where the conversation ends now.",
    "</section>",
    "A tool call without text is quoted as its name and arguments.",
    ...(section.instructions
      ? [
          "",
          "Instructions for this summary:",
          "<instructions>",
          section.instructions,
          "</instructions>",
        ]
      : []),
  ].join("\n");
}

export const REPLY_RULE =
  "Do not call tools and do not continue the work: your reply is text only, and the conversation does not see it.";

export function buildWriterPrompt(section: SectionDescription): string {
  return [
    "Write a summary that replaces one section of this conversation. The messages before and after it stay word for word, so the agent that continues will read them with your summary in between.",
    REPLY_RULE,
    "",
    describeSection(section),
    "",
    "Include, in the fewest words that keep it exact:",
    "- what the user asked for and decided in the section, with constraints, prohibitions and the reasons for decisions. Mark as not decided what an agent proposed or chose without the user's word, and what the user only considered;",
    "- what was done and what came of it, with the exact paths of files that were created, changed or matter later;",
    "- exact values, names, commands and error messages that later work could need, also those seen only in tool results;",
    "- what was tried and failed, if that prevents a repeat;",
    section.messageAfter
      ? "- what was still open when the section ended, unless a later message settles it."
      : "- the current state, the open work and the next step.",
    "",
    "Rules:",
    "- Only what the messages show. Keep what was verified apart from what was only reported or assumed, and name what was not tested.",
    "- Leave out what the messages outside the section already say, how the work went step by step, and fixed problems and measurements that later work will not use.",
    "- Write about the user and the agent in the third person. Short bullets, no introduction.",
    "",
    "Put the summary between <summary> and </summary>.",
  ].join("\n");
}

export const POINT_RULE =
  "For each point, quote the message that proves it and say what would go wrong otherwise. Leave out wording, style and details that nobody will need. No points is a good answer, but the list comes first.";

export const VERDICT_RULE =
  'End with a line that says only "Agreed" when nothing has to change, or "Not agreed" when something does.';

export function buildCheckerPrompt(
  section: SectionDescription,
  summary: string,
): string {
  return [
    "Another agent wrote a summary that is to replace one section of this conversation. Check it. Agents often get such summaries wrong, and once it is used, the section's messages are gone for the agent that continues.",
    REPLY_RULE,
    "",
    describeSection(section),
    "",
    "<summary>",
    summary,
    "</summary>",
    "",
    "First go through the section's messages and tool results in order, and list what a later agent could need from them: each request, decision, constraint, cause, change, exact value and open problem, in a few words. Mark each one as right, wrong or missing in the summary. Then look the other way: mark each claim in the summary that the messages do not show.",
    "",
    "Then give your points, if any. Report only:",
    "- what is wrong, or not in the messages;",
    "- what is missing and later work could need;",
    "- what is stated as verified, or as the user's decision, but was not;",
    "- what must go, because it repeats messages outside the section or serves no later work.",
    "",
    POINT_RULE,
    VERDICT_RULE,
  ].join("\n");
}

function buildRevisionPrompt(review: string): string {
  return [
    "Another agent compared your summary with the messages. Check each point against them yourself. Fix it when it is right, or decline it with the reason when it is not. Never accept a point only to finish.",
    REPLY_RULE,
    "",
    "<review>",
    review,
    "</review>",
    "",
    "Answer each point in one line. Then give the whole new summary between <summary> and </summary>.",
  ].join("\n");
}

function buildRecheckPrompt(answers: string, summary: string): string {
  return [
    "The writer answered your points and changed the summary. Check the answers and the new version, also for new mistakes. Drop a point that was declined for a good reason, and hold to it otherwise.",
    REPLY_RULE,
    "",
    "<answers>",
    answers || "(none)",
    "</answers>",
    "",
    "<summary>",
    summary,
    "</summary>",
    "",
    VERDICT_RULE,
  ].join("\n");
}

function getReplyText(reply: ModelReply): string {
  return reply.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

function parseSummary(
  text: string,
): { summary: string; answers: string } | undefined {
  const start = text.indexOf("<summary>");
  const end = text.lastIndexOf("</summary>");
  if (start < 0 || end < start) return undefined;
  const summary = text.slice(start + "<summary>".length, end).trim();
  return summary
    ? { summary, answers: text.slice(0, start).trim() }
    : undefined;
}

function parseVerdict(text: string): { agreed: boolean } | undefined {
  const lastLine = text.trim().split("\n").at(-1) ?? "";
  // The verdict, whatever punctuation or markup is around it.
  const verdict = /^\W*(?:verdict\W+)?(not agreed|agreed)\b/i.exec(lastLine);
  return verdict
    ? { agreed: verdict[1].toLowerCase() === "agreed" }
    : undefined;
}

/** The first check must show its work: a lone "Agreed" says nothing was compared. */
function parseFirstReview(text: string): { agreed: boolean } | undefined {
  return text.trim().includes("\n") ? parseVerdict(text) : undefined;
}

function toUserMessage(text: string): ModelMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

function findReplyProblem(reply: ModelReply): string | undefined {
  if (reply.stopReason === "length") return "it was cut off";
  if (reply.content.some((part) => part.type === "toolCall")) {
    return "it called a tool";
  }
  return reply.stopReason === "stop" ? undefined : "it did not finish";
}

/** A side conversation. An unusable reply is asked for once more, and never kept. */
export class SideThread {
  private readonly messages: ModelMessage[] = [];

  constructor(
    private readonly name: string,
    private readonly ask: AskModel,
  ) {}

  async send<T>(
    prompt: string,
    expected: string,
    parse: (text: string) => T | undefined,
  ): Promise<T & { text: string }> {
    const message = toUserMessage(prompt);
    let attempt = [message];
    let problem: string | undefined;
    for (let count = 1; count <= 2; count++) {
      const reply = await this.ask([...this.messages, ...attempt]);
      if (reply.stopReason === "error") {
        problem = undefined;
        if (count === 1) continue;
        throw new Error(reply.errorMessage || "The model request failed.");
      }
      const text = getReplyText(reply);
      problem = findReplyProblem(reply);
      const parsed = problem ? undefined : parse(text);
      if (parsed) {
        this.messages.push(message, reply);
        return { ...parsed, text };
      }
      const isComplete = !problem;
      problem ??= `it has no ${expected}`;
      // Without its own reply, a checker can forget the points it had found. A
      // reply of one line has none, and would only be repeated.
      attempt =
        isComplete && text.includes("\n")
          ? [
              message,
              reply,
              toUserMessage(
                `This reply could not be used: ${problem}. Give the whole reply again with that, and keep the points you had.`,
              ),
            ]
          : [
              toUserMessage(
                `${prompt}\n\nYour previous reply could not be used: ${problem}.`,
              ),
            ];
    }
    throw new Error(`The ${this.name}'s reply could not be used: ${problem}.`);
  }
}

/**
 * One agent checks the other's summary against the messages, until they agree or
 * the rounds are used up.
 */
export async function settleSummary(options: {
  draft: string;
  checkerPrompt: string;
  writer: SideThread;
  checker: SideThread;
  onProgress: (step: string) => void;
  /** What a new version must have, besides being between the tags. */
  requirement?: { name: string; isMet: (summary: string) => boolean };
  /** Gets every new version, so that one is left when a later reply fails. */
  onDraft?: (summary: string) => void;
}): Promise<SettledSummary> {
  const { writer, checker, onProgress, requirement } = options;
  let draft = { summary: options.draft, answers: "" };
  for (let check = 1; ; check++) {
    onProgress(`Checking the summary (round ${check} of up to ${MAX_CHECKS})`);
    const verdict = 'last line "Agreed" or "Not agreed"';
    const review =
      check === 1
        ? await checker.send(
            options.checkerPrompt,
            `list of what was compared, followed by a ${verdict}`,
            parseFirstReview,
          )
        : await checker.send(
            buildRecheckPrompt(draft.answers, draft.summary),
            verdict,
            parseVerdict,
          );
    if (review.agreed) return { text: draft.summary };
    if (check === MAX_CHECKS) {
      return { text: draft.summary, openPoints: review.text };
    }
    onProgress("Settling the checker's points");
    draft = await writer.send(
      buildRevisionPrompt(review.text),
      requirement ? `${SUMMARY_PLACE} with ${requirement.name}` : SUMMARY_PLACE,
      (text) => {
        const parsed = parseSummary(text);
        return parsed && (requirement?.isMet(parsed.summary) ?? true)
          ? parsed
          : undefined;
      },
    );
    options.onDraft?.(draft.summary);
  }
}

/** One agent writes the summary of a section, and another checks it. */
export async function summarizeSection(
  section: SectionDescription,
  ask: AskModel,
  onProgress: (step: string) => void,
): Promise<SettledSummary> {
  const writer = new SideThread("writer", ask);
  onProgress("Writing the summary");
  const { summary } = await writer.send(
    buildWriterPrompt(section),
    SUMMARY_PLACE,
    parseSummary,
  );
  return settleSummary({
    draft: summary,
    checkerPrompt: buildCheckerPrompt(section, summary),
    writer,
    checker: new SideThread("checker", ask),
    onProgress,
  });
}
