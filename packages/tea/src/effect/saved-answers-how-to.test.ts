/**
 * The upgrade-a-logged-effect-host how-to's gate. It drives
 * `examples/saved-answers-effect.ts` through the stops the page describes: each
 * test cuts a finished run's log at a record, as a killed process leaves it, and
 * opens the cut copy again. The interruptions and the wrong hosts live here so
 * the shipped example stays small.
 *
 * It lives under `src/effect/` because it imports `effect`, which only this
 * entry may do.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect, Exit, Scope } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buy,
  type HostOptions,
  host,
  type Msg,
  type Outside,
  openLog,
  type Program,
  programCell,
  type Request,
  type RunProgram,
  receiver,
  renew,
  runProgram,
  schemas,
} from "../../examples/saved-answers-effect";
import {
  cacheDir,
  PKG_ROOT,
  programDiagnostics,
} from "../docs/in-memory-program";
import {
  expectPageMirrors,
  regionMirror,
  tsBlocksOf,
} from "../docs/page-mirrors";
import { logLedger, logState, logUpdates, type Store } from "../index";
import { memoryJournal } from "../mem";
import { eventSourcedStore, type Journal } from "../persistence";
import { Cmd, recover, run, type Stopped, type StoreFailed } from "./index";

type Batch = readonly [string, ...string[]];

/** A memory journal that also lists each batch, so a test can cut the log. */
function taped(batches: readonly { stream: string; records: Batch }[] = []) {
  const inner = memoryJournal();
  const tape = [...batches];
  const journal: Journal = {
    ...inner,
    append(stream, records) {
      tape.push({ stream, records });
      return inner.append(stream, records);
    },
  };
  const ready = (async () => {
    for (const { stream, records } of batches)
      await inner.append(stream, records);
  })();
  return { journal, tape, ready };
}

/** The log as a process killed after `length` batches leaves it. */
async function cut(tape: ReturnType<typeof taped>["tape"], length: number) {
  const copy = taped(tape.slice(0, length));
  await copy.ready;
  return copy;
}

/** How many batches the log had once the first one matching `text` was in. */
const through = (tape: ReturnType<typeof taped>["tape"], text: string) => {
  const at = tape.findIndex(({ records }) =>
    records.some((record) => record.includes(text)),
  );
  if (at < 0) throw new Error(`no record holds ${text}`);
  return at + 1;
};

/** A service with no records: every request that reaches it acts. */
function forgetful() {
  const acts: string[] = [];
  const outside: Outside = {
    reserve: ({ sku }) =>
      Effect.sync(() => {
        acts.push("reserve");
        return { hold: `hold-${sku}` };
      }),
    charge: ({ cents }) =>
      Effect.suspend(() => {
        acts.push("charge");
        return cents > 5_000
          ? Effect.fail({ _tag: "declined" as const })
          : Effect.succeed({ receipt: `paid-${cents}` });
      }),
  };
  return { outside, acts };
}

const exitOf = <A, E>(effect: Effect.Effect<A, E>): Promise<Exit.Exit<A, E>> =>
  Effect.runPromise(Effect.exit(effect));
const defectOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  let error: unknown = Cause.squash(exit.cause);
  const said: string[] = [];
  while (error instanceof Error) {
    said.push(error.message);
    error = error.cause;
  }
  return said.join(" | ");
};
const historyOf = async (journal: Journal) =>
  logUpdates(host, await eventSourcedStore(journal, schemas).readLog()).map(
    ({ event, state }) => ({ event, state }),
  );

/** The deliveries the log still owes. */
const owedOn = async (journal: Journal) =>
  logLedger(await eventSourcedStore(journal, schemas).readLog())
    .surviving()
    .map(({ effect }) => effect);
const theDelivery = { _tag: "run_program", run: 1 };
const asked = { sku: "tea", cents: 900 };
const theRequest: Request = {
  runId: "r",
  program: "buy",
  input: asked,
  keys: "runId/run/part",
};

