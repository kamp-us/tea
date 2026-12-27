// Copy this file into your own project as `saved-answers.mts` and run it with
// Node 22.18 or later: Node does not run TypeScript from inside `node_modules`.
// The guide is docs/how-to/upgrade-a-logged-effect-host.md.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { defineMachine, type LoggedStore, logState } from "@kampus/tea";
import {
  Cmd,
  recover,
  run,
  StoreFailed,
  UnresolvedDeliveryNotice,
} from "@kampus/tea/effect";
import { memoryJournal } from "@kampus/tea/mem";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { Effect } from "effect";
import { z } from "zod";

// ── The two outside operations, and the programs that call them ─────────────

export interface Tools {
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
export type Tool = keyof Tools;

export const contracts: {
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

export type Call = <T extends Tool>(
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

export const exit = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("ok"), value: z.unknown() }),
  z.object({ _tag: z.literal("err"), error: z.unknown() }),
]);
export type Exit = z.infer<typeof exit>;
// What was asked, kept beside each answer. tea stores it and never reads it.
const answer = z.object({
  part: z.int().positive(),
  tool: z.enum(["reserve", "charge"]),
  input: z.json(),
  exit,
});
export type Answer = z.infer<typeof answer>;
/** Which run this log is for. A log answers one request and no other. */
const request = z.object({
  runId: z.string(),
  program: z.string(),
  input: z.json(),
  // The form of every key sent for this log. Another form is another key, and
  // the receiver acts on it again.
  keys: z.string(),
});
export type Request = z.infer<typeof request>;
// Which run of that request it is: 1, 2, … The host counts them in its Model.
const runNumber = z.int().positive();

export const schemas = {
  state: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("idle") }),
    z.object({
      _tag: z.literal("working"),
      run: runNumber,
      request,
      answers: z.array(answer),
    }),
    z.object({ _tag: z.literal("done"), run: runNumber, request, exit }),
  ]),
  message: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("start"), request }),
    answer.extend({ _tag: z.literal("answered") }),
    z.object({ _tag: z.literal("finished"), exit }),
  ]),
  command: z.object({ _tag: z.literal("run_program"), run: runNumber }),
};
export type Model = z.infer<typeof schemas.state>;
export type Msg = z.infer<typeof schemas.message>;
export type RunProgram = z.infer<typeof schemas.command>;

const start = (
  s: Model,
  { request }: Extract<Msg, { _tag: "start" }>,
): [Model, RunProgram[]] => {
  const run = s._tag === "idle" ? 1 : s.run + 1;
  return [
    { _tag: "working", run, request, answers: [] },
    [{ _tag: "run_program", run }],
  ];
};

export const host = defineMachine({
  types: { model: {} as Model, msg: {} as Msg, cmd: {} as RunProgram },
  init: (loaded) => [loaded ?? { _tag: "idle" }, []],
  update: {
    idle: { start },
    working: {
      answered: (s, { part, tool, input, exit }) => [
        { ...s, answers: [...s.answers, { part, tool, input, exit }] },
        [],
      ],
      finished: ({ run, request }, { exit }) => [
        { _tag: "done", run, request, exit },
        [],
      ],
    },
    done: { start },
  },
});

/**
 * The services outside. `key` names one operation. Each service writes the key,
 * what was asked and its first reply together, a failure too. It gives that reply
 * again for the same question, and refuses the key for any other.
 */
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
  readonly snapshotEveryBytes?: number;
}

/** The log was read, or the request was, and the host will not act on it. */
export class Refused extends Error {
  constructor(why: string, options?: ErrorOptions) {
    super(`refused: ${why}`, options);
  }
}
export const refuse = (why: string, options?: ErrorOptions) =>
  Effect.die(new Refused(why, options));

/** The key one call is sent under. `Request.keys` names this form. */
export const keyOf = (runId: string, run: number, part: number) =>
  `${runId}/${run}/${part}`;

/** `input` as its schema reads it, in the JSON form the log keeps. */
export function canonical(schema: z.ZodType, input: unknown) {
  return z.json().parse(schema.parse(input));
}

