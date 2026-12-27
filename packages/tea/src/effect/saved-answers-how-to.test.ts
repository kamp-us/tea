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

import { Cause, Effect, Exit, Scope } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buy,
  type HostOptions,
  host,
  type Msg,
  type Outside,
  openHost,
  type Program,
  programCell,
  type RunProgram,
  receiver,
  renew,
  runProgram,
  schemas,
} from "../../examples/saved-answers-effect";
import { logState, logUpdates, type Store } from "../index";
import { memoryJournal } from "../mem";
import { eventSourcedStore, type Journal } from "../persistence";
import { Cmd, run, type Stopped, type StoreFailed } from "./index";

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

const exitOf = <A, E>(effect: Effect.Effect<A, E>) =>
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

const cadences = [
  { snapshotEvery: 1, log: "a checkpoint on every message" },
  { snapshotEvery: 100, log: "a long tail" },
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

describe.each(cadences)("saved answers over $log", ({ snapshotEvery }) => {
  const at = (journal: Journal, outside: Outside): HostOptions => ({
    runId: "r",
    journal,
    outside,
    snapshotEvery,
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

  it("a changed tool at a saved position is refused before anything acts", async () => {
    const { journal } = await stopped(part(1));
    const changed: typeof buy = {
      ...buy,
      steps: ({ sku, cents }, call) =>
        Effect.gen(function* () {
          const { receipt } = yield* call("charge", { cents });
          const { hold } = yield* call("reserve", { sku });
          return { hold, receipt };
        }),
    };
    const input = { sku: "tea", cents: 900 };
    const { outside, acts } = forgetful();
    const refused = await exitOf(
      runProgram(changed, input, at(journal, outside)),
    );
    expect(defectOf(refused)).toContain('part 1 was "reserve", not "charge"');
    expect(acts).toEqual([]);
    // The delivery is still owed: the program that wrote it can finish.
    await Effect.runPromise(runProgram(buy, input, at(journal, outside)));
    expect(acts).toEqual(["charge"]);
  });

  it("another program's log is refused", async () => {
    const { journal } = await stopped(part(1));
    const { outside, acts } = forgetful();
    const input = { plan: { id: "pro" }, months: 2 };
    const refused = await exitOf(
      runProgram(renew, input, at(journal, outside)),
    );
    expect(defectOf(refused)).toContain('the log holds "buy"');
    expect(acts).toEqual([]);
  });

  /** A log whose first attempt answered `parts` in that order and then died. */
  const answered = async (parts: readonly number[]) => {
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
        tool: "reserve",
        exit: { _tag: "ok", value: { hold: "h" } },
      }),
    );
    const store = eventSourcedStore(log.journal, { ...schemas, snapshotEvery });
    await Effect.runPromise(
      Effect.gen(function* () {
        const live = yield* (yield* run(host, {
          store,
          onError: () => {},
          interpret: { run_program: () => Effect.succeed(msgs) },
        })).ready;
        live.subscribe(() => {
          const s = live.getState();
          if (s._tag === "working" && s.answers.length === parts.length)
            reached();
        });
        yield* live.dispatch({
          _tag: "start",
          program: "buy",
          input: { sku: "tea", cents: 900 },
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
    const start = {
      _tag: "start",
      program: "buy",
      input: { sku: "tea", cents: 900 },
    } as const;
    await Effect.runPromise(
      Effect.gen(function* () {
        const { live } = yield* openHost(buy, at(memoryJournal(), noted));
        yield* live.dispatch(start);
        yield* live.idle();
        yield* live.dispatch(start);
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
    const store = eventSourcedStore(journal, { ...schemas, snapshotEvery });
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
          interpret: { run_program: keptOnly },
        })).ready;
        yield* live.idle();
      }).pipe(Effect.scoped),
    );
    // The Model has both either way. `kept` drops part 1 behind a checkpoint.
    const checkpointed = snapshotEvery === 1;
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
    programCell(buy, eventSourcedStore(memoryJournal(), schemas), {
      runId: "r",
      outside,
    });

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
          program: "buy",
          input: { sku: "tea", cents: 900 },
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
