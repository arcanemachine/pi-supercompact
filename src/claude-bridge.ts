import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const LATE_SAVE_MS = 10_000;

export interface SideSession {
  id: string;
  close(): void;
}

function getStatePath(id: string, agentDir: string): string {
  const hash = createHash("sha256").update(id, "utf16le").digest("hex");
  return join(agentDir, "claude-bridge", "sessions", `s-${hash}.json`);
}

/** The bridge saves it for the first time after the first run of a session. */
export function hasClaudeBridgeState(
  sessionId: string,
  agentDir: string,
): boolean {
  return existsSync(getStatePath(sessionId, agentDir));
}

/**
 * Claude Bridge allows one request at a time for each session ID: a second one
 * ends both. So side conversations need their own ID. The bridge continues from
 * its saved state of a session, and without a copy of that, the first request
 * misses the prompt cache. The file's name and place are the bridge's own: if
 * they change, only that cache is lost.
 */
export function openClaudeBridgeSession(
  sessionId: string,
  agentDir: string,
): SideSession {
  // The bridge reads the state of an ID only once, so an ID cannot be reused.
  const id = randomUUID();
  const statePath = getStatePath(id, agentDir);
  const removeState = () => {
    try {
      rmSync(statePath, { force: true });
    } catch {
      // A small leftover file does no harm.
    }
  };
  try {
    copyFileSync(getStatePath(sessionId, agentDir), statePath);
  } catch {
    // Without saved state, the bridge imports the conversation.
  }
  return {
    id,
    close: () => {
      removeState();
      // The bridge saves the state once more when its process has exited.
      setTimeout(removeState, LATE_SAVE_MS).unref();
    },
  };
}