// `at` lists the messages a checkpoint lands on, of start, two answers, finish.
const cadences = [
  { snapshotEvery: 1, at: [1, 2, 3, 4], log: "a checkpoint on every message" },
  { snapshotEvery: 2, at: [2, 4], log: "a checkpoint on the first answer" },
  { snapshotEvery: 3, at: [3], log: "a checkpoint on the second answer" },
  { snapshotEvery: 100, at: [], log: "a long tail" },
  // Here the size alone asks for them: the count is far off. It counts what was
  // written since the last checkpoint, so one never follows with nothing between.
  { snapshotEveryBytes: 1, at: [1, 2, 3], log: "a 1-byte limit" },
  { snapshotEveryBytes: 900, at: [2], log: "a 900-byte limit" },
];
type AnyProgram = Program<unknown, unknown, unknown>;
const runs: { name: string; program: AnyProgram; input: unknown }[] = [
  {
    name: "buy, both succeed",
    program: buy as unknown as AnyProgram,
    input: { sku: "tea", cents: 900 },
  },
  {
    name: "buy, the charge is declined",
    program: buy as unknown as AnyProgram,
    input: { sku: "tea", cents: 9_000 },
  },
  {
    name: "renew, another input shape and order",
    program: renew as unknown as AnyProgram,
    input: { plan: { id: "pro" }, months: 2 },
  },
];

