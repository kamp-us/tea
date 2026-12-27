# Import once with a saved answer

On the Effect engine with a log store, save an import's result as the delivery's
answer part 1, and read it before importing again. If the process then ends before
the log confirms the work, the next wake skips the import.
[`Cmd.answers`](../reference/effect.md#Cmd) reads and saves the parts:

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

**Before you open a log an older host wrote,**
[audit it](#audit-an-older-log-before-opening-it).

## Run it

The whole program is [`import-once-with-a-saved-answer.ts`](../../examples/import-once-with-a-saved-answer.ts),
in the installed package from the release that ships this page. Node does not strip
types inside `node_modules`, so copy it out. The `.mts` name makes it an ES module in
any project. With Node 22.18 or later:

```sh
npm install @kampus/tea effect@4.2.0 zod@4.5.4
tea=node_modules/@kampus/tea
cp "$tea/examples/import-once-with-a-saved-answer.ts" import-once.mts
node import-once.mts
```

It uses a stub notebook and temporary journal files, prints what it measured and
ends with `import-once: all checks passed`.

## Ask State when part 1 is missing

A missing part 1 does not permit an import. A checkpoint can drop an answer whose
delivery is still owed: one more message applied after it is enough when every step
takes a checkpoint.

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

`awaited` asks State. It reads the whole journal, so it runs only on a wake, for work
the log still owes:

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

After recovery, read the import from State. A saved answer says the log holds the
result, not that the machine applied it.

An older log can still owe an `import_notes`, whose ordinary answer has no part number.
Keep that Cmd's cell, and always ask `awaited` there.

## Refuse an import id State cannot hold

Zod's `z.record` drops the key `__proto__` without an error, so a checkpoint would lose
that import. The schemas refuse that one id, and `send` refuses it before the log and
the notebook see it:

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

## When a wake cannot read the journal

- **Opening the log fails:** `open` fails with `StoreFailed` whose `operation` is
  `"load"`. Nothing was written.
- **A read inside the cell fails:** the log is already open, so `open` fails with the
  cell's own error, here `StateUnread`.

Either way the notebook is not called and the import stays owed. Open the same
journal again to recover.

## Audit an older log before opening it

Do this once for each log written by a host whose schemas took any id. `open` cannot do
it for you: once a checkpoint has dropped `__proto__`, the log opens as if that import
was never requested.

1. Stop the older host, and keep its journal as it is.
2. Call `askedIn(olderLog(journal, snapshotEvery))`. If the answer does not hold
   `__proto__`, open the log as usual. You are done.
3. If it does, never open that log with the new host. Look up every id it lists in the
   notebook. The log can lack an import that was made, so the notebook decides.
4. Write down a State with each import as `imported`, with the notes the notebook
   holds, or `rejected` if it holds none. If it holds them twice, keep one set and
   remove the other there. Give `__proto__` a new id.
5. Call `startFresh` with an empty log and that State. It refuses while any import the
   old log was asked for is missing or `pending`: if you cannot tell whether one was
   made, stop there.
6. Open the fresh log as usual from then on. Request a `rejected` import again there.

```ts
/** Reads a log an older host wrote, whatever ids it holds. */
const olderLog = (journal: Journal, snapshotEvery: number): Log =>
  eventSourcedStore(journal, {
    state: z.object({
      title: z.string(),
      imports: z.record(z.string(), importState),
    }),
    message: { safeParse: (data) => ({ success: true, data: data as Msg }) },
    command: {
      safeParse: (data) => ({ success: true, data: data as Command }),
    },
    snapshotEvery,
  });

/** Every import id the whole log was asked for. This only reads. */
const askedIn = async (log: Log) => {
  const { records } = await log.readLog();
  return new Set(
    records.flatMap(({ record }) =>
      record._tag === "message" && record.msg._tag === "import_requested"
        ? [record.msg.importId]
        : [],
    ),
  );
};

/**
 * Start an empty log from the State you checked against the notebook, with the
 * unsupported id as `renamed`. It refuses while any import is unsettled.
 */
const startFresh = (
  log: Log,
  onError: (error: unknown) => void,
  asked: ReadonlySet<string>,
  renamed: string,
  checked: State,
) =>
  Effect.gen(function* () {
    const ids = [...asked].map((id) => (id === unsupportedId ? renamed : id));
    const unsettled = [...ids, ...Object.keys(checked.imports)].filter((id) => {
      const status = statusOf(checked, id);
      return status !== "imported" && status !== "rejected";
    });
    const { records } = yield* Effect.promise(() => log.readLog());
    if (unsettled.length > 0 || asked.has(renamed) || records.length > 0)
      return yield* Effect.fail({ _tag: "NotReady", unsettled } as const);
    const first = notebookMachine("import_notes_once", checked);
    const runtime = yield* open(log, onError, first);
    yield* runtime.stop();
  });
```
