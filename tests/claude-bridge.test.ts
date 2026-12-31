import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openClaudeBridgeSession } from "../src/claude-bridge.js";

describe("Claude Bridge side session", () => {
  let agentDir: string;
  let stateDir: string;
  const save = (id: string) => {
    const hash = createHash("sha256").update(id, "utf16le").digest("hex");
    writeFileSync(join(stateDir, `s-${hash}.json`), id);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    agentDir = mkdtempSync(join(tmpdir(), "pi-supercompact-test-"));
    stateDir = join(agentDir, "claude-bridge", "sessions");
    mkdirSync(stateDir, { recursive: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("removes its state, also when the bridge saves it late", () => {
    save("own");
    const session = openClaudeBridgeSession("own", agentDir);
    expect(readdirSync(stateDir)).toHaveLength(2);

    session.close();
    expect(readdirSync(stateDir)).toHaveLength(1);

    save(session.id);
    vi.runAllTimers();
    expect(readdirSync(stateDir)).toHaveLength(1);
  });

  it("works when there is no state to copy", () => {
    const session = openClaudeBridgeSession("own", agentDir);

    expect(session.id).not.toBe("own");
    expect(() => session.close()).not.toThrow();
    expect(readdirSync(stateDir)).toHaveLength(0);
  });
});
