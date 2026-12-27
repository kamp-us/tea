/**
 * `docs/how-to/import-once-with-a-saved-answer.ts`, the program its guide ships
 * beside. The program asserts its own cases when it is imported; this names the
 * ones a reader relies on. It lives under `src/effect/` because the program
 * imports `effect`.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";

describe("the import-once how-to", () => {
  let report: typeof import("../../docs/how-to/import-once-with-a-saved-answer").report;
  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});
    ({ report } = await import(
      "../../docs/how-to/import-once-with-a-saved-answer"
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
});
