/**
 * Waking an agent run that a released build of tea logged and left inside a model call. Both engines' `logged-prompt.test.ts` hold a wake to the same outcome through this.
 */
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { z } from "zod";
import type { Cmd, Schema } from "../../index";
import {
  logLedger,
  logState,
  logUpdates,
  type StoreRefusedError,
} from "../../index";
import { fileJournal } from "../../node";
import { eventSourcedStore } from "../../persistence";
import { type AgentTurn, defineAgent, tool } from "../index";

const OWED = 5;
const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});

/** What the model answers when a wake asks it, for a turn or for a summary. */
export const answer: AgentTurn = { content: "all read", toolCalls: [] };

/** The request the writers' runs were born with. */
const INPUT = "Summarize the documents";

/** The model call a log was lost in: the run's next turn, or a summary of the turns so far. */
type Lost = "turn" | "summary";
const LOST = {
  turn: { _tag: "resilient_run", id: "run-1:2:act:0", under: "" },
  summary: { _tag: "compact_run", id: "run-1:2:$compact:0", under: "summary/" },
} as const;

/** The fakes only answer: asking the model or reading a document again does no harm. */
const REPEAT = { _tag: "repeat" } as const;

/** The agent the writers ran, on the build under test. */
export const wiredFor = (input = INPUT, lost: Lost = "turn") =>
  defineAgent({
    model: async () => answer,
    modelRecovery: REPEAT,
    tools: [
      tool(
        "read",
        {
          description: "Read one document.",
          input: z.object({ n: z.number() }),
          ok: z.string(),
          err: [],
          recovery: REPEAT,
        },
        async ({ n }, _ctx, { ok }) => ok(`document ${n}`),
      ),
    ],
    instructions: "Read two documents, then answer.",
    ...(lost === "summary"
      ? { compaction: { compactWhen: ({ turns }) => turns >= 2 } }
      : {}),
  }).machine(input);

/**
 * Every log: which call it was lost in, how its writer kept that call's prompt, how much of the run is after the latest State,
 * and whether a cancel was admitted, and not applied, before the run was lost.
 */
