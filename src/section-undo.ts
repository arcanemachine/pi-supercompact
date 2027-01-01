import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  SECTION_MARKER_TYPE,
  UNDO_MARKER_TYPE,
  type SectionChange,
  type SectionEdit,
  type SectionMarker,
  type UndoMarker,
} from "./section.js";

function readMarkers<Marker>(branch: SessionEntry[], customType: string) {
  return branch.flatMap((entry, index) =>
    entry.type === "custom" && entry.customType === customType && entry.data
      ? [{ id: entry.id, index, marker: entry.data as Marker }]
      : [],
  );
}

/** The sections on the branch that were not undone, oldest first. */
export function readAppliedSections(branch: SessionEntry[]) {
  const undone = new Set(
    readMarkers<UndoMarker>(branch, UNDO_MARKER_TYPE).map(
      ({ marker }) => marker.markerId,
    ),
  );
  return readMarkers<SectionMarker>(branch, SECTION_MARKER_TYPE).filter(
    ({ id }) => !undone.has(id),
  );
}

/**
 * What brings back the latest section that is not undone yet: for each entry, the
 * edit that applied before (a section can hold an earlier summary), or else its
 * original content. `contextEntryIds` are the ones a full compaction left.
 */
export function buildUndoChange(
  branch: SessionEntry[],
  contextEntryIds: ReadonlySet<string>,
): SectionChange<UndoMarker> {
  const section = readAppliedSections(branch).at(-1);
  if (!section) throw new Error("there is no compacted section.");
  const { marker } = section;
  if (!marker.entryIds.every((id) => contextEntryIds.has(id))) {
    throw new Error("a full compaction has replaced the section's messages.");
  }

  const earlier = branch.slice(0, section.index);
  const edits = marker.entryIds.map((targetId): SectionEdit => {
    // The last one is the section's own.
    const previous = earlier
      .filter(
        (entry) => entry.type === "context_edit" && entry.targetId === targetId,
      )
      .at(-2);
    if (previous?.type === "context_edit") {
      return { targetId, replacement: previous.replacement };
    }
    const entry = earlier.find(({ id }) => id === targetId);
    if (entry?.type === "custom_message") {
      return { targetId, replacement: { content: entry.content } };
    }
    if (entry?.type === "message" && "content" in entry.message) {
      const { content } = entry.message;
      return { targetId, replacement: { content } };
    }
    throw new Error("the section's messages are gone.");
  });
  return {
    edits,
    markerType: UNDO_MARKER_TYPE,
    marker: {
      markerId: section.id,
      from: marker.from,
      to: marker.to,
      before: marker.after,
      after: marker.before,
    },
  };
}