describe.each(cadences)("saved answers over $log", ({
  at: checkpoints,
  log: _log,
  ...snapshot
}) => {
  const at = (journal: Journal, outside: Outside): HostOptions => ({
    runId: "r",
    journal,
    outside,
    ...snapshot,
  });

  it.each(runs)("$name: a stop after any record ends the same way", async ({
    program,
    input,
  }) => {
    const whole = taped();
    const first = forgetful();
    const outcome = await exitOf(
      runProgram(program, input, at(whole.journal, first.outside)),
    );
    const history = await historyOf(whole.journal);
    expect(first.acts).toHaveLength(2);
    expect(history.map(({ event }) => event._tag)).toEqual([
      "start",
      "answered",
      "answered",
      "finished",
    ]);

    for (let length = 1; length <= whole.tape.length; length += 1) {
      const { journal, tape } = await cut(whole.tape, length);
      const saved = [1, 2].filter((part) =>
        tape.some(({ records }) =>
          records.some((r) => r.includes(`\\"part\\",${part}]`)),
        ),
      ).length;
      const again = forgetful();
      const reopened = await exitOf(
        runProgram(program, input, at(journal, again.outside)),
      );
      expect(reopened).toEqual(outcome);
      // Only what the log does not hold is asked for again, in order.
      expect(again.acts).toEqual(first.acts.slice(saved));
      expect(await historyOf(journal)).toEqual(history);
    }
  });

  it("checkpoints where its name says", async () => {
    const { journal, tape } = taped();
    await exitOf(runProgram(buy, asked, at(journal, forgetful().outside)));
    const applied = tape
      .flatMap(({ records }) => records.map((r) => JSON.parse(r)))
      .filter(({ record }) => record._tag === "applied");
    expect(
      applied.flatMap(({ snapshot }, i) => (snapshot === null ? [] : [i + 1])),
    ).toEqual(checkpoints);
  });

  /** A finished `buy`, cut right after `text` reached the log. */
  const stopped = async (text: string) => {
    const whole = taped();
    await exitOf(
      runProgram(
        buy,
        { sku: "tea", cents: 900 },
        at(whole.journal, forgetful().outside),
      ),
    );
    return cut(whole.tape, through(whole.tape, text));
  };
  const part = (n: number) => `\\"part\\",${n}]`;

  it("gives the typed result, and the typed failure", async () => {
    const paid = runProgram(
      buy,
      { sku: "tea", cents: 900 },
      at(memoryJournal(), forgetful().outside),
    );
    expectTypeOf(paid).toEqualTypeOf<
      Effect.Effect<
        { hold: string; receipt: string },
        // The program's own failures, then the run's.
        { _tag: "out_of_stock" } | { _tag: "declined" } | Stopped | StoreFailed
      >
    >();
    expect(await Effect.runPromise(paid)).toEqual({
      hold: "hold-tea",
      receipt: "paid-900",
    });
    const declined = runProgram(
      buy,
      { sku: "tea", cents: 9_000 },
      at(memoryJournal(), forgetful().outside),
    );
    expect(await Effect.runPromise(Effect.flip(declined))).toEqual({
      _tag: "declined",
    });
  });

  // Programs named "buy" that no longer ask for what the log holds.
  const changed: { what: string; steps: typeof buy.steps; says: string }[] = [
    {
      what: "another tool at a saved position",
      steps: ({ sku, cents }, call) =>
        Effect.gen(function* () {
          const { receipt } = yield* call("charge", { cents });
          const { hold } = yield* call("reserve", { sku });
          return { hold, receipt };
        }),
      says: 'part 1 was reserve {"sku":"tea"}, not charge {"cents":900}',
    },
    {
      what: "another input at a saved position",
      steps: ({ cents }, call) =>
        Effect.gen(function* () {
          const { hold } = yield* call("reserve", { sku: "coffee" });
          const { receipt } = yield* call("charge", { cents });
          return { hold, receipt };
        }),
      says: 'part 1 was reserve {"sku":"tea"}, not reserve {"sku":"coffee"}',
    },
    {
      what: "a success that skips the saved part",
      steps: () => Effect.succeed({ hold: "skipped", receipt: "none" }),
      says: "the program ended after 0 of 1 saved parts",
    },
    {
      what: "a typed failure that skips the saved part",
      steps: () => Effect.fail({ _tag: "declined" }),
      says: "the program ended after 0 of 1 saved parts",
    },
  ];
  it.each(changed)("refuses $what, and still owes the work", async ({
    steps,
    says,
  }) => {
    const { journal, tape } = await stopped(part(1));
    const { outside, acts } = forgetful();
    const before = structuredClone(tape);
    const attempt = () =>
      exitOf(runProgram({ ...buy, steps }, asked, at(journal, outside)));

    expect(defectOf(await attempt())).toContain(says);
    // tea applies the saved answer as it opens. No byte already there changes,
    // and nothing answers or confirms the delivery.
    expect(tape.slice(0, before.length)).toEqual(before);
    const added = tape.slice(before.length).flatMap(({ records }) => records);
    expect(added.map((r) => JSON.parse(r).record._tag)).toEqual(["applied"]);
    expect(await owedOn(journal)).toEqual([theDelivery]);

    // From here a refusal writes nothing at all.
    const settled = structuredClone(tape);
    expect(defectOf(await attempt())).toContain(says);
    expect(tape).toEqual(settled);
    expect(acts).toEqual([]);

    // The program that wrote the log can still finish it.
    expect(await exitOf(runProgram(buy, asked, at(journal, outside)))).toEqual(
      Exit.succeed({ hold: "hold-tea", receipt: "paid-900" }),
    );
    expect(acts).toEqual(["charge"]);
    expect(await owedOn(journal)).toEqual([]);
  });

  it.each([
    { stop: "with part 1 saved", text: part(1), owed: [theDelivery] },
    { stop: "with both parts saved", text: part(2), owed: [theDelivery] },
    { stop: "completed", text: "effect_confirmed", owed: [] },
  ])("a log $stop refuses another request and is not touched", async ({
    text,
    owed,
  }) => {
    const { journal, tape } = await stopped(text);
    const before = structuredClone(tape);
    const { outside, acts } = forgetful();
    const options = at(journal, outside);
    const plan = { plan: { id: "pro" }, months: 2 };
    const others: Effect.Effect<unknown, unknown>[] = [
      runProgram(buy, { ...asked, sku: "coffee" }, options),
      runProgram(renew, plan, options),
      runProgram(buy, asked, { ...options, runId: "another" }),
    ];
    for (const other of others)
      expect(defectOf(await exitOf(other))).toContain("the log holds");
    expect(tape).toEqual(before);
    expect(acts).toEqual([]);
    expect(await owedOn(journal)).toEqual(owed);

    // The same request, its keys in another order and with a stray one.
    const same = { cents: 900, extra: 1, sku: "tea" };
    expect(await exitOf(runProgram(buy, same, options))).toEqual(
      Exit.succeed({ hold: "hold-tea", receipt: "paid-900" }),
    );
  });

  it("another request is refused when the start was logged and never applied", async () => {
    const { journal } = await stopped('"_tag":"start"');
    const { outside, acts } = forgetful();
    const refused = await exitOf(
      runProgram(buy, { ...asked, sku: "coffee" }, at(journal, outside)),
    );
    expect(defectOf(refused)).toContain("the log holds");
    expect(acts).toEqual([]);
    expect(await owedOn(journal)).toEqual([theDelivery]);
  });

  /** The log as a host that kept less than today's identity wrote it. */
  const aged = async (text: string, without: "request" | "input" | "keys") => {
    const { tape } = await stopped(text);
    const older = (_key: string, value: unknown) => {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return value;
      const { [without]: dropped, ...rest } = value as Record<string, unknown>;
      return dropped === undefined || (without === "input" && !("part" in rest))
        ? value
        : rest;
    };
    return cut(
      tape.map(({ stream, records }) => ({
        stream,
        records: records.map((r) =>
          JSON.stringify(JSON.parse(r, older)),
        ) as unknown as Batch,
      })),
      tape.length,
    );
  };

  it.each([
    "request",
    "input",
    "keys",
  ] as const)("a log that never recorded the %s is refused untouched, and says what to do", async (without) => {
    for (const text of [part(1), part(2), "effect_confirmed"]) {
      const { journal, tape } = await aged(text, without);
      const before = structuredClone(tape);
      const { outside, acts } = forgetful();
      const refused = await exitOf(
        runProgram(buy, asked, at(journal, outside)),
      );
      expect(defectOf(refused)).toContain(
        `does not prove what it asked, or under which keys. Reconcile "r" with the receiver's records`,
      );
      expect(tape).toEqual(before);
      expect(acts).toEqual([]);
    }
  });

  /** A log whose first attempt answered `parts` in that order and then died. */
  const answered = async (
    parts: readonly number[],
    tool: "reserve" | "charge" = "reserve",
  ) => {
    const log = taped();
    const scope = Scope.makeUnsafe();
    let reached = () => {};
    const applied = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const msgs = parts.map(
      (n): Msg => ({
        _tag: "answered",
        part: n,
        tool,
        input: { sku: "tea" },
        exit: { _tag: "ok", value: { hold: "h" } },
      }),
    );
    const store = eventSourcedStore(log.journal, { ...schemas, ...snapshot });
    await Effect.runPromise(
      Effect.gen(function* () {
        const live = yield* (yield* run(host, {
          store,
          onError: () => {},
          // It asks no one for anything, so another call does no harm.
          interpret: {
            run_program: recover(() => Effect.succeed(msgs), {
              _tag: "repeat",
            }),
          },
        })).ready;
        live.subscribe(() => {
          const s = live.getState();
          if (s._tag === "working" && s.answers.length === parts.length)
            reached();
        });
        yield* live.dispatch({
          _tag: "start",
          request: theRequest,
        });
        yield* Effect.promise(() => applied);
      }).pipe(Scope.provide(scope)),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    // Drop the confirmation, so the delivery is handed out again.
    const confirmed = through(log.tape, "effect_confirmed");
    return cut(
      log.tape.filter((_, i) => i !== confirmed - 1),
      confirmed - 1,
    );
  };

  it.each([
    { what: "missing", parts: [2] },
    { what: "repeated", parts: [1, 1] },
  ])("a $what part in the Model is refused before anything acts", async ({
    parts,
  }) => {
    const { journal } = await answered(parts);
    const { outside, acts } = forgetful();
    const refused = await exitOf(
      runProgram(buy, { sku: "tea", cents: 900 }, at(journal, outside)),
    );
    expect(defectOf(refused)).toContain("missing or repeated part");
    expect(acts).toEqual([]);
  });

  it("the same input saved for another tool is refused", async () => {
    const { journal } = await answered([1], "charge");
    const { outside, acts } = forgetful();
    const refused = await exitOf(runProgram(buy, asked, at(journal, outside)));
    expect(defectOf(refused)).toContain(
      'part 1 was charge {"sku":"tea"}, not reserve {"sku":"tea"}',
    );
    expect(acts).toEqual([]);
  });

  it("a second delivery's part 1 is not the first one's", async () => {
    const keys: string[] = [];
    const { outside, count } = receiver();
    const noted: Outside = {
      reserve: (input, key) => {
        keys.push(key);
        return outside.reserve(input, key);
      },
      charge: (input, key) => {
        keys.push(key);
        return outside.charge(input, key);
      },
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const { live, start } = yield* openLog(
          buy,
          theRequest,
          eventSourcedStore(memoryJournal(), { ...schemas, ...snapshot }),
          noted,
        );
        yield* start;
        yield* live.idle();
        yield* start;
        yield* live.idle();
        expect(live.getState()).toMatchObject({
          run: 2,
          exit: { value: { hold: "tea#2" } },
        });
      }).pipe(Effect.scoped),
    );
    expect(keys).toEqual(["r/1/1", "r/1/2", "r/2/1", "r/2/2"]);
    expect(count).toEqual({ reserve: 2, charge: 2 });
  });

  it("an action whose save was lost acts once only if the receiver keeps records", async () => {
    // The log ends before part 1, but the first attempt did reach the service.
    const input = { sku: "tea", cents: 900 };
    const kept = receiver();
    const whole = taped();
    const outcome = await exitOf(
      runProgram(buy, input, at(whole.journal, kept.outside)),
    );
    const before = through(whole.tape, part(1)) - 1;
    const recorded = await cut(whole.tape, before);
    expect(
      await exitOf(runProgram(buy, input, at(recorded.journal, kept.outside))),
    ).toEqual(outcome);
    expect(kept.count).toEqual({ reserve: 1, charge: 1 });

    const { outside, acts } = forgetful();
    const blank = taped();
    await exitOf(runProgram(buy, input, at(blank.journal, outside)));
    const again = await cut(blank.tape, before);
    await exitOf(runProgram(buy, input, at(again.journal, outside)));
    expect(acts).toEqual(["reserve", "charge", "reserve", "charge"]);
  });

  it("a missing kept answer can be in the Model: a host that trusts `kept` alone acts twice", async () => {
    // Stopped with both answers saved, and the delivery not confirmed.
    const { journal } = await stopped(part(2));
    const store = eventSourcedStore(journal, { ...schemas, ...snapshot });
    const seen: unknown[] = [];
    const { outside, acts } = forgetful();
    // The wrong host: no answer from `kept`, so do the work.
    const keptOnly = (_cmd: RunProgram, ctx: unknown) =>
      Effect.gen(function* () {
        const answers = Cmd.answers<Msg>(ctx);
        if (answers === undefined) return yield* Effect.die("no log");
        const model = yield* Effect.promise(() => logState(host, store));
        seen.push(
          model?._tag === "working" && model.answers.map((a) => a.part),
        );
        const one = yield* answers.kept(1);
        const two = yield* answers.kept(2);
        seen.push(one?._tag, two?._tag);
        if (one === undefined) yield* outside.reserve({ sku: "tea" }, "");
        if (two === undefined) yield* outside.charge({ cents: 900 }, "");
      }).pipe(Effect.orDie);
    await Effect.runPromise(
      Effect.gen(function* () {
        const live = yield* (yield* run(host, {
          store,
          onError: () => {},
          // It is wrong here too: `forgetful` keeps no receipt.
          interpret: {
            run_program: recover(keptOnly, {
              _tag: "receipt",
              key: (cmd) => `r/${cmd.run}`,
            }),
          },
        })).ready;
        yield* live.idle();
      }).pipe(Effect.scoped),
    );
    // The Model has both either way. `kept` drops part 1 when, as the log opens,
    // a checkpoint lands on the second answer, the third message. By size none
    // does: nothing was written after the one before it.
    const checkpointed =
      checkpoints.includes(3) && snapshot.snapshotEvery !== undefined;
    expect(seen).toEqual([
      [1, 2],
      checkpointed ? undefined : "answered",
      "answered",
    ]);
    expect(acts).toEqual(checkpointed ? ["reserve"] : []);
  });
});

