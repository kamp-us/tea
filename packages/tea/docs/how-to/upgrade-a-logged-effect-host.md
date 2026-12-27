# Upgrade a logged Effect host

You run a machine on `@kampus/tea/effect` over an `eventSourcedStore`, written
for `@demlik/tea` 0.40.1, and its handler does more than one outside operation.
This page moves it to `@kampus/tea` without repeating an operation the log
already answered.

The host here runs a program of two operations. Two programs with different
inputs use it, each run on a log of its own.

## 1. Run the example

It ships in the package, and Node does not run TypeScript from inside
`node_modules`, so copy it out. The `.mts` name makes it an ES module whatever
your `package.json` says. You need Node 22.18 or later.

```sh
npm install --save-exact @kampus/tea effect@4.2.0 zod@4.5.4
npm install --save-exact --save-dev typescript@5.7.3 @types/node@22.20.1
tea=node_modules/@kampus/tea
cp "$tea/examples/saved-answers-effect.ts" saved-answers.mts
npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext saved-answers.mts
node saved-answers.mts
```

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

So keep each answer in the Model, and look in both:

```ts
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
```

It checks everything before it acts:

- **No log:** `Cmd.answers` is `undefined`, and the run is refused.
- **A Model with a missing or repeated part:** refused.
- **A saved answer from another tool:** refused. The program changed since the
  answer was saved, so its position no longer means the same operation. The host
  compares the tool's name only. It does not notice a changed input.
- **A saved answer, success or failure:** returned as the program's own typed
  value, checked against the tool's schema.
- **An input the tool's schema rejects:** never sent.

A refusal is a defect, so the delivery stays owed. Deploy the right program and
the next open finishes it.

The program calls its operations one after the other, because their order gives
each its part. It never sees `ctx`, a delivery id or a key.

## 4. Know which guarantees are tea's

| | Who keeps it |
| --- | --- |
| After `save` succeeds, the answer is on the log | tea |
| A delivery not yet confirmed is handed out again when the log opens | tea |
| Part 1 of one delivery is never part 1 of another | tea |
| Saving a part that `kept` still finds writes nothing | tea |
| `tool`, the run number, the order of the parts, their schemas | your host. tea stores them as part of your Msg and reads none of them |
| An outside action happens once | the receiver, with your key |

The last row is the gap no log can close. If the process dies after `charge`
acts and before `save` lands, the log holds nothing and the next attempt asks
again. The example sends the same key, `runId/run/part`, on every attempt, and
its `receiver()` records its reply under that key, failures too. A service that
keeps no such record acts twice.

## 5. Open the 0.40.1 log

There is nothing to convert. A log written by `@demlik/tea` 0.40.1, whose Msgs
and Model your schemas still accept, opens as it is and carries on from where it
stopped. If your shapes changed as well, see
[Read a logged run whose shape changed](./migrate-a-saved-state.md#5-read-a-logged-run-whose-shape-changed).

**The move is one way for each log.** Once this version has written to a log,
0.40.1 refuses it with `Durable log payload rejected by schema`. So, for each
run:

1. Stop the 0.40.1 host. A plain journal has one writer.
2. Copy the journal, and keep the copy.
3. Read the Model with `logState`, which writes nothing, and check it.
4. Open the log with the new host.

Going back means going back to the copy. It does not hold the answers saved
since, so 0.40.1 asks for those operations again, and only a receiver that
records keys will not repeat them.
