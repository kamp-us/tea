// Copy this file into your own project as `saved-answers.mts` and run it with
// Node 22.18 or later: Node does not run TypeScript from inside `node_modules`.
// The guide is docs/how-to/upgrade-a-logged-effect-host.md.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineMachine, type LoggedStore, logState } from "@kampus/tea";
import { Cmd, run } from "@kampus/tea/effect";
import { memoryJournal } from "@kampus/tea/mem";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { Effect } from "effect";
import { z } from "zod";

// ── The two outside operations, and the programs that call them ─────────────

interface Tools {
  readonly reserve: {
    readonly input: { sku: string };
    readonly ok: { hold: string };
    readonly err: { _tag: "out_of_stock" };
  };
  readonly charge: {
    readonly input: { cents: number };
    readonly ok: { receipt: string };
    readonly err: { _tag: "declined" };
  };
}
type Tool = keyof Tools;

const contracts: {
  readonly [T in Tool]: {
    readonly [K in keyof Tools[T]]: z.ZodType<Tools[T][K]>;
  };
} = {
  reserve: {
    input: z.object({ sku: z.string().min(1) }),
    ok: z.object({ hold: z.string() }),
    err: z.object({ _tag: z.literal("out_of_stock") }),
  },
  charge: {
    input: z.object({ cents: z.int().positive() }),
    ok: z.object({ receipt: z.string() }),
    err: z.object({ _tag: z.literal("declined") }),
  },
};

type Call = <T extends Tool>(
  tool: T,
  input: Tools[T]["input"],
) => Effect.Effect<Tools[T]["ok"], Tools[T]["err"]>;

/** What a caller writes. It sees its input and `call`, and nothing of tea's. */
export interface Program<In, Out, Err> {
  readonly name: string;
  readonly input: z.ZodType<In>;
  readonly ok: z.ZodType<Out>;
  readonly err: z.ZodType<Err>;
  readonly steps: (input: In, call: Call) => Effect.Effect<Out, Err>;
}

const failure = z.union([contracts.reserve.err, contracts.charge.err]);

export const buy: Program<
  { sku: string; cents: number },
  { hold: string; receipt: string },
  z.infer<typeof failure>
> = {
  name: "buy",
  input: z.object({ sku: z.string(), cents: z.number() }),
  ok: z.object({ hold: z.string(), receipt: z.string() }),
  err: failure,
  steps: ({ sku, cents }, call) =>
    Effect.gen(function* () {
      const { hold } = yield* call("reserve", { sku });
      const { receipt } = yield* call("charge", { cents });
      return { hold, receipt };
    }),
};

export const renew: Program<
  { plan: { id: string }; months: number },
  { paid: string; seat: string },
  z.infer<typeof failure>
> = {
  name: "renew",
  input: z.object({ plan: z.object({ id: z.string() }), months: z.number() }),
  ok: z.object({ paid: z.string(), seat: z.string() }),
  err: failure,
  steps: ({ plan, months }, call) =>
    Effect.gen(function* () {
      const { receipt } = yield* call("charge", { cents: months * 500 });
      const { hold } = yield* call("reserve", { sku: plan.id });
      return { paid: receipt, seat: hold };
    }),
};

// ── The logged machine ──────────────────────────────────────────────────────

const exit = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("ok"), value: z.unknown() }),
  z.object({ _tag: z.literal("err"), error: z.unknown() }),
]);
type Exit = z.infer<typeof exit>;
// `tool` is the host's own note. tea keeps it and never reads it.
const answer = z.object({
  part: z.int().positive(),
  tool: z.enum(["reserve", "charge"]),
  exit,
});
const request = z.object({ program: z.string(), input: z.unknown() });
// Which program of this log it is: 1, 2, … The host counts them in its Model.
const runNumber = z.int().positive();

export const schemas = {
  state: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("idle") }),
    z.object({
      _tag: z.literal("working"),
      run: runNumber,
      answers: z.array(answer),
    }),
    z.object({ _tag: z.literal("done"), run: runNumber, exit }),
  ]),
  message: z.discriminatedUnion("_tag", [
    request.extend({ _tag: z.literal("start") }),
    answer.extend({ _tag: z.literal("answered") }),
    z.object({ _tag: z.literal("finished"), exit }),
  ]),
  command: request.extend({ _tag: z.literal("run_program"), run: runNumber }),
};
export type Model = z.infer<typeof schemas.state>;
export type Msg = z.infer<typeof schemas.message>;
export type RunProgram = z.infer<typeof schemas.command>;

const start = (
  s: Model,
  { program, input }: Extract<Msg, { _tag: "start" }>,
): [Model, RunProgram[]] => {
  const run = s._tag === "idle" ? 1 : s.run + 1;
  return [
    { _tag: "working", run, answers: [] },
    [{ _tag: "run_program", run, program, input }],
  ];
};

export const host = defineMachine({
  types: { model: {} as Model, msg: {} as Msg, cmd: {} as RunProgram },
  init: (loaded) => [loaded ?? { _tag: "idle" }, []],
  update: {
    idle: { start },
    working: {
      answered: (s, { part, tool, exit }) => [
        { ...s, answers: [...s.answers, { part, tool, exit }] },
        [],
      ],
      finished: ({ run }, { exit }) => [{ _tag: "done", run, exit }, []],
    },
    done: { start },
  },
});

/** The services outside. `key` names one operation, for a receiver to record. */
export type Outside = {
  readonly [T in Tool]: (
    input: Tools[T]["input"],
    key: string,
  ) => Effect.Effect<Tools[T]["ok"], Tools[T]["err"]>;
};

export interface HostOptions {
  readonly runId: string;
  readonly journal: Journal;
  readonly outside: Outside;
  readonly snapshotEvery?: number;
}

