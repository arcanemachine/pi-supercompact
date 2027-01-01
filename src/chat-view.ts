import * as piModule from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { SECTION_MARKER_TYPE, type SectionMarker } from "./section.js";
import { readAppliedSections } from "./section-undo.js";

/** What is on the marker of a section whose messages are not shown. */
export interface HiddenSectionMarker extends SectionMarker {
  isHidden?: boolean;
}

type HiddenSection = SessionEntry & { data: HiddenSectionMarker };

/**
 * The entries to show: of each section from before the latest compaction, only
 * its marker, where the section was. Messages that the agent still has in its
 * context stay, such as the user's `!` commands.
 */
export function hideCompactedEntries(entries: SessionEntry[]): SessionEntry[] {
  const sections = readAppliedSections(entries);
  // Sections that were compacted together have their markers next to each other.
  let latest = sections.length - 1;
  while (
    latest > 0 &&
    sections[latest - 1].index === sections[latest].index - 1
  )
    latest--;
  const older = sections.slice(0, Math.max(latest, 0));
  if (older.length === 0) return entries;

  const positions = new Map(entries.map(({ id }, index) => [id, index]));
  const hidden = new Set<number>();
  const markers = new Map<number, HiddenSection>();
  for (const { index, marker } of older) {
    const found = marker.entryIds.flatMap((id) => positions.get(id) ?? []);
    // After a full compaction, the section's messages are gone anyway.
    if (found.length === 0) continue;
    const first = Math.min(...found);
    // A later section can hold the summary of an earlier one. If it begins with
    // it, the first message is the earlier one's.
    const from = markers.get(first)?.data.from ?? marker.from;
    for (const position of found) {
      hidden.add(position);
      markers.delete(position);
    }
    const last = Math.max(...found);
    for (let position = first; position < last; position++) {
      const { type } = entries[position];
      if (type === "custom" || type === "usage") hidden.add(position);
    }
    const entry = entries[index];
    hidden.add(index);
    if (entry.type !== "custom") continue;
    const data = { ...marker, from, isHidden: true };
    markers.set(first, { ...entry, data });
  }
  // The latest sections show theirs where they were compacted.
  for (const { index } of sections.slice(latest)) hidden.delete(index);

  return entries.flatMap((entry, position) => {
    const marker = markers.get(position);
    if (marker) return [marker];
    return hidden.has(position) ? [] : [entry];
  });
}

const NATIVE = Symbol.for("pi-supercompact.native-render-session-entries");

/** The parts of Pi's interactive mode that are used here. They are not public. */
interface ChatMode {
  sessionManager: { buildContextEntries(): SessionEntry[] };
  streamingComponent?: unknown;
  rebuildChatFromMessages(): void;
}
type RenderEntries = (
  this: ChatMode,
  entries: SessionEntry[],
  ...rest: unknown[]
) => unknown;
interface ChatModePrototype {
  renderSessionEntries?: RenderEntries;
  /** Pi's own, while an instance of the extension has replaced it. */
  [NATIVE]?: RenderEntries;
}

/** The setting as last read: after `/reload`, Pi draws before it can be read again. */
const SETTING = Symbol.for("pi-supercompact.hide-compacted");
const memory = globalThis as { [SETTING]?: boolean };

export interface ChatView {
  setHidesCompacted(value: boolean): void;
  /** Show the chat anew if other messages are to be hidden now. */
  refresh(): boolean;
  remove(): void;
}

function findChatModePrototype(): ChatModePrototype | undefined {
  // Not a named import, which would break the extension if Pi dropped it.
  const mode: unknown = Reflect.get(piModule, "InteractiveMode");
  return typeof mode === "function"
    ? (mode.prototype as ChatModePrototype)
    : undefined;
}

/**
 * Hide compacted messages from Pi's chat. Pi has no API for that, so this changes
 * what its interactive mode draws. If a version of Pi does not allow it, or
 * anything fails, all messages are shown. The session never changes.
 */
export function createChatView(
  prototype: ChatModePrototype | undefined = findChatModePrototype(),
): ChatView {
  // Not the wrapper of an instance that is about to go.
  const native = prototype?.[NATIVE] ?? prototype?.renderSessionEntries;
  let mode: ChatMode | undefined;
  let hiddenCount = 0;

  const select = (entries: SessionEntry[]): SessionEntry[] => {
    if (memory[SETTING] === false) return entries;
    try {
      return hideCompactedEntries(entries);
    } catch {
      return entries;
    }
  };
  const render: RenderEntries = function (entries, ...rest) {
    mode = this;
    const selected = select(entries);
    hiddenCount = selected === entries ? 0 : entries.length - selected.length;
    return native?.call(this, selected, ...rest);
  };
  // `Reflect.set` does not throw if Pi no longer allows it.
  if (prototype && typeof native === "function") {
    Reflect.set(prototype, NATIVE, native);
    Reflect.set(prototype, "renderSessionEntries", render);
  }

  const refresh = (): boolean => {
    try {
      if (!mode || mode.streamingComponent) return false;
      const entries = mode.sessionManager.buildContextEntries();
      if (entries.length - select(entries).length === hiddenCount) return false;
      mode.rebuildChatFromMessages();
      return true;
    } catch {
      return false;
    }
  };

  return {
    setHidesCompacted(value) {
      memory[SETTING] = value;
      refresh();
    },
    refresh,
    remove() {
      // A new instance of the extension may have taken over already.
      if (prototype?.renderSessionEntries === render) {
        prototype.renderSessionEntries = native;
        delete prototype[NATIVE];
      }
      mode = undefined;
    },
  };
}
