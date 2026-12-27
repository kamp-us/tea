/**
 * A host guard on a logged store, driven through the published package on the Effect engine.
 *
 * It runs one machine on four stores: the plain fenced store, a wrapper that lists the store's
 * methods, a wrapper that spreads the store, and the store's own `guard`. It prints what each
 * reads from the journal, then lets another host take the run over.
 */
import assert from "node:assert/strict";
import { type LoggedStore, logState } from "@kampus/tea";
import { Cmd, type EffectRun, Machine, run } from "@kampus/tea/effect";
import { memoryJournal } from "@kampus/tea/mem";
import {
  eventSourcedStore,
  type FencedJournal,
  type LogGuard,
} from "@kampus/tea/persistence";
import { Effect, Schema } from "effect";

const Go = Schema.TaggedStruct("go", { n: Schema.Int });
/** A step the cell saves before its Cmd is over. */
const Step = Schema.TaggedStruct("step", { value: Schema.Int });
const Work = Cmd.make("work", {
  input: Schema.Struct({ n: Schema.Int }),
  ok: Schema.Int,
  err: [],
});
const machine = Machine.make({
  model: Schema.Array(Schema.Int),
  msg: Schema.Union([Go, Step]),
  cmds: [Work],
  init: () => [[], []],
  update: {
    go: (model, m) => [model, [Work({ n: m.n })]],
    step: (model, m) => [[...model, m.value], []],
    work_ok: (model, m) => [[...model, m.value], []],
    work_err: (model) => [model, []],
  },
});
type Model = readonly number[];
type Command = ReturnType<typeof Work>;
type Answer = ReturnType<typeof Work.ok> | ReturnType<typeof Work.err>;
type Msg = typeof Go.Type | typeof Step.Type | Answer;
type Store = LoggedStore<Model, Msg, Command>;

const tagged = <A>() => ({
  safeParse: (raw: unknown) =>
    Schema.is(Schema.Struct({ _tag: Schema.String }))(raw)
      ? { success: true as const, data: raw as A }
      : { success: false as const, error: new Error("not tagged") },
});
const schemas = {
  state: {
    safeParse: (raw: unknown) =>
      Schema.is(Schema.Array(Schema.Int))(raw)
        ? { success: true as const, data: raw as Model }
        : { success: false as const, error: new Error("not a Model") },
  },
  message: tagged<Msg>(),
  command: tagged<Command>(),
};

/** The host's ownership rule. tea knows nothing of it. */
class LeaseLost extends Error {}
const leaseGuard =
  (lease: { owner: string }, me: string): LogGuard =>
  async (operation) => {
    if (lease.owner !== me) throw new LeaseLost(`${lease.owner} owns the run`);
    return operation();
  };

function counted(inner: FencedJournal) {
  const seen = { calls: 0, fromZero: 0, entries: 0 };
  const journal: FencedJournal = {
    ...inner,
    async read(stream, after, limit) {
      const answer = await inner.read(stream, after, limit);
      seen.calls += 1;
      if (after === 0) seen.fromZero += 1;
      if (answer._tag === "read") seen.entries += answer.entries.length;
      return answer;
    },
    appendFenced(stream, records, expected) {
      seen.calls += 1;
      return inner.appendFenced(stream, records, expected);
    },
  };
  return { journal, seen };
}

type Kind = "direct" | "method list" | "spread" | "guarded";
function open(kind: Kind, journal: FencedJournal, guard: LogGuard): Store {
  const options = { ...schemas, fenced: true } as const;
  if (kind === "guarded")
    return eventSourcedStore(journal, { ...options, guard });
  const base: Store = eventSourcedStore(
    kind === "spread"
      ? {
          ...journal,
          read: (...args) => guard(() => journal.read(...args)),
          appendFenced: (...args) => guard(() => journal.appendFenced(...args)),
        }
      : journal,
    options,
  );
  if (kind === "direct") return base;
  const listed: Store = {
    logged: true,
    load: () => guard(() => base.load()),
    save: (state) => guard(() => base.save(state)),
    migrate: base.migrate,
    readLog: () => guard(() => base.readLog()),
    appendMessage: (message) => guard(() => base.appendMessage(message)),
    commitStep: (step) => guard(() => base.commitStep(step)),
    confirmEffect: (id) => guard(() => base.confirmEffect(id)),
    checkpoint: () => guard(() => base.checkpoint()),
  };
  return kind === "spread" ? { ...base, ...listed } : listed;
}

type Handler = (
  cmd: Command,
  ctx: unknown,
) => Effect.Effect<number, never, never>;
const drive = <A>(
  store: Store,
  work: Handler,
  use: (live: EffectRun<Model, Msg>) => Effect.Effect<A, unknown>,
  onError: (error: unknown) => void = () => {},
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const booting = yield* run(machine, {
          store,
          interpret: { work },
          onError,
        });
        const live = yield* booting.ready;
        const result = yield* use(live);
        yield* Effect.exit(live.stop());
        return result;
      }),
    ),
  );