describe("what the host refuses with no log or a bad value", () => {
  const cell = (outside: Outside) =>
    programCell(
      buy,
      eventSourcedStore(memoryJournal(), schemas),
      outside,
      theRequest,
    );

  it("a run with no log is refused before anything acts", async () => {
    const { outside, acts } = forgetful();
    const refused = await exitOf(
      Effect.gen(function* () {
        const live = yield* (yield* run(host, {
          onError: () => {},
          interpret: { run_program: cell(outside) },
        })).ready;
        yield* live.dispatch({
          _tag: "start",
          request: theRequest,
        });
      }).pipe(Effect.scoped),
    );
    expect(defectOf(refused)).toContain("needs a logged run");
    expect(acts).toEqual([]);
  });

  it("an input its tool rejects never reaches the service", async () => {
    const { outside, acts } = forgetful();
    const options = { runId: "r", journal: memoryJournal(), outside };
    const refused = await exitOf(
      runProgram(buy, { sku: "", cents: 900 }, options),
    );
    expect(defectOf(refused)).toContain("sku");
    expect(acts).toEqual([]);
  });

  it("a result its tool rejects is never saved", async () => {
    const journal = memoryJournal();
    const { outside } = forgetful();
    const wrong: Outside = {
      ...outside,
      reserve: () => Effect.succeed({ hold: 7 as unknown as string }),
    };
    const refused = await exitOf(
      runProgram(
        buy,
        { sku: "tea", cents: 900 },
        { runId: "r", journal, outside: wrong },
      ),
    );
    expect(Exit.isFailure(refused)).toBe(true);
    expect((await historyOf(journal)).map(({ event }) => event._tag)).toEqual([
      "start",
    ]);
  });
});