/** A recorded reply as the tool's own typed success or failure. */
export const replyOf = <T extends Tool>(tool: T, exit: Exit) =>
  Effect.suspend(
    (): Effect.Effect<Tools[T]["ok"], Tools[T]["err"]> =>
      exit._tag === "ok"
        ? Effect.succeed(contracts[tool].ok.parse(exit.value))
        : Effect.fail(contracts[tool].err.parse(exit.error)),
  );

// #region identity
/**
 * Read a log. One that could not be read fails as tea's own loads do, with its
 * cause, and can be tried again. One that was read and is of another shape is
 * refused, and trying again does not help.
 */
export function load<A>(runId: string, read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: (cause) => cause }).pipe(
    Effect.catch((cause) => {
      if (cause instanceof Refused || cause instanceof z.ZodError)
        return Effect.die(cause);
      return cause instanceof Error &&
        cause.message === "Durable log payload rejected by schema"
        ? refuse(
            `the log does not prove what it asked, or under which keys. Reconcile "${runId}" with the receiver's records before you open it`,
            { cause },
          )
        : Effect.fail(new StoreFailed({ operation: "load", cause }));
    }),
  );
}

/** The Model on the log, once it is shown to belong to `wanted`. Writes nothing. */
const modelOf = (store: LoggedStore<Model, Msg, RunProgram>, wanted: Request) =>
  Effect.gen(function* () {
    const model = yield* load(wanted.runId, () => logState(host, store));
    if (model === null || model._tag === "idle") return null;
    if (!isDeepStrictEqual(model.request, wanted))
      return yield* refuse(
        `the log holds ${JSON.stringify(model.request)}, not ${JSON.stringify(wanted)}`,
      );
    return model;
  });
// #endregion identity

// #region cell
const finished = (exit: Exit): Msg => ({ _tag: "finished", exit });

/** The host's one handler: run `program`, saving each answer as it comes. */
export const programCell = <In, Out, Err>(
  program: Program<In, Out, Err>,
  store: LoggedStore<Model, Msg, RunProgram>,
  outside: Outside,
  request: Request,
) =>
  recover(
    (cmd: RunProgram, ctx: unknown) =>
      Effect.gen(function* () {
        const answers = Cmd.answers<Msg>(ctx);
        if (answers === undefined)
          return yield* refuse("run_program needs a logged run");

        // Every answer an earlier attempt saved is applied before a delivery is
        // handed out again, so this Model has them all.
        const model = yield* modelOf(store, request).pipe(Effect.orDie);
        // `finished` is applied and only its confirmation was lost. The same end
        // again is what confirms it.
        if (model?._tag === "done" && model.run === cmd.run)
          return finished(model.exit);
        if (model?._tag !== "working" || model.run !== cmd.run) return;
        if (model.answers.some(({ part }, i) => part !== i + 1))
          return yield* refuse("the Model has a missing or repeated part");

        let parts = 0;
        const call: Call = (tool, raw) =>
          Effect.gen(function* () {
            const part = ++parts;
            const contract = contracts[tool];
            const input = canonical(contract.input, raw);
            // `kept` can lose an answer a checkpoint has covered, so its
            // `undefined` is no proof the work is undone. Ask the Model too.
            const kept = yield* answers.kept(part);
            const saved =
              kept?._tag === "answered" ? kept : model.answers[part - 1];
            if (saved !== undefined) {
              if (saved.tool !== tool || !isDeepStrictEqual(saved.input, input))
                return yield* refuse(
                  `part ${part} was ${saved.tool} ${JSON.stringify(saved.input)}, not ${tool} ${JSON.stringify(input)}`,
                );
              return yield* replyOf(tool, saved.exit);
            }
            const act = outside[tool](
              contract.input.parse(input),
              keyOf(request.runId, cmd.run, part),
            );
            const save = (exit: Exit) =>
              answers.save({ _tag: "answered", part, tool, input, exit }, part);
            // Parsed before the save, both ways: a reply its schema rejects would
            // leave a log no one can read.
            return yield* act.pipe(
              Effect.map((value) => contract.ok.parse(value)),
              Effect.mapError((error) => contract.err.parse(error)),
              Effect.tap((value) => save({ _tag: "ok", value })),
              Effect.tapError((error) => save({ _tag: "err", error })),
            );
          });

        const end = yield* program
          .steps(program.input.parse(request.input), call)
          .pipe(
            Effect.match({
              onSuccess: (value) =>
                finished({ _tag: "ok", value: program.ok.parse(value) }),
              onFailure: (error) =>
                finished({ _tag: "err", error: program.err.parse(error) }),
            }),
          );
        if (parts < model.answers.length)
          return yield* refuse(
            `the program ended after ${parts} of ${model.answers.length} saved parts`,
          );
        return end;
      }),
    // Every call goes out under `keyOf`, which starts with this key, and a
    // restart sends it again only to a service that keeps what `Outside` says.
    { _tag: "receipt", key: (cmd) => `${request.runId}/${cmd.run}` },
  );
