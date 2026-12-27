# Import once with a saved answer

On the Effect engine with a log store, save an import's result as the delivery's
answer part 1 and read it before importing again. If the process then ends before
the log confirms the work, the next wake skips the import. [`Cmd.answers`](../reference/effect.md#Cmd) reads and
saves the parts:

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
beside this page in the installed package. Use the release that ships this page, and
Node 22.18 or later. Node does not strip types inside `node_modules`, so copy the
program out. The `.mts` name makes it an ES module in any project, with no change to
your `package.json`:

```sh
npm install @kampus/tea effect@4.2.0 zod@4.5.4
tea=node_modules/@kampus/tea
cp "$tea/docs/how-to/import-once-with-a-saved-answer.ts" import-once.mts
node import-once.mts
```

It uses a stub notebook and temporary journal files, prints what it measured and
ends with `import-once: all checks passed`.

## Ask State when part 1 is missing

A missing part 1 does not permit an import. The log store holds a window of
messages, and a checkpoint can drop an answer whose delivery is still owed: one
more message applied after it is enough when every step takes a checkpoint.

- **On a live step,** `update` has just issued this Cmd from State, and nobody has
  run it before. Import without reading history.
- **On a wake,** import only if State still waits for this very delivery.

`open` sets `waking`. It is true until `ready` resolves, which is after all the work
the log owed has run:

```ts
/** Open the log and settle what it still owes, then take new Msgs. */
const open = (
  log: Log,
  onError: (error: unknown) => void,
  on = machine,
  cellsOf = cells,
) =>
  Effect.gen(function* () {
    // An older checkpoint can have dropped an unsupported id already. Only the
    // whole log shows it, so read that before any delivery runs. Delete this
    // once every log you keep has opened with it.
    yield* Effect.tryPromise({
      try: () => log.readLog(),
      catch: (cause) => new StoreFailed({ operation: "load", cause }),
    });
    let waking = true;
    const booting = yield* run(on, {
      store: log,
      interpret: cellsOf(log, () => waking),
      onError,
    });
    const runtime = yield* booting.ready;
    waking = false;
    return runtime;
  });

/** Send a Msg the log can hold. The store refuses any other and ends the run. */
const send = (runtime: Effect.Success<ReturnType<typeof open>>, msg: Msg) =>
  Effect.gen(function* () {
    const read = message.safeParse(msg);
    if (!read.success)
      return yield* Effect.fail({
        _tag: "UnsupportedMsg",
        cause: read.error,
      } as const);
    return yield* runtime.dispatch(msg);
  });
```

`awaited` asks State:

```ts
/** Whether the import still waits for this very delivery. Reads the journal. */
const awaited = (log: Log, { importId }: Command, ctx: unknown) =>
  Effect.tryPromise({
    try: async () => {
      const s = await logState(machine, log);
      if (statusOf(s, importId) !== "pending") return false;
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

`readLog` reads the whole journal. It runs only on a wake: once in `open`, and again
in `awaited` while the import is still pending.

A saved answer says the log holds the result, not that the machine applied it.
After recovery, read the import from State.

## Keep old logs working

Issue the new behavior as its own Cmd. An older log can still owe an
`import_notes`, whose ordinary answer has no part number, so `kept(1)` never finds
it. Its cell always asks `awaited`.

## Refuse an import id State cannot hold

Zod's `z.record` drops the key `__proto__` without an error. A checkpoint would then
lose that import, and a repeated request would import it again. The schemas refuse
that one id, and `send` refuses it before the log and the notebook see it:

```ts
/** The one key `z.record` drops from State without an error. */
const unsupportedId = "__proto__";
const importId = z.string().refine((id) => id !== unsupportedId, {
  error: `an import cannot be named ${unsupportedId}`,
});
const state = z.object({
  title: z.string(),
  imports: z
    .custom<object>(
      (raw) =>
        typeof raw === "object" &&
        raw !== null &&
        !Object.hasOwn(raw, unsupportedId),
    )
    .pipe(z.record(importId, importState)),
});
```

Every other id keeps its exact name, including `constructor` and `toString`. Read
State and the notebook's sources with `Object.hasOwn`, so an inherited property is
never taken for an import or for a note's text.

### Recover an older log that used the id

`open` reads the whole log first, because a checkpoint can already have dropped the
import. A log that ever held the id fails with `StoreFailed`, before any delivery
runs, and nothing is written. To recover it:

1. Stop the host and keep a copy of the journal.
2. Look in the notebook for the notes this import made. The notebook decides: the log
   can lack an import that was made.
3. Open that log with `repairedLog`. Give it an id the log does not use, and the outcome
   you found: `imported` with those notes, or `rejected` if there are none.
4. If it was `rejected`, request the import again under the new id.

```ts
/**
 * Read one damaged log's unsupported import as `id`, with the outcome you found
 * in the notebook. Nothing stored is rewritten.
 */
const repairedLog = (
  journal: Journal,
  snapshotEvery: number,
  id: string,
  outcome: Import,
) => {
  type Fields = Record<string, unknown>;
  const rename = (raw: unknown) =>
    (raw as Fields | null)?.importId === unsupportedId
      ? { ...(raw as Fields), importId: id }
      : raw;
  return eventSourcedStore(journal, {
    state: {
      safeParse: (raw) => {
        const { imports, ...rest } = raw as { imports: Fields };
        const kept = Object.entries(imports).filter(
          ([key]) => key !== unsupportedId,
        );
        return state.safeParse({
          ...rest,
          imports: { [id]: outcome, ...Object.fromEntries(kept) },
        });
      },
    },
    message: { safeParse: (raw) => message.safeParse(rename(raw)) },
    command: { safeParse: (raw) => command.safeParse(rename(raw)) },
    snapshotEvery,
  });
};
```

Keep opening that log this way for as long as you keep it, as with any
[changed record shape](./migrate-a-saved-state.md#5-read-a-logged-run-whose-shape-changed).
If the notebook holds the notes more than once, choose which to keep and remove the
others there.

## When a wake cannot read the journal

- **Opening the log fails:** `open` fails with `StoreFailed` whose `operation` is
  `"load"`. Nothing was written.
- **A read inside the cell fails:** the log is already open, so `open` fails with the
  cell's own error, here `StateUnread`.

Either way the notebook is not called and the import stays owed. If the journal could
not be read, open it again to recover. If it holds the refused id, repair it as above.

## What the program checks

It changes the source notes after the first import, reopens a copy of the journal,
and counts the notebook's calls and the note ids it gave out. It does so with a
checkpoint on every step and with a replay of more than 40 messages. Every recovery
ends with one applied result: notes 7 and 8, the text from that import, and no other ids.
A refused import that is corrected takes two calls, one of them the refusal.

A control that trusts part 1 alone also ends with a State that looks right, but the
notebook has given out notes 9 and 10 as well.

It also damages logs as an older host would, checks that each is refused with its
bytes unchanged, and repairs them.