export const releasedLogs = (
  [
    { writer: "0.42.0", lost: "turn", prompt: "full" },
    { writer: "0.44.0", lost: "turn", prompt: "compact" },
    { writer: "0.42.0", lost: "summary", prompt: "full" },
    { writer: "0.44.0", lost: "summary", prompt: "full" },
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

/** Waking appends to a log. Give each test its own writable copy of the fixture. */
export function copyReleasedLog(source: URL): string {
  const dir = mkdtempSync(join(tmpdir(), "tea-released-writer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(source, dir, { recursive: true });
  return dir;
}

/** A copy of the log at `path` for a wake to append to, and its stores. */
function copyOf(path: string, snapshotEvery: number) {
  const dir = copyReleasedLog(
    new URL(`./written-by-old-writers/${path}/`, import.meta.url),
  );
  return {
    store: () => storeIn(dir, snapshotEvery),
    /** Every file of the journal, by name, byte for byte. */
    bytes: () =>
      readdirSync(dir)
        .sort()
        .map((file) => [
          file,
          readFileSync(join(dir, file)).toString("base64"),
        ]),
  };
}

/** Boots `wired` over `store`, runs it to quiescence and stops it, on one of the engines. */
export type Wake = (run: {
  readonly wired: ReturnType<typeof wiredFor>;
  readonly store: ReturnType<typeof storeIn>;
  readonly onError: (error: unknown) => void;
  /** The wake pushes each model call its handler is given. */
  readonly handed: unknown[];
}) => Promise<void>;

/**
 * Wake a copy of `log` through `wake`, which pushes each model call its handler is given onto
 * `handed` and runs to quiescence. An awaited call is made once, with the prompt it was logged
 * with; one a waiting cancel ends is made not at all. Either way it is confirmed once, nothing
 * stays owed, and no answer is dropped. After a summary the run goes on to its next turn.
 * `input` is what the waking host asks for, and `agent` builds the agent it wakes.
 */
export async function expectOwedCallKept(
  log: (typeof releasedLogs)[number],
  wake: Wake,
  input = INPUT,
  agent = wiredFor,
): Promise<void> {
  const active = log.stand === "active";
  const { _tag, id, under } = LOST[log.lost];
  const name = `${under}${log.tail}-${log.stand}`;
  const copy = copyOf(`${log.writer}/${name}`, log.snapshotEvery);
  const before = await copy.store().readLog();
  const owed = logLedger(before).surviving();
  // The log is the one its name says: one identified call owed, and the cancel, if any, waiting.
  expect(owed).toMatchObject([{ id: OWED, effect: { _tag, id } }]);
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
    store: copy.store(),
    onError: (error) => errors.push(error),
    handed,
    wired: agent(input, log.lost),
  });

  const turn = LOST.turn._tag;
  const asked = log.lost === "summary" ? [_tag, turn] : [turn];
  expect(handed.map((cmd) => (cmd as Cmd)._tag)).toEqual(active ? asked : []);
  // A turn is asked for the request it was logged for, whatever the waking host asks for.
  if (active)
    expect(handed.at(-1)).toMatchObject({
      input: { payload: { input: INPUT } },
    });
  if (active) expect(JSON.stringify(handed[0])).toContain("document 2");
  if (active && log.prompt === "full")
    expect(JSON.stringify(handed[0])).toBe(JSON.stringify(logged));
  // A dropped answer is reported here, as an `IdentityDropNotice`.
  expect(errors).toEqual([]);

  const store = copy.store();
  const after = await store.readLog();
  expect(logLedger(after).surviving()).toEqual([]);
  const added = after.records
    .slice(before.records.length)
    .map(({ record }) => record);
  expect(
    added.filter((r) => r._tag === "confirmed" && r.event.id === OWED),
  ).toHaveLength(1);
  // An answer is logged under the names it always had.
  expect(
    added.flatMap((r) =>
      r._tag === "message" ? [(r.msg as { _tag: string })._tag] : [],
    ),
  ).toEqual(
    (active ? asked : []).map((tag) =>
      tag === turn ? "resilient_run_ok" : "compact_ok",
    ),
  );
  expect(
    await logState(wiredFor(INPUT, log.lost).machine as never, store as never),
  ).toMatchObject({ run: { phase: active ? "done" : "cancelled" } });
}

/**
 * Every log 0.40.1 wrote, whose model calls carry no id: lost in the run's first call, a later
 * one or a summary, with a checkpoint every step or the run in the tail, a cancel waiting or not.
 */
export const unidentifiedLogs = (
  [
    { lostIn: "first-call", id: 1, lost: "turn" },
    { lostIn: "later-call", id: 5, lost: "turn" },
    { lostIn: "summary", id: 5, lost: "summary" },
  ] as const
).flatMap((from) =>
  (
    [
      { tail: "every-step", snapshotEvery: 1 },
      { tail: "long-tail", snapshotEvery: 1_000 },
    ] as const
  ).flatMap((kept) =>
    (["active", "cancelled"] as const).map((stand) => ({
      ...from,
      ...kept,
      stand,
    })),
  ),
);

/**
 * The refusal `error` is, or carries as its cause: the Effect engine wraps it. Told by its tag,
 * as an engine from another copy of tea throws that copy's class.
 */
function refusalIn(error: unknown): StoreRefusedError {
  const refusals = [error, (error as { cause?: unknown } | undefined)?.cause];
  const refusal = refusals.find(
    (e) => (e as { _tag?: unknown } | undefined)?._tag === "store_refused",
  );
  if (refusal === undefined) throw error;
  return refusal as StoreRefusedError;
}

/**
 * Wake a copy of `log` and hold the wake to a refusal that touches nothing: the model is not
 * asked, the journal is byte for byte what 0.40.1 wrote, so the call is still owed and nothing is
 * confirmed, and the log can still be inspected.
 */
export async function expectWakeRefused(
  log: (typeof unidentifiedLogs)[number],
  wake: Wake,
  agent = wiredFor,
): Promise<void> {
  const copy = copyOf(
    `0.40.1/${log.lostIn}/${log.tail}-${log.stand}`,
    log.snapshotEvery,
  );
  const before = await copy.store().readLog();
  const owed = logLedger(before).surviving();
  // The log is the one its name says: one whole call owed, with no id.
  expect(owed).toMatchObject([
    { id: log.id, effect: { _tag: LOST[log.lost]._tag } },
  ]);
  expect(owed[0]?.effect).not.toHaveProperty("id");
  expect(before.checkpoints?.length === 0).toBe(log.tail === "long-tail");
  expect(before.records.at(-1)?.record).toMatchObject(
    log.stand === "cancelled"
      ? { _tag: "message", msg: { _tag: "agent_cancel" } }
      : { _tag: log.lostIn === "first-call" ? "applied" : "confirmed" },
  );

  const bytes = copy.bytes();
  const handed: unknown[] = [];
  const errors: unknown[] = [];
  const failure = await wake({
    store: copy.store(),
    onError: (error) => errors.push(error),
    handed,
    wired: agent(INPUT, log.lost),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );

  const { reason } = refusalIn(failure);
  // Which delivery, why, and what to do.
  expect(reason).toContain(`owed delivery ${log.id} `);
  expect(reason).toContain(`("${LOST[log.lost]._tag}")`);
  expect(reason).toContain("without a call id");
  expect(reason).toContain("To reconcile it: keep this log unchanged");
  expect(reason).toContain("logLedger(await store.readLog()).surviving()");
  expect(handed).toEqual([]);
  expect(errors).toEqual([]);
  expect(copy.bytes()).toEqual(bytes);

  const after = await copy.store().readLog();
  expect(logLedger(after).surviving()).toEqual(owed);
  // The owed Cmd holds the prompt whole, so it is what a reader reconciles from. The State a
  // trace shows can be short of it: an answer logged with no id is skipped.
  expect(owed[0]?.effect).toMatchObject({
    input: {
      payload: {
        conversation: { turnCount: log.lostIn === "first-call" ? 0 : 2 },
      },
    },
  });
  expect(reason).toContain("do not go by the State `logUpdates` shows");
  // Inspection reads the same whichever install built the agent: every step's State, and the State
  // now or the refusal to compute it.
  const inspected = async (build: typeof wiredFor) => {
    const machine = build(INPUT, log.lost).machine as never;
    return {
      updates: logUpdates(machine, after as never),
      state: await logState(machine, copy.store() as never).catch(
        (error: unknown) => refusalIn(error).reason,
      ),
    };
  };
  const { updates, state } = await inspected(agent);
  expect(updates.at(-1)?.cmds).toEqual([owed[0]?.effect]);
  // A later call's tail holds an answer 0.40.1 applied with no id, so its State is refused.
  if (log.tail === "long-tail" && log.lostIn !== "first-call")
    expect(state).toContain("is an applied answer without a call identity");
  else expect(state).toMatchObject({ run: { phase: "running" } });
  expect({ updates, state }).toEqual(await inspected(wiredFor));
}
