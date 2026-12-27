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
/** The Model on the log, once it is shown to belong to `wanted`. Writes nothing. */
const modelOf = (store: LoggedStore<Model, Msg, RunProgram>, wanted: Request) =>
  Effect.gen(function* () {
    const model = yield* Effect.promise(() =>
      logState(host, store).catch((cause) => {
        throw new Error(
          `refused: the log does not prove what it ran. Reconcile "${wanted.runId}" with the receiver's records before you open it`,
          { cause },
        );
      }),
    );
    if (model === null || model._tag === "idle") return null;
    if (!isDeepStrictEqual(model.request, wanted))
      return yield* refuse(
        `the log holds ${JSON.stringify(model.request)}, not ${JSON.stringify(wanted)}`,
      );
    return model;
  });
```

`wanted` is the run's id, the program's name and its input, each input as its
schema reads it. Then the handler:

```ts
/** The host's one handler: run `program`, saving each answer as it comes. */
export const programCell =
  <In, Out, Err>(
    program: Program<In, Out, Err>,
    store: LoggedStore<Model, Msg, RunProgram>,
    outside: Outside,
    request: Request,
  ) =>
  (cmd: RunProgram, ctx: unknown) =>
    Effect.gen(function* () {
      const answers = Cmd.answers<Msg>(ctx);
      if (answers === undefined)
        return yield* refuse("run_program needs a logged run");

      // Every answer an earlier attempt saved is applied before a delivery is
      // handed out again, so this Model has them all.
      const model = yield* modelOf(store, request);
      // `finished` is applied and only its confirmation was lost.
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
            return saved.exit._tag === "ok"
              ? contract.ok.parse(saved.exit.value)
              : yield* Effect.fail(contract.err.parse(saved.exit.error));
          }
          const act = outside[tool](
            contract.input.parse(input),
            `${request.runId}/${cmd.run}/${part}`,
          );
          const save = (exit: Exit) =>
            answers.save({ _tag: "answered", part, tool, input, exit }, part);
          return yield* act.pipe(
            Effect.map((value) => contract.ok.parse(value)),
            Effect.tap((value) => save({ _tag: "ok", value })),
            Effect.tapError((error) => save({ _tag: "err", error })),
          );
        });

      const finished = (exit: Exit): Msg => ({ _tag: "finished", exit });
      const end = yield* program
        .steps(program.input.parse(request.input), call)
        .pipe(
          Effect.match({
            onSuccess: (value) => finished({ _tag: "ok", value }),
            onFailure: (error) => finished({ _tag: "err", error }),
          }),
        );
      if (parts < model.answers.length)
        return yield* refuse(
          `the program ended after ${parts} of ${model.answers.length} saved parts`,
        );
      return end;
    });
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

A refusal is a defect, so the delivery is not confirmed and stays owed. Deploy
the program that wrote the log and the next open finishes it. Opening may first
apply an answer that was logged and not yet applied. That adds a record, and
changes none.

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
| The request, each part's tool and input, the run number, the schemas | your host. tea stores them as part of your Msg and reads none of them |
| An outside action happens once | the receiver, with your key |

The last row is the gap no log can close. If the process dies after `charge`
acts and before `save` lands, the log holds nothing and the next attempt asks
again. The example sends the same key, `runId/run/part`, on every attempt. Its
`receiver()` keeps what was asked and its reply under that key, failures too. It
repeats the reply for the same question and refuses the key for any other. A
service that keeps no such record acts twice.

## 5. Open the 0.40.1 log

tea reads a log written by `@demlik/tea` 0.40.1 as it is, with nothing to
convert. Whether your host may carry on with it depends on what your old Msgs
recorded:

- **They hold the request, and each answer's tool and input.** The log opens and
  carries on from where it stopped.
- **They do not.** The log cannot prove which questions it answered, and the
  example refuses it with `the log does not prove what it ran`. Nothing acts and
  nothing is written. Do not fill the gap from today's program, and do not start
  the work again under a new run id: that sends new keys, and the receiver acts
  again. Look up each key in the receiver's own records. If they show what was
  asked, supply it in the store's schemas, as in
  [Read a logged run whose shape changed](./migrate-a-saved-state.md#5-read-a-logged-run-whose-shape-changed).
  If they do not, settle that run by hand.

For each run:

1. Stop the 0.40.1 host and make sure it cannot start again. A plain journal has
   one writer.
2. Copy the journal, and keep the copy.
3. Check the log with `logState`, which writes nothing.
4. Open it with the new host. This is the point of no return.

**Until step 4 you can go back** by restoring the copy and starting the old host.

**After step 4 you cannot.** Once the new host may have written a record or
reached a service, the copy is out of date: an old host started from it would ask
for work that is already done. The newer log is no help to it either, since
0.40.1 refuses one this version has written to, with
`Durable log payload rejected by schema`. If something goes wrong then:

1. Keep the old host stopped, and stop the new one.
2. Keep both the copy and the current log. Delete and overwrite neither.
3. Compare the current log with the receiver's records, key by key. An action
   with a record and no saved answer was done, and its save was lost.
4. Fix the new host and open the current log with it. The same keys get the
   recorded replies.