// #endregion cell

/** Open a log for `request`, and carry on with a delivery it still owes. */
export const openLog = <In, Out, Err>(
  program: Program<In, Out, Err>,
  request: Request,
  store: LoggedStore<Model, Msg, RunProgram>,
  outside: Outside,
) =>
  Effect.gen(function* () {
    // Before `run`, which carries on with owed work as soon as it opens.
    yield* modelOf(store, request);
    let owed: UnresolvedDeliveryNotice | undefined;
    const handle = yield* run(host, {
      store,
      // `ready` and `dispatch` fail with anything else as well.
      onError: (error) => {
        if (error instanceof UnresolvedDeliveryNotice) owed = error;
      },
      interpret: {
        run_program: programCell(program, store, outside, request),
      },
    });
    const live = yield* handle.ready;
    const start = live.dispatch({ _tag: "start", request });
    /** The program's typed end, once the log holds it. */
    const result = Effect.gen(function* () {
      yield* live.idle();
      const model = live.getState();
      if (model._tag !== "done")
        return yield* owed === undefined
          ? refuse("the program did not end")
          : Effect.die(owed.cause ?? owed); // Why the wake left it owed.
      return model.exit._tag === "ok"
        ? program.ok.parse(model.exit.value)
        : yield* Effect.fail(program.err.parse(model.exit.error));
    });
    return { live, start, result };
  });

/**
 * Run `program` once per log. The same request carries on where it stopped, or
 * gives its saved result. Any other request is refused.
 */
export const runProgram = <In, Out, Err>(
  program: Program<In, Out, Err>,
  input: In,
  { runId, journal, outside, ...snapshot }: HostOptions,
) =>
  Effect.gen(function* () {
    const request: Request = {
      runId,
      program: program.name,
      input: canonical(program.input, input),
      keys: "runId/run/part",
    };
    // Leave the type inferred: annotated as `Store<Model>` it is no log.
    const store = eventSourcedStore(journal, { ...schemas, ...snapshot });
    const { live, start, result } = yield* openLog(
      program,
      request,
      store,
      outside,
    );
    if (live.getState()._tag === "idle") yield* start;
    return yield* result;
  }).pipe(Effect.scoped);

/**
 * A receiver that records each key with what was asked and its reply, so a
 * repeat does not act twice and a key cannot be reused for something else.
 */
export function receiver() {
  const count = { reserve: 0, charge: 0 };
  const records = new Map<
    string,
    { asked: unknown; reply: Effect.Effect<unknown, unknown> }
  >();
  const once = <A, E>(
    key: string,
    asked: { tool: Tool; input: unknown },
    act: () => Effect.Effect<A, E>,
  ) =>
    Effect.suspend(() => {
      const record = records.get(key) ?? { asked, reply: act() };
      records.set(key, record);
      return isDeepStrictEqual(record.asked, asked)
        ? (record.reply as Effect.Effect<A, E>)
        : refuse(`key ${key} was used for ${JSON.stringify(record.asked)}`);
    });
  const outside: Outside = {
    reserve: (input, key) =>
      once(key, { tool: "reserve", input }, () =>
        Effect.succeed({ hold: `${input.sku}#${++count.reserve}` }),
      ),
    charge: (input, key) =>
      once(key, { tool: "charge", input }, () => {
        const receipt = `r${++count.charge}:${input.cents}`;
        return input.cents > 5_000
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
