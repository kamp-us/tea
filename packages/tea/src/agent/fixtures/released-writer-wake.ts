/**
 * Waking an agent run that a released build of tea logged and left inside its third model
 * call. Both engines' `logged-prompt.test.ts` hold a wake to the same outcome through this.
 */
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { z } from "zod";
import type { Cmd, Schema } from "../../index";
import { logLedger, logState } from "../../index";
import { fileJournal } from "../../node";
import { eventSourcedStore } from "../../persistence";
import { type AgentTurn, defineAgent, tool } from "../index";

const OWED = 5;
const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});

/** What the model answers when a wake asks it. */
export const answer: AgentTurn = { content: "all read", toolCalls: [] };

/** The agent the writers ran, on the build under test. */
export const wiredFor = () =>
  defineAgent({
    model: async () => answer,
    tools: [
      tool(
        "read",
        {
          description: "Read one document.",
          input: z.object({ n: z.number() }),
          ok: z.string(),
          err: [],
        },
        async ({ n }, _ctx, { ok }) => ok(`document ${n}`),
      ),
    ],
    instructions: "Read two documents, then answer.",
  }).machine("Summarize the documents");

/**
 * Every log: how its writer kept the prompt, how much of the run is after the latest State,
 * and whether a cancel was admitted, and not applied, before the run was lost.
 */
export const releasedLogs = (
  [
    { writer: "0.42.0", prompt: "full" },
    { writer: "0.44.0", prompt: "compact" },
  ] as const
).flatMap((from) =>
  (
    [
      { tail: "every-step", snapshotEvery: 1, checkpoints: 5 },
      { tail: "long-tail", snapshotEvery: 1_000, checkpoints: 0 },
    ] as const
  ).flatMap((kept) =>
    (["active", "cancelled"] as const).map((stand) => ({
      ...from,
      ...kept,
      stand,
    })),
  ),
);

const storeIn = (dir: string, snapshotEvery: number) =>
  eventSourcedStore(fileJournal(dir), {
    state: anything<unknown>(),
    message: anything<{ _tag: string }>(),
    command: anything<Cmd>(),
    snapshotEvery,
  });

/**
 * Wake a copy of `log` through `wake`, which pushes each model call its handler is given onto
 * `handed` and runs to quiescence. An awaited call is made once, with the prompt it was logged
 * with; one a waiting cancel ends is made not at all. Either way it is confirmed once, nothing
 * stays owed, and no answer is dropped.
 */
export async function expectOwedCallKept(
  log: (typeof releasedLogs)[number],
  wake: (run: {
    readonly store: ReturnType<typeof storeIn>;
    readonly onError: (error: unknown) => void;
    readonly handed: unknown[];
  }) => Promise<void>,
): Promise<void> {
  const active = log.stand === "active";
  const name = `${log.tail}-${log.stand}`;
  // The run appends to the log it wakes, so it wakes a copy.
  const dir = mkdtempSync(join(tmpdir(), `tea-${log.writer}-${name}-`));
  cpSync(
    fileURLToPath(
      new URL(
        `./written-by-old-writers/${log.writer}/${name}/`,
        import.meta.url,
      ),
    ),
    dir,
    { recursive: true },
  );

  const before = await storeIn(dir, log.snapshotEvery).readLog();
  const owed = logLedger(before).surviving();
  // The log is the one its name says: one identified call owed, and the cancel, if any, waiting.
  expect(owed).toMatchObject([
    { id: OWED, effect: { _tag: "resilient_run", id: "run-1:2:act:0" } },
  ]);
  const logged = owed[0]?.effect as unknown as { input: { payload: unknown } };
  expect(logged.input.payload === null).toBe(log.prompt === "compact");
  expect(before.checkpoints).toHaveLength(log.checkpoints);
  expect(before.records.at(-1)?.record).toMatchObject(
    active
      ? { _tag: "confirmed" }
      : { _tag: "message", msg: { _tag: "agent_cancel" } },
  );

  const handed: unknown[] = [];
  const errors: unknown[] = [];
  await wake({
    store: storeIn(dir, log.snapshotEvery),
    onError: (error) => errors.push(error),
    handed,
  });

  expect(handed).toHaveLength(active ? 1 : 0);
  if (active) expect(JSON.stringify(handed[0])).toContain("document 2");
  if (active && log.prompt === "full")
    expect(JSON.stringify(handed[0])).toBe(JSON.stringify(logged));
  // A dropped answer is reported here, as an `IdentityDropNotice`.
  expect(errors).toEqual([]);

  const store = storeIn(dir, log.snapshotEvery);
  const after = await store.readLog();
  expect(logLedger(after).surviving()).toEqual([]);
  const added = after.records
    .slice(before.records.length)
    .map(({ record }) => record);
  expect(
    added.filter((r) => r._tag === "confirmed" && r.event.id === OWED),
  ).toHaveLength(1);
  expect(added.filter((r) => r._tag === "message")).toHaveLength(
    active ? 1 : 0,
  );
  expect(
    await logState(wiredFor().machine as never, store as never),
  ).toMatchObject({ run: { phase: active ? "done" : "cancelled" } });
}
