/**
 * A host guard on a logged store, driven through the published package on the Effect engine.
 *
 * It runs one machine on four stores: the plain fenced store, a wrapper that lists the store's
 * methods, a wrapper that spreads the store, and the store's own `guard`. It prints what each
 * reads from the journal, then lets another host take the run over.
 */
import assert from "node:assert/strict";
import { type LoggedStore, logState, StoreConflictError } from "@kampus/tea";
import { Cmd, type EffectRun, Machine, recover, run } from "@kampus/tea/effect";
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

/**
 * The host's ownership rule; tea knows nothing of it. `token` names one activation and is never
 * used again. It is not a user, a process or a worker's name: see `takeover` for what those do.
 */
class LeaseLost extends Error {}
const leaseGuard = (lease: { owner: string }, token: string): LogGuard => {
  const check = () => {
    if (lease.owner !== token) throw new LeaseLost(`${lease.owner} owns it`);
  };
  return async (operation) => {
    check();
    const result = await operation();
    check();
    return result;
  };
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
          // It only computes an answer, so a wake may call it again.
          interpret: { work: recover(work, { _tag: "repeat" }) },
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
  const guard = leaseGuard({ owner: "A-1" }, "A-1");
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

/**
 * A holds a warm run, B takes it over and finishes it, `last` holds the lease, and A's old cell
 * goes on. `last` is B itself unless a later activation took the lease back from it.
 */
async function takeover(
  kind: Kind,
  probe: "kept" | "duplicate" | "new",
  { a, b, last = b }: { a: string; b: string; last?: string },
) {
  const shared = memoryJournal({ fenced: true });
  const lease = { owner: a };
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
        lease.owner = b;
        await drive(
          open("guarded", shared, leaseGuard(lease, b)),
          finish,
          (live) => live.dispatch(Go.make({ n: 2 })),
        );
      });
      lease.owner = last;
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
    open(kind, journal, leaseGuard(lease, a)),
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
      !(cause instanceof LeaseLost || cause instanceof StoreConflictError) &&
      cause.cause !== undefined
    )
      cause = cause.cause;
    return cause;
  });
  return {
    passed,
    journalCalls: seen.calls - atTakeover,
    refused: causes.some((cause) => cause instanceof LeaseLost),
    fenced: causes.some((cause) => cause instanceof StoreConflictError),
  };
}

const refusedByGuard = {
  passed: false,
  journalCalls: 0,
  refused: true,
  fenced: false,
};
for (const probe of ["kept", "duplicate", "new"] as const) {
  const tokens = { a: "A-1", b: "B-1" };
  assert.deepEqual(await takeover("guarded", probe, tokens), refusedByGuard);
  // Worker A comes back as a new activation: its first activation is still refused.
  assert.deepEqual(
    await takeover("guarded", probe, { ...tokens, last: "A-2" }),
    refusedByGuard,
  );
  console.log(`unique tokens: A's stale ${probe} is refused by the guard`);

  // The mistake: worker A comes back under the label its first activation holds, so the
  // guard takes the stale activation for the new one. Memory still answers it. Only an
  // append is refused, by the fence, which compares the journal's head and knows no lease.
  const reused = await takeover("guarded", probe, {
    a: "A",
    b: "B",
    last: "A",
  });
  assert.equal(reused.refused, false);
  assert.equal(reused.passed, probe !== "new");
  assert.equal(reused.fenced, true);
  console.log(
    `reused label: A's stale ${probe} ${reused.passed ? "passes the guard" : "is stopped only by the fence"}`,
  );
}
// The gaps a wrapper leaves. Spreading keeps the view, which answers `kept` from memory. And
// whatever the wrapper is, the engine answers a save it already made in this activation from
// its own memory, so neither wrapper's `appendMessage` is called.
const tokens = { a: "A-1", b: "B-1" };
const passes = async (kind: Kind, probe: "kept" | "duplicate") =>
  (await takeover(kind, probe, tokens)).passed;
assert.equal(await passes("spread", "kept"), true);
assert.equal(await passes("spread", "duplicate"), true);
assert.equal(await passes("method list", "kept"), false);
assert.equal(await passes("method list", "duplicate"), true);
console.log("spread wrapper: A's stale kept and duplicate pass its checks");
console.log("method list: A's stale kept is refused, its duplicate passes");
