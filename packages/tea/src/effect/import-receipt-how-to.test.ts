/**
 * `docs/how-to/import-once-with-a-receipt.md` and its example,
 * `examples/import-receipt.ts`. The example asserts its own cases when it is
 * imported; this pins the counts the page prints. It lives under `src/effect/`
 * because the example imports `effect`. `verify-optional-peer-install.mjs`
 * runs the same file from the packed install.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";

const original = [
  { id: 7, text: "buy milk" },
  { id: 8, text: "call Ada" },
];
/** `[import attempts, reads in the first import, reads in the wake]`. */
const everyStep = {
  oldPath: [1, 2, 4],
  newPath: [1, 0, 3],
  queuedBehind: [1, 0, 4],
  readRefused: [1, 0, 3],
  corrected: [2, 0, 3],
  correctedOnWake: [2, 0, 4],
  brokenOnOrdinary: [2, 2, 2],
  brokenOnNothingBehind: [1, 0, 3],
  brokenOnQueued: [2, 0, 2],
};
const longTail = {
  oldPath: [1, 4, 8],
  newPath: [1, 0, 4],
  queuedBehind: [1, 0, 4],
  readRefused: [1, 0, 4],
  corrected: [2, 0, 4],
  correctedOnWake: [2, 0, 8],
  brokenOnOrdinary: [2, 4, 4],
  brokenOnNothingBehind: [1, 0, 4],
  brokenOnQueued: [1, 0, 4],
};

describe("examples/import-receipt.ts", () => {
  let report: typeof import("../../examples/import-receipt").report;
  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});
    ({ report } = await import("../../examples/import-receipt"));
    vi.restoreAllMocks();
  });

  it.each([
    ["everyStep", everyStep],
    ["longTail", longTail],
  ] as const)("%s gives the counts the guide prints", (cadence, counts) => {
    const { rows } = report[cadence];
    expect(
      Object.fromEntries(
        Object.entries(rows).map(([name, row]) => [
          name,
          [row.importAttempts, row.liveReads, row.wakeReads],
        ]),
      ),
    ).toEqual(counts);
    for (const row of Object.values(rows)) {
      expect(row.notes).toEqual(original);
      expect(row.appliedResults).toBe(1);
    }
  });

  it("a checkpoint after the receipt's own comes before the repeat hand-out", () => {
    expect(report.everyStep.queuedLog).toEqual([
      "1 birth",
      "2 message import_requested",
      "3 applied import_requested +checkpoint",
      "4 message notes_imported",
      "5 message titled",
      "6 applied notes_imported +checkpoint",
      "7 applied titled +checkpoint",
      "8 confirmed",
    ]);
    expect(report.longTail.queuedLog.join()).not.toContain("+checkpoint");
  });
});
