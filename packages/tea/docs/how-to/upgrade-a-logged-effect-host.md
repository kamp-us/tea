# Upgrade a logged Effect host

You run a machine on `@kampus/tea/effect` over an `eventSourcedStore`, written
for `@demlik/tea` 0.40.1, and its handler does more than one outside operation.
This page moves it to `@kampus/tea` without repeating an operation the log
already answered.

The host here runs a program of two operations. Two programs with different
inputs use it, each run on a log of its own.

## 1. Run the example

It ships in the package from the release after 0.44.0. Node does not run
TypeScript from inside `node_modules`, so copy it out. The `.mts` name makes it
an ES module whatever your `package.json` says. You need Node 22.18 or later.

Run this in the project where you read this page. It makes a scratch project
that holds the same version of the package, and changes nothing in yours:

```sh
version=$(node -p "require('@kampus/tea/package.json').version")
cd "$(mktemp -d)"
npm init -y
npm install --save-exact "@kampus/tea@$version" effect@4.2.0 zod@4.6.6
npm install --save-exact --save-dev typescript@5.7.3 @types/node@22.20.1
tea=node_modules/@kampus/tea
cp "$tea/examples/saved-answers-effect.ts" saved-answers.mts
npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext saved-answers.mts
node saved-answers.mts
```

It prints:

```text
{"hold":"tea#1","receipt":"r1:900"}
{"hold":"tea#1","receipt":"r1:900"}
{"paid":"r2:1000","seat":"pro#2"}
{"_tag":"declined"}
outside actions {"reserve":3,"charge":3}
```

The second line opens the first line's log again: it gives the saved result and
nothing acts. The last program ends in a typed failure, `declined`.

## 2. Replace `load()`

Rename the package in your imports and `package.json`. A 0.40.1 host read a
stored run's Model like this:

```ts
const model = schemas.state.parse(await store.load());
```

That still compiles under `strict`, because every `Store` has a `load()` that
returns `Promise<unknown>`. It fails when it runs:

```text
A log store holds the messages, not the current State: read it with logState(machine, store), run the machine over it and read the runtime's State, or fold the whole log with logUpdates(machine, log)
```

Search for `.load()` on a log store, since the compiler does not point at it.
The replacement is typed and needs no parse:

```ts
const model = await logState(host, store); // Model | null
```

Two things the compiler does catch:

- `logUpdates(log)` is now `logUpdates(machine, log)`. The old call is
  `TS2554: Expected 2-3 arguments, but got 1`.
- `logState` takes a `LoggedStore`. A store annotated as `Store<Model>` has lost
  its log and is refused with `TS2345`, so let `eventSourcedStore`'s type be
  inferred.

## 3. Read what is saved before you act

A handler has two places to look, and they answer different questions:

| Read | What it answers |
| --- | --- |
| `Cmd.answers(ctx).kept(part)` | Is there an answer under this `part`, for this delivery, among the records this run still holds? |
| `logState(host, store)` | What is the Model now, by a fresh read of the log? |

**`undefined` from `kept` does not mean the work is undone.** Once a checkpoint
covers an answer, `kept` can lose it, though the Model holds it. With
`snapshotEvery: 1`, a host stopped after both answers are saved opens again to
find only the second. With the default of 100 it takes a longer log, so a host
that trusts `kept` alone passes its tests and then charges somebody twice.

So keep each answer in the Model, with the tool and the input it answers, and
look in both.

First prove the log is for the request you were given. The engine carries on
with owed work as soon as `run` opens a log, so the example calls this before
`run`, and it covers a finished log too. The handler calls it again, for a start
that was logged and not yet applied:

```ts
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
```

`wanted` is the run's id, the program's name, its input as its schema reads it,
and `keys`, the form of the keys this host sends. A log written under another
form is refused: the receiver would take each new key for new work. Then the
handler:

```ts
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
```

What it refuses, before it sends the operation in question:

- **Another request:** a different run id, program or input, whether the log is
  under way or finished. Nothing is written.
- **A run with no log**, or a Model with a missing or repeated part.
- **A saved answer to something else:** another tool, or the same tool with
  another input.
- **An input the tool's schema rejects.**

After the program ends, it refuses one that asked for fewer parts than the log
holds. Without that check, a program changed to skip its calls would finish and
use up the work still owed.