describe("a failure is checked like a success", () => {
  const replies = (charge: Outside["charge"]) => {
    const { outside, acts } = forgetful();
    const keys: string[] = [];
    return {
      acts,
      keys,
      outside: {
        ...outside,
        charge: (input, key) => {
          keys.push(key);
          return charge(input, key);
        },
      } satisfies Outside,
    };
  };
  const failWith = (error: unknown) =>
    replies(() => Effect.fail(error as { _tag: "declined" }));

  it.each([
    { what: "an undeclared tag", error: { _tag: "overdrawn" } },
    { what: "another tool's tag", error: { _tag: "out_of_stock" } },
    { what: "no tag at all", error: "no" },
  ])("$what is not saved, and the log still opens and finishes", async ({
    error,
  }) => {
    const journal = memoryJournal();
    const wrong = failWith(error);
    for (const attempt of [1, 2]) {
      const refused = await exitOf(
        runProgram(buy, asked, { runId: "r", journal, outside: wrong.outside }),
      );
      expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(
        true,
      );
      // The log can be read, and holds the reservation and no refusal.
      expect((await historyOf(journal)).map(({ event }) => event._tag)).toEqual(
        ["start", "answered"],
      );
      expect(await owedOn(journal)).toEqual([theDelivery]);
      // It asks again under one key, and does not reserve again.
      expect(wrong.keys).toEqual(Array(attempt).fill("r/1/2"));
      expect(wrong.acts).toEqual(["reserve"]);
    }

    // The service, repaired, declines as its contract says.
    const declined = Exit.fail({ _tag: "declined" });
    const right = failWith({
      _tag: "declined",
      trace: "dropped by the schema",
    });
    for (const _ of [1, 2])
      expect(
        await exitOf(
          runProgram(buy, asked, {
            runId: "r",
            journal,
            outside: right.outside,
          }),
        ),
      ).toEqual(declined);
    expect(right.keys).toEqual(["r/1/2"]);
    expect(right.acts).toEqual([]);
  });

  it("a saved decline comes back typed after a restart, and is not asked again", async () => {
    const whole = taped();
    const declines = failWith({ _tag: "declined" });
    const options = { runId: "r", outside: declines.outside };
    await exitOf(
      runProgram(buy, asked, { ...options, journal: whole.journal }),
    );
    const { journal } = await cut(
      whole.tape,
      through(whole.tape, `\\"part\\",2]`),
    );
    expect(
      await exitOf(runProgram(buy, asked, { ...options, journal })),
    ).toEqual(Exit.fail({ _tag: "declined" }));
    expect(declines.keys).toEqual(["r/1/2"]);
  });

  it.each([
    { end: "result", steps: () => Effect.succeed({ hold: 7 }) },
    { end: "failure", steps: () => Effect.fail({ _tag: "overdrawn" }) },
  ])("a program's own $end its schema rejects is not saved", async ({
    steps,
  }) => {
    const journal = memoryJournal();
    const { outside } = forgetful();
    const wrong = { ...buy, steps } as unknown as typeof buy;
    const options = { runId: "r", journal, outside };
    const refused = await exitOf(runProgram(wrong, asked, options));
    expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(true);
    expect((await historyOf(journal)).map(({ event }) => event._tag)).toEqual([
      "start",
    ]);
    expect(await exitOf(runProgram(buy, asked, options))).toEqual(
      Exit.succeed({ hold: "hold-tea", receipt: "paid-900" }),
    );
  });
});

