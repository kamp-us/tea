# Import once with a saved answer

On the Effect engine with a log store, save an import's result as the delivery's
answer part 1 and read it before importing again. If the process then ends before
the log confirms the work, the next wake skips the import:

```ts
import_notes_once: (cmd: Command, ctx?: unknown) =>
  Effect.gen(function* () {
    const answers = yield* answersOf(ctx);
    if ((yield* answers.kept(1)) !== undefined) return;
    // A missing part is no permission to import. A live step has just issued
    // this Cmd from State; on a wake, ask whether State still waits for it.
    if (waking() && !(yield* awaited(log, cmd, ctx))) return;
    const result = yield* importNow(cmd);
    // A refusal is an ordinary answer: part 1 only ever holds the notes.
    if (result._tag !== "notes_imported") return result;
    yield* answers.save(result, 1);
  }),
```

**The limit:** if the process ends after the notebook imports and before the log
keeps part 1, the next wake imports again. Closing that gap needs the notebook to
recognize a repeated request, for example by `importId`
([Effects are at-least-once](../explanation/durability-model.md#effects-are-at-least-once)).

## Run it

The whole program is [`import-once-with-a-saved-answer.ts`](./import-once-with-a-saved-answer.ts),
beside this page in the installed package. Node does not strip types inside
`node_modules`, so copy it out. In a project folder, with Node 22 (tested on 22.24):

```sh
npm install @kampus/tea effect@4.2.0 zod@4.5.4
tea=node_modules/@kampus/tea
cp "$tea/docs/how-to/import-once-with-a-saved-answer.ts" .
node --experimental-strip-types import-once-with-a-saved-answer.ts
```

It uses a stub notebook and temporary journal files, prints what it measured and
ends with `import-once: all checks passed`.

## Ask State when part 1 is missing

A missing part 1 does not permit an import. The log store holds a window of
messages, and a checkpoint can drop an answer whose delivery is still owed: one
more message applied after it is enough when every step takes a checkpoint.

- **On a live step,** `update` has just issued this Cmd from State, and nobody has
  run it before. Import without reading history.
- **On a wake,** import only if State still waits for this very delivery. `waking` is
  true until `ready` resolves, which is after all the work the log owed has run.

```ts
/** Whether the import still waits for this very delivery. Reads the journal. */
const awaited = (log: Log, { importId }: Command, ctx: unknown) =>
  Effect.tryPromise({
    try: async () => {
      const s = await logState(machine, log);
      if (s?.imports[importId]?.status !== "pending") return false;
      // A refused request and its correction can both be owed. The newest counts.
      const owed = logLedger(await log.readLog()).surviving();
      const newest = owed.filter((o) => o.effect.importId === importId).at(-1);
      return newest?.id === deliveryIdOf(ctx);
    },
    catch: (cause) => ({ _tag: "StateUnread", cause }) as const,
  });
```

Checking only that State has no notes yet is not enough. A request can be refused
and corrected before the refusal is confirmed. The wake then hands out both
deliveries, and State does not have the first one's notes when the second runs.

`readLog` reads the whole journal. It runs only on a wake, and only while the import
is still pending.

A saved answer says the log holds the result, not that the machine applied it.
After recovery, read the import from State.

## Keep old logs working

Issue the new behavior as its own Cmd. An older log can still owe an
`import_notes`, whose ordinary answer has no part number, so `kept(1)` never finds
it. Its cell always asks `awaited`.

## When a wake cannot read the journal

- **Opening the log fails:** `ready` fails with `StoreFailed` whose `operation` is
  `"load"`. Nothing was written.
- **A read inside the cell fails:** the log is already open, so `ready` fails with the
  cell's own error, here `StateUnread`.

Either way the notebook is not called and the import stays owed. Open the same
journal again to recover.

## What the program checks

It changes the source notes after the first import, reopens a copy of the journal,
and counts the notebook's calls and the note ids it gave out. It does so with a
checkpoint on every step and with a replay of more than 40 messages. Every recovery
ends with one applied result: notes 7 and 8, their original text, and no other ids.
A refused import that is corrected takes two calls, one of them the refusal.

A control that trusts part 1 alone also ends with a State that looks right, but the
notebook has given out notes 9 and 10 as well.