A read that fails before `run`, such as on a busy disk, is not a refusal. It comes
back as `StoreFailed` with `operation: "load"` and the original error as its
`cause`. It says nothing about which request the log is for, and nothing was
written. Put right what the `cause` names, and run the same thing again.

A reply is parsed before it is saved, a failure like a success, and so is the
program's own end. A service that fails with a tag its schema does not declare
is a defect. Nothing is saved, so the log stays readable, and the next attempt
asks again under the same key.

The cell declares a `receipt`, because a restart hands the delivery out again and its
calls go out under the same keys. That is true only of a service that keeps a key, what
was asked and its first reply together, and refuses the key for anything else. Without
one, [choose a `query` or a `hold`](./make-durable.md#8-say-what-a-restart-may-do-with-unanswered-work).

A refusal is a defect, so the delivery is not confirmed and stays owed. On an open that
finds it owed, `run` reports the refusal to `onError` as the `cause` of an
`UnresolvedDeliveryNotice`, and the example fails with that cause. Deploy
the program that wrote the log and the next open finishes it. When it refuses
tells you what it wrote:

- **Before `run`**, from the check above: nothing. The log's bytes are the same.
- **From the handler**, after `run` opened the log: tea may first have applied a
  start or an answer that was logged and not yet applied, with a checkpoint if
  one was due. That adds records and changes none. The open counts as the new
  host's first write.

A saved answer that does match, success or failure, comes back as the program's
own typed value. The program calls its operations one after the other, because
their order gives each its part. It never sees `ctx`, a delivery id or a key.

## 4. Know which guarantees are tea's

| | Who keeps it |
| --- | --- |
| After `save` succeeds, the answer is on the log | tea |
| A delivery not yet confirmed is handed out again when the log opens | tea |
| Part 1 of one delivery is never part 1 of another | tea |
| Saving a part that `kept` still finds writes nothing | tea |
| The request and its key form, each part's tool and input, the run number, the schemas | your host. tea stores them as part of your Msg and reads none of them |
| An outside action happens once | the receiver, with your key |

The last row is the gap no log can close. If the process dies after `charge`
acts and before `save` lands, the log holds nothing and the next attempt asks
again. The example sends the same key, `runId/run/part`, on every attempt. Its
`receiver()` keeps what was asked and its reply under that key, failures too. It
repeats the reply for the same question and refuses the key for any other. A
service that keeps no such record acts twice, so do not declare a `receipt` for it.

## 5. Hand over a 0.40.1 log

tea can read a log that `@demlik/tea` 0.40.1 wrote. That does not make it safe
to carry on with. Say the old host sent a charge and stopped before it saved the
answer. The log is the same whether the charge arrived or not. If the old host
sent it under another key, or under none, your new key is new work to the
receiver, and it charges a second time. Only the receiver's own records can tell.

So the example refuses every log that does not say how its keys were formed, and
a 0.40.1 log does not. Before `run`, with nothing written, it says
`the log does not prove what it asked, or under which keys`. Do not add the
missing field to get past it.

For each run:

1. **Stop the old host**, and make sure it cannot start again. A plain journal
   has one writer, and tea does not keep a second one out. Wait until nothing it
   sent can still arrive.
2. **Copy the journal**, and keep the copy.
3. **Ask the receiver** what it did for this run: the operation, its input and
   its outcome. Look under the keys the old host sent. If it sent none, look by
   what else ties an action to this run, such as the order number. Take every
   action that may be this run's, each with its key, or `null` if none was sent.
   Take the run's id, program and input from **whoever made the request**, such as
   your order table. An old log may not name its run, so do not copy them from the
   arguments you are about to pass.
4. **Hand it over** with the records you found, using the function below. This is
   the point of no return.

Save it as `hand-over.mts` beside `saved-answers.mts`, and run it from a script
of your own, once per log. Do not put it in the host:

```ts
import { isDeepStrictEqual } from "node:util";
import { logUpdates } from "@kampus/tea";
import { eventSourcedStore } from "@kampus/tea/persistence";
import { Cause, Effect, Exit as End } from "effect";
import { z } from "zod";
import {
  type Answer,
  type Call,
  canonical,
  contracts,
  type Exit,
  exit,
  type HostOptions,
  host,
  keyOf,
  load,
  openLog,
  type Program,
  Refused,
  refuse,
  replyOf,
  schemas,
  type Tool,
  type Tools,
} from "./saved-answers.mts";

/** What the receiver's records, and whoever made the request, say of one run. */
const evidenceOf = z.object({
  /** Whose records these are, from where the request was made. Not from the log. */
  request: z.object({
    runId: z.string().min(1),
    program: z.string(),
    input: z.json(),
  }),
  /** Every action that may be this run's. `key: null` says none was sent. */
  records: z.array(
    z.object({
      key: z.string().nullable(),
      tool: z.enum(["reserve", "charge"]),
      input: z.json(),
      exit,
    }),
  ),
  /** The old host is stopped, nothing it sent is on its way, no record is left out. */
  complete: z.literal(true),
});
export type Evidence = z.infer<typeof evidenceOf>;

type Fields = Record<string, unknown>;
const holds = (raw: unknown, read: unknown): boolean =>
  typeof read === "object" && read !== null
    ? typeof raw === "object" &&
      raw !== null &&
      Object.entries(read).every(([k, v]) => holds((raw as Fields)[k], v))
    : raw === read;
/** A recorded value as `schema` reads it. It may drop a field, never fill one. */
const recorded = (schema: z.ZodType, raw: unknown) => {
  const read = canonical(schema, raw);
  if (holds(raw, read)) return read;
  throw new Refused(
    `${JSON.stringify(raw)} does not say all of ${JSON.stringify(read)}`,
  );
};
/** An outcome as its owner's own schemas read it, from the log or the receiver. */
const settled = (owner: { ok: z.ZodType; err: z.ZodType }, exit: Exit) =>
  exit._tag === "ok"
    ? { _tag: exit._tag, value: recorded(owner.ok, exit.value) }
    : { _tag: exit._tag, error: recorded(owner.err, exit.error) };
const parsed = ({ tool, input, exit }: Omit<Answer, "part">) => ({
  tool,
  input: recorded(contracts[tool].input, input),
  exit: settled(contracts[tool], exit),
});

/** Finish one 0.40.1 run on what the receiver already did for it. */
export const handOver = <In, Out, Err>(
  program: Program<In, Out, Err>,
  input: In,
  evidence: Evidence,
  { runId, journal, outside, ...snapshot }: HostOptions,
) =>
  Effect.gen(function* () {
    // Evidence is often read from a file, where no type holds.
    const given = evidenceOf.safeParse(evidence);
    if (!given.success)
      return yield* refuse(
        `the evidence does not settle the run: ${z.prettifyError(given.error)}`,
      );
    const { request: named, records } = given.data;
    const keys = records.flatMap(({ key }) => (key === null ? [] : [key]));
    if (new Set(keys).size < keys.length)
      return yield* refuse(
        `one key names one action, and these repeat: ${JSON.stringify(keys)}`,
      );
    const wanted = canonical(program.input, input);
    if (
      named.runId !== runId ||
      named.program !== program.name ||
      !isDeepStrictEqual(recorded(program.input, named.input), wanted)
    )
      return yield* refuse(
        `the evidence is for ${JSON.stringify(named)}, not ${JSON.stringify({ runId, program: program.name, input: wanted })}`,
      );
    // `keys` is not the host's own form, so the host goes on refusing this log.
    const request = { ...named, input: wanted, keys: "handed over" };

    // 1. Run the program on the records alone. It stops at the first call they
    // do not answer with exactly one record.
    const left = records.map((r) => ({ key: r.key, ...parsed(r) }));
    const used: ReturnType<typeof parsed>[] = [];
    const replay: Call = (tool, raw) =>
      Effect.suspend(() => {
        const asked = canonical(contracts[tool].input, raw);
        const fits = left.filter(
          (r) => r.tool === tool && isDeepStrictEqual(r.input, asked),
        );
        const [found] = fits;
        if (found === undefined || fits.length > 1) return Effect.interrupt;
        left.splice(left.indexOf(found), 1);
        const { key: _, ...record } = found;
        used.push(record);
        return replyOf(tool, record.exit);
      });
    const replayed = yield* program
      .steps(program.input.parse(input), replay)
      .pipe(
        Effect.match({
          onSuccess: (value) => settled(program, { _tag: "ok", value }),
          onFailure: (error) => settled(program, { _tag: "err", error }),
        }),
        Effect.exit,
      );
    if (End.isFailure(replayed) && Cause.hasDies(replayed.cause))
      return yield* Effect.failCause(replayed.cause);
    // `null` when the program still has a call to make.
    const ended = End.isSuccess(replayed) ? replayed.value : null;
    if (left.length > 0)
      return yield* refuse(
        `these records are not one for each call of "${program.name}": ${JSON.stringify(left)}`,
      );
    // A call still to make needs a key of its own. The number at a key's end is
    // the call's, if the host would form that key for it.
    const partOf = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1));
    const taken = keys.find(
      (key) =>
        partOf(key) > used.length && key === keyOf(runId, 1, partOf(key)),
    );
    if (ended === null && taken !== undefined)
      return yield* refuse(
        `key ${taken} names an action already, and a call still to make would be sent under it`,
      );

    // 2. Read the old shape. Whatever a start, a State or a Cmd says of its
    // request must be this one, as run 1: the old run and the new must agree on
    // which call is which.
    const same = (raw: Fields) => {
      for (const held of [raw, (raw.request ?? {}) as Fields])
        for (const [field, want] of Object.entries({ run: 1, ...request })) {
          if (!(field in held)) continue;
          const has =
            field === "input"
              ? recorded(program.input, held.input)
              : held[field];
          if (!isDeepStrictEqual(has, want))
            throw new Refused(
              `the log holds ${field} ${JSON.stringify(has)}, not ${JSON.stringify(want)}`,
            );
        }
      return request;
    };
    // An old answer may lack its input. A new one never does, and needs no record.
    const answered = (a: Fields) => {
      if ("input" in a) return a;
      const record = used[Number(a.part) - 1];
      if (!record)
        throw new Refused(`the receiver has no record of part ${a.part}`);
      return { ...a, input: record.input };
    };
    const store = eventSourcedStore(journal, {
      ...schemas,
      ...snapshot,
      state: z
        .preprocess((raw) => {
          const s = raw as Fields & { answers?: Fields[] };
          if (s._tag === "idle") return s;
          return { ...s, request: same(s), answers: s.answers?.map(answered) };
        }, schemas.state)
        .transform((s) => {
          if (s._tag === "idle") return s;
          if (s._tag === "done")
            return { ...s, exit: settled(program, s.exit) };
          const answers = s.answers.map((a) => ({ ...a, ...parsed(a) }));
          return { ...s, answers };
        }),
      message: z
        .preprocess((raw) => {
          const m = raw as Fields;
          if (m._tag === "answered") return answered(m);
          return m._tag === "start" ? { ...m, request: same(m) } : m;
        }, schemas.message)
        .transform((m) => {
          if (m._tag === "answered") return { ...m, ...parsed(m) };
          return m._tag === "finished"
            ? { ...m, exit: settled(program, m.exit) }
            : m;
        }),
      command: z.preprocess((raw) => {
        same(raw as Fields);
        return raw;
      }, schemas.command),
    });

    // Then hold the whole log against the evidence.
    const log = yield* load(runId, () => store.readLog());
    const [birth] = log.records.map(({ record }) => record);
    const msgs = log.records.flatMap(({ record }) =>
      record._tag === "message" ? [record.msg] : [],
    );
    if (
      birth?._tag !== "birth" ||
      birth.state._tag !== "idle" ||
      msgs.filter((m) => m._tag === "start").length !== 1
    )
      return yield* refuse(
        `the log does not hold one run of "${runId}" from its beginning`,
      );
    const saved = msgs.filter((m) => m._tag === "answered");
    for (const [i, { _tag, part, ...answer }] of saved.entries())
      if (part !== i + 1 || !isDeepStrictEqual(answer, used[i]))
        return yield* refuse(
          `the log and the receiver differ on part ${part}: ${JSON.stringify(answer)}, ${JSON.stringify(used[i])}`,
        );
    for (const m of msgs)
      if (m._tag === "finished" && !isDeepStrictEqual(m.exit, ended))
        return yield* refuse(
          `the log ended in ${JSON.stringify(m.exit)}, and the records in ${JSON.stringify(ended)}`,
        );
    // The messages now agree. Each checkpoint tea decoded must be what they add
    // up to. tea skips one it cannot decode, and never reads the State that
    // 0.40.1 kept beside every step (ADR 0049), so neither can mislead a run.
    const added = logUpdates(host, { ...log, snapshot: null, checkpoints: [] });
    if (!isDeepStrictEqual(logUpdates(host, log), added))
      return yield* refuse("a checkpoint says what the messages do not");

    // 3. Nothing is written until here. The host numbers each call and gives the
    // number in its key. A call with a record gets that reply and is not sent.
    const send =
      <T extends Tool>(tool: T) =>
      (input: Tools[T]["input"], key: string) => {
        const record = used[partOf(key) - 1];
        if (record === undefined) return outside[tool](input, key);
        const asked = canonical(contracts[tool].input, input);
        return record.tool === tool && isDeepStrictEqual(record.input, asked)
          ? replyOf(tool, record.exit)
          : refuse(`${key} asks for what its record does not hold`);
      };
    const { result } = yield* openLog(program, request, store, {
      reserve: send("reserve"),
      charge: send("charge"),
    });
    return yield* result;
  }).pipe(Effect.scoped);
```

Check both files. The import of a `.mts` file needs one option more than before:

```sh
npx tsc --noEmit --strict --allowImportingTsExtensions --target ES2022 --module NodeNext --moduleResolution NodeNext saved-answers.mts hand-over.mts
```

`handOver` checks before it writes, and stops when anything is left to guess:

- **Evidence for another run**, or that names no run, or does not say whether a
  key was sent.
- **A record no call asks for**, two that fit one call, or one key on two actions.
- **An answer on the log the receiver does not confirm**, or a different outcome.
- **An end the records do not add up to**, such as `declined` for a charge the
  receiver took, or another receipt.
- **A log of anything but one run, from its beginning.** It starts idle, holds one
  start, and every State and Cmd says run 1 and, where it names a request, this
  one. A second run on the same log is refused.
- **A checkpoint** that differs from what the messages add up to. Only the
  checkpoints tea can decode are compared. It skips any other, and never reads the
  State 0.40.1 kept beside every step
  ([ADR 0049](https://github.com/kamp-us/tea/blob/main/.decisions/0049-a-log-store-keeps-messages-and-the-state-only-where-they-cannot-rebuild-it.md)),
  so neither is evidence and neither can change what runs.
- **A key taken.** The program still has a call to make, and a record shows
  another action under a key that call would use.
- **A field no one recorded.** A default in today's schema, such as a price, does
  not fill it.

Then stop too. Keep the log and the copy as they are, and settle that run by hand
with whoever runs the receiver. Do not start it again under a new run id: that
sends new keys.

Evidence that does not say `complete: true` is refused before the log is read.
That is all the code can do. It cannot tell a false `true` from a real one, and on
a false one it charges again. Nor can it tell when a log that names no run is
handed over with another run's evidence that happens to fit. If you cannot vouch
for both, stop.

If it passes, each call with a record gets the recorded outcome and is not sent.
A later call goes out under your new key. The log stays marked, so the host goes
on refusing it. Keep the result `handOver` returns, and archive the log.

To run it again, ask the receiver again first. The new records hold what the last
attempt sent. Evidence from before it no longer matches a log that saved more.

It reads one old shape: this example's Msgs, State and Cmd as a 0.40.1 host wrote
them, one run to a journal, with the request, the program or an answer's input
perhaps missing. If yours differ, fit the three schemas in it and keep the checks.

**Until step 4 you can go back** by restoring the copy and starting the old host.

**After step 4 you cannot.** Once the new host may have written a record or
reached a service, the copy is out of date: an old host started from it would ask
for work that is already done. Do not count on 0.40.1 to refuse the newer log.
It did refuse this example's logs once this version had finished them, with
`Durable log payload rejected by schema`. No other log was tried. If something
goes wrong:

1. Keep the old host stopped, and stop the new one.
2. Keep both the copy and the current log. Delete and overwrite neither.
3. Compare the current log with the receiver's records, action by action. An
   action with a record and no saved answer was done, and its save was lost.
4. Fix the new code and go on from the current log, never from the copy.
