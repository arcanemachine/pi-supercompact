import { describe, expect, it } from "vitest";
import {
  buildList,
  leaveOutLatestRows,
  listRows,
} from "../src/section-agent.js";
import type { SectionRow } from "../src/section.js";

const row = (role: "user" | "assistant", tokens: number): SectionRow => ({
  role,
  text: `${role} ${tokens}`,
  tokens,
  keptTokens: 0,
  replaceableEntryIds: ["id"],
});
const source = (...rows: SectionRow[]) => ({
  rows,
  tokensBeforeRows: 0,
  scale: 1,
});

describe("the agent's list", () => {
  it("splits a long response, and starts over with each message of the user", () => {
    const long = source(
      row("user", 100),
      row("assistant", 15_000),
      row("assistant", 6_000),
      row("assistant", 9_000),
      row("user", 100),
      row("assistant", 15_000),
    );

    expect(listRows(long)).toEqual([0, 3, 4]);
    expect(buildList(long)).toContain(
      "\n1  ~21k  user 100\n2  ~9k  agent: assistant 9000\n3  ~15k  user 100",
    );
  });

  it("leaves out about the latest 20k tokens", () => {
    const { rows } = leaveOutLatestRows(
      source(
        row("user", 5_000),
        row("assistant", 5_000),
        row("user", 12_000),
        row("assistant", 9_000),
      ),
    );
    expect(rows).toHaveLength(2);
  });

  it("always leaves out the last row, which has no result yet", () => {
    expect(
      leaveOutLatestRows(source(row("user", 9), row("assistant", 90_000))).rows,
    ).toHaveLength(0);
    expect(leaveOutLatestRows(source()).rows).toHaveLength(0);
  });

  it("can split the response that is still going on, but not take its request alone", () => {
    const { rows } = leaveOutLatestRows(
      source(
        row("user", 9),
        row("assistant", 30_000),
        row("user", 9),
        row("assistant", 90_000),
      ),
    );
    expect(rows).toHaveLength(2);
    expect(
      leaveOutLatestRows(
        source(
          row("user", 9),
          row("assistant", 30_000),
          row("assistant", 90_000),
        ),
      ).rows,
    ).toHaveLength(2);
  });
});
