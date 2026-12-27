/**
 * `examples/import-once-with-a-saved-answer.ts`, the program its guide shows
 * and the package ships. The program asserts its own cases when it is imported; this names the
 * ones a reader relies on. It lives under `src/effect/` because the program
 * imports `effect`.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";

describe("the import-once how-to", () => {
  let report: typeof import("../../examples/import-once-with-a-saved-answer").report;
  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});
    ({ report } = await import(
      "../../examples/import-once-with-a-saved-answer"
    ));
    vi.restoreAllMocks();
  });

  it.each([
    "everyStep",
    "longTail",
  ] as const)("%s: a recovered import is made once and applied once", (cadence) => {
    const { lost, lostOld, messageBehind } = report[cadence];
    for (const row of [lost, lostOld, messageBehind])
      expect(row).toMatchObject({ calls: 1, ids: "7,8", applied: 1 });
    expect([lost.liveReads, messageBehind.liveReads]).toEqual([0, 0]);
  });

  it.each([
    "everyStep",
    "longTail",
  ] as const)("%s: a refusal and its correction, both owed, import once", (cadence) => {
    const { corrected, correctedOld, correctedOldTwice, brokenCorrected } =
      report[cadence];
    for (const row of [corrected, correctedOld, correctedOldTwice])
      expect(row).toMatchObject({ calls: 2, ids: "7,8", applied: 1 });
    expect(brokenCorrected.ids).toBe("7,8,9,10");
  });

  it("a refused read says which read it was, and imports nothing", () => {
    expect(report.refusedOpening).toMatchObject({
      failure: { _tag: "StoreFailed", operation: "load" },
      calls: 1,
      ids: "7,8",
    });
    expect(report.refusedLookup).toMatchObject({
      failure: { _tag: "StateUnread" },
      calls: 1,
      ids: "7,8",
    });
  });

  it("ids that are inherited property names import once, like any other", () => {
    expect(report.inheritedNames).toHaveLength(4);
    for (const {
      lost,
      lostOld,
      corrected,
      correctedOld,
    } of report.inheritedNames) {
      for (const row of [lost, lostOld])
        expect(row).toMatchObject({ calls: 1, ids: "7,8", applied: 1 });
      for (const row of [corrected, correctedOld])
        expect(row).toMatchObject({ calls: 2, ids: "7,8", applied: 1 });
    }
  });

  it("an unsupported id is refused before a call, and the run goes on", () => {
    expect(report.unsupportedIds).toHaveLength(4);
    for (const row of report.unsupportedIds)
      expect(row).toMatchObject({ calls: 1, ids: "7,8" });
  });

  it("an older log that held the id moves to a fresh one without a repeat", () => {
    expect(report.migratedLogs).toHaveLength(8);
    // Only the audit finds these: a checkpoint has dropped the import.
    expect(report.migratedLogs.some((row) => row.openedUnaudited)).toBe(true);
    for (const row of report.migratedLogs) {
      expect(row).toMatchObject({ calls: 2, ids: "7,8,9,10" });
      expect(row.state.imports).toMatchObject({
        other: { status: "imported" },
        "import-1": { status: "imported" },
      });
    }
  });

  it("a source with no text of its own is refused before an id is given", () => {
    for (const row of report.unreadableSources)
      expect(row).toMatchObject({ calls: 2, ids: "7,8" });
  });
});