async function cost(kind: Kind, inputs: number) {
  const { journal, seen } = counted(memoryJournal({ fenced: true }));
  const guard = leaseGuard({ owner: "A" }, "A");
  const phases: Record<string, { fromZero: number; entries: number }> = {};
  let before = { ...seen };
  const phase = (name: string) => {
    phases[name] = {
      fromZero: seen.fromZero - before.fromZero,
      entries: seen.entries - before.entries,
    };
    before = { ...seen };
  };
  let calls = 0;
  const work: Handler = (cmd, ctx) =>
    Effect.gen(function* () {
      const answers = Cmd.answers<Msg>(ctx);
      assert.ok(answers);
      assert.equal(yield* answers.kept(1), undefined);
      calls += 1;
      return cmd.n * 10;
    });
  const store = open(kind, journal, guard);
  const state = await drive(store, work, (live) =>
    Effect.gen(function* () {
      phase("boot");
      for (let n = 1; n <= inputs; n += 1) {
        yield* live.dispatch(Go.make({ n }), { id: `input-${n}` });
        yield* live.idle();
      }
      phase("warm");
      assert.deepEqual(
        yield* Effect.promise(() => logState(machine, store)),
        live.getState(),
      );
      phase("inspect");
      return live.getState();
    }),
  );
  before = { ...seen };
  const woke = await drive(open(kind, journal, guard), work, (live) =>
    Effect.sync(() => live.getState()),
  );
  phase("restart");
  assert.deepEqual(woke, state);
  const log = await eventSourcedStore(journal, {
    ...schemas,
    fenced: true,
  }).readLog();
  const answers = log.records.flatMap(({ record }) =>
    record._tag === "message" && record.msg._tag === "work_ok"
      ? [record.msg.value]
      : [],
  );
  return { phases, outcome: { state, answers, calls } };
}

for (const inputs of [32, 128]) {
  const direct = await cost("direct", inputs);
  const listed = await cost("method list", inputs);
  const guarded = await cost("guarded", inputs);
  assert.equal(direct.outcome.calls, inputs);
  assert.deepEqual(
    direct.outcome.answers,
    Array.from({ length: inputs }, (_, i) => (i + 1) * 10),
  );
  assert.deepEqual(listed.outcome, direct.outcome);
  assert.deepEqual(guarded.outcome, direct.outcome);
  assert.deepEqual(guarded.phases, direct.phases);
  assert.deepEqual(guarded.phases.warm, { fromZero: 0, entries: 0 });
  assert.ok((listed.phases.warm?.fromZero ?? 0) >= inputs);
  for (const [kind, { phases }] of Object.entries({ direct, listed, guarded }))
    console.log(`${inputs} inputs, ${kind}: ${JSON.stringify(phases)}`);
}

/** A holds a warm run, B takes it over and finishes it, then A's cell goes on. */
async function takeover(kind: Kind, probe: "kept" | "duplicate" | "new") {
  const shared = memoryJournal({ fenced: true });
  const lease = { owner: "A" };
  const { journal, seen } = counted(shared);
  let passed = false;
  let atTakeover = 0;
  const heard: unknown[] = [];
  const finish: Handler = (cmd) => Effect.succeed(cmd.n * 100);
  const work: Handler = (_cmd, ctx) =>
    Effect.gen(function* () {
      const answers = Cmd.answers<Msg>(ctx);
      assert.ok(answers);
      yield* answers.save(Step.make({ value: 1 }), 1);
      yield* Effect.promise(async () => {
        lease.owner = "B";
        await drive(
          open("guarded", shared, leaseGuard(lease, "B")),
          finish,
          (live) => live.dispatch(Go.make({ n: 2 })),
        );
      });
      atTakeover = seen.calls;
      if (probe === "kept") yield* answers.kept(1);
      else
        yield* answers.save(
          Step.make({ value: 7 }),
          probe === "duplicate" ? 1 : 2,
        );
      passed = true;
      return 9;
    });
  await drive(
    open(kind, journal, leaseGuard(lease, "A")),
    work,
    (live) => Effect.exit(live.dispatch(Go.make({ n: 1 }), { id: "one" })),
    (error) => heard.push(error),
  );
  const fresh = await logState(
    machine,
    eventSourcedStore(shared, { ...schemas, fenced: true }),
  );
  // A's kept answer, the delivery A still owed as B ran it, then B's own input.
  assert.deepEqual(fresh, [1, 100, 200]);
  const causes = heard.map((error) => {
    let cause = error;
    while (
      cause instanceof Error &&
      !(cause instanceof LeaseLost) &&
      cause.cause !== undefined
    )
      cause = cause.cause;
    return cause;
  });
  return {
    passed,
    journalCalls: seen.calls - atTakeover,
    refused: causes.some((cause) => cause instanceof LeaseLost),
  };
}

for (const probe of ["kept", "duplicate", "new"] as const) {
  const guarded = await takeover("guarded", probe);
  assert.deepEqual(guarded, { passed: false, journalCalls: 0, refused: true });
  console.log(`B owns the run: A's ${probe} is refused with the host's error`);
}
// The gap a wrapper leaves: the view answers from memory and neither guard hears of it.
assert.equal((await takeover("spread", "kept")).passed, true);
console.log("spread wrapper: A's kept(1) still answers after the takeover");