const refuse = (why: string) => Effect.die(new Error(`refused: ${why}`));

// #region cell
/** The host's one handler: run `program`, saving each answer as it comes. */
export const programCell =
  <In, Out, Err>(
    program: Program<In, Out, Err>,
    store: LoggedStore<Model, Msg, RunProgram>,
    { runId, outside }: Pick<HostOptions, "runId" | "outside">,
  ) =>
  (cmd: RunProgram, ctx: unknown) =>
    Effect.gen(function* () {
      const answers = Cmd.answers<Msg>(ctx);
      if (answers === undefined)
        return yield* refuse("run_program needs a logged run");
      if (cmd.program !== program.name)
        return yield* refuse(`the log holds "${cmd.program}"`);

      // The Model as the log has it now: every answer an earlier attempt saved
      // is applied before a delivery is handed out again.
      const model = yield* Effect.promise(() => logState(host, store));
      // `finished` is applied and only its confirmation was lost.
      if (model?._tag !== "working" || model.run !== cmd.run) return;
      if (model.answers.some(({ part }, i) => part !== i + 1))
        return yield* refuse("the Model has a missing or repeated part");

      let parts = 0;
      const call: Call = (tool, input) =>
        Effect.gen(function* () {
          const part = ++parts;
          const contract = contracts[tool];
          // `kept` can lose an answer a checkpoint has covered, so its
          // `undefined` is no proof the work is undone. Ask the Model too.
          const kept = yield* answers.kept(part);
          const saved =
            kept?._tag === "answered" ? kept : model.answers[part - 1];
          if (saved !== undefined) {
            if (saved.tool !== tool)
              return yield* refuse(
                `part ${part} was "${saved.tool}", not "${tool}"`,
              );
            return saved.exit._tag === "ok"
              ? contract.ok.parse(saved.exit.value)
              : yield* Effect.fail(contract.err.parse(saved.exit.error));
          }
          const act = outside[tool](
            contract.input.parse(input),
            `${runId}/${cmd.run}/${part}`,
          );
          const save = (exit: Exit) =>
            answers.save({ _tag: "answered", part, tool, exit }, part);
          return yield* act.pipe(
            Effect.map((value) => contract.ok.parse(value)),
            Effect.tap((value) => save({ _tag: "ok", value })),
            Effect.tapError((error) => save({ _tag: "err", error })),
          );
        });

      const finished = (exit: Exit): Msg => ({ _tag: "finished", exit });
      return yield* program.steps(program.input.parse(cmd.input), call).pipe(
        Effect.match({
          onSuccess: (value) => finished({ _tag: "ok", value }),
          onFailure: (error) => finished({ _tag: "err", error }),
        }),
      );
    });
// #endregion cell

/** Open the log and carry on with whatever delivery it still owes. */
export const openHost = <In, Out, Err>(
  program: Program<In, Out, Err>,
  options: HostOptions,
) =>
  Effect.gen(function* () {
    // Leave the type inferred: annotated as `Store<Model>` it is no log.
    const store = eventSourcedStore(options.journal, {
      ...schemas,
      snapshotEvery: options.snapshotEvery,
    });
    const handle = yield* run(host, {
      store,
      onError: () => {}, // `ready` and `dispatch` fail with it as well
      interpret: { run_program: programCell(program, store, options) },
    });
    return { live: yield* handle.ready, store };
  });

/**
 * Run `program` once per log. A log that already holds a run carries on with
 * the input it was started with, and a finished one gives its saved result.
 */
export const runProgram = <In, Out, Err>(
  program: Program<In, Out, Err>,
  input: In,
  options: HostOptions,
) =>
  Effect.gen(function* () {
    const { live } = yield* openHost(program, options);
    if (live.getState()._tag === "idle")
      yield* live.dispatch({ _tag: "start", program: program.name, input });
    yield* live.idle();
    const model = live.getState();
    if (model._tag !== "done") return yield* refuse("the program did not end");
    return model.exit._tag === "ok"
      ? program.ok.parse(model.exit.value)
      : yield* Effect.fail(program.err.parse(model.exit.error));
  }).pipe(Effect.scoped);

/** A receiver that records each key, so a repeated request does not act twice. */
export function receiver() {
  const count = { reserve: 0, charge: 0 };
  const records = new Map<string, Effect.Effect<unknown, unknown>>();
  const once = <A, E>(key: string, act: () => Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      const reply = (records.get(key) as Effect.Effect<A, E>) ?? act();
      records.set(key, reply);
      return reply;
    });
  const outside: Outside = {
    reserve: ({ sku }, key) =>
      once(key, () => Effect.succeed({ hold: `${sku}#${++count.reserve}` })),
    charge: ({ cents }, key) =>
      once(key, () => {
        const receipt = `r${++count.charge}:${cents}`;
        return cents > 5_000
          ? Effect.fail({ _tag: "declined" as const })
          : Effect.succeed({ receipt });
      }),
  };
  return { outside, count };
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { outside, count } = receiver();
  const order = { runId: "order-1", journal: memoryJournal(), outside };
  const plan = { runId: "plan-1", journal: memoryJournal(), outside };
  const big = { runId: "order-2", journal: memoryJournal(), outside };
  const tea = { sku: "tea", cents: 900 };
  const show = <A, E>(program: Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.result(program)).then((r) =>
      console.log(JSON.stringify(r._tag === "Success" ? r.success : r.failure)),
    );

  await show(runProgram(buy, tea, order));
  await show(runProgram(buy, tea, order)); // the same log: nothing acts again
  await show(runProgram(renew, { plan: { id: "pro" }, months: 2 }, plan));
  await show(runProgram(buy, { sku: "pot", cents: 9_000 }, big)); // declined
  console.log("outside actions", JSON.stringify(count));
}