describe("the copy a reader makes", { timeout: 60_000 }, () => {
  it("compiles under its `.mts` name, whose syntax is stricter than `.ts`", async () => {
    const source = await readFile(
      join(PKG_ROOT, "examples/saved-answers-effect.ts"),
      "utf8",
    );
    const compile = (text: string) =>
      programDiagnostics(
        cacheDir("saved-answers-mts"),
        new Map([["saved-answers.mts", text]]),
      );
    expect(compile(source)).toEqual([]);

    // The page's hand-over, imports and all, as the file it says to make.
    const path = join(PKG_ROOT, "docs/how-to/upgrade-a-logged-effect-host.md");
    await expectPageMirrors(path, [
      await regionMirror(
        join(PKG_ROOT, "src/effect/saved-answers-handover.test.ts"),
        "handover",
        "within",
      ),
    ]);
    const page = await readFile(path, "utf8");
    const handOver = tsBlocksOf(page).find((b) => b.includes("handOver ="));
    expect(
      programDiagnostics(
        cacheDir("saved-answers-mts"),
        new Map([
          ["saved-answers.mts", source],
          ["hand-over.mts", handOver ?? "missing"],
        ]),
        { allowImportingTsExtensions: true },
      ),
    ).toEqual([]);
    expect(
      compile(
        `${source}\nexport const same = <T>(value: T) => value;\n`,
      ).join(),
    ).toContain("reserved in files with the .mts");
  });
});

describe("the receiver", () => {
  it("repeats its reply for the same key, and refuses the key for anything else", async () => {
    const { outside, count } = receiver();
    const first = await exitOf(outside.reserve({ sku: "tea" }, "k"));
    expect(await exitOf(outside.reserve({ sku: "tea" }, "k"))).toEqual(first);
    const others: Effect.Effect<unknown, unknown>[] = [
      outside.reserve({ sku: "coffee" }, "k"),
      outside.charge({ cents: 900 }, "k"),
    ];
    for (const other of others)
      expect(defectOf(await exitOf(other))).toContain("key k was used for");
    expect(count).toEqual({ reserve: 1, charge: 0 });

    const declined = await exitOf(outside.charge({ cents: 9_000 }, "d"));
    expect(declined).toEqual(Exit.fail({ _tag: "declined" }));
    expect(await exitOf(outside.charge({ cents: 9_000 }, "d"))).toEqual(
      declined,
    );
    expect(count).toEqual({ reserve: 1, charge: 1 });
  });
});

describe("the 0.40.1 read of a stored run", () => {
  it("compiles, is refused by name, and `logState` replaces it", async () => {
    const journal = memoryJournal();
    const options = { runId: "r", journal, outside: receiver().outside };
    await Effect.runPromise(
      runProgram(buy, { sku: "tea", cents: 900 }, options),
    );
    const store = eventSourcedStore(journal, schemas);
    await expect(store.load()).rejects.toThrow(
      "read it with logState(machine, store)",
    );
    expect(await logState(host, store)).toMatchObject({ _tag: "done", run: 1 });

    const widened: Store<Awaited<ReturnType<typeof host.init>>[0]> = store;
    // @ts-expect-error a `Store` type has lost the log
    const read = () => logState(host, widened);
    expect(read).toBeTypeOf("function");
  });
});
