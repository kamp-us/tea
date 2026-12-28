# Import once with a saved answer

On the Effect engine with a log store, save an import's result as the delivery's
answer part 1, and declare that a restart never sends the import again. If the process
then ends before the log confirms the work, the next wake does not import a second time.
[`Cmd.answers`](../reference/effect.md#Cmd) reads and saves the parts, and
[`recover`](./make-durable.md#8-say-what-a-restart-may-do-with-unanswered-work) declares it:

```ts
type Importer = (
  cmd: Command,
  ctx?: unknown,
) => Effect.Effect<Msg | undefined, never, Notebook>;

/** Import, and put the notes on the log as answer part 1. */
const importOnce: Importer = (cmd, ctx) =>
  Effect.gen(function* () {
    const answers = yield* answersOf(ctx);
    // `hold` never calls this again. The check is for the day the notebook
    // keeps each request, and you declare a `receipt` instead.
    if ((yield* answers.kept(1)) !== undefined) return undefined;
    const result = yield* importNow(cmd);
    // A refusal is an ordinary answer: part 1 only ever holds the notes.
    if (result._tag !== "notes_imported") return result;
    yield* answers.save(result, 1);
    return undefined;
  });

/** As the older host did: import, and return an ordinary answer. */
const importAnswered: Importer = (cmd) => importNow(cmd);

/** The notebook keeps no request, so a second one makes the notes again. */
const neverAgain = {
  _tag: "hold",
  key: (cmd: Command) => cmd.importId,
  check: "look in the notebook for this import's notes, then settle it",
} as const;

const cells = {
  import_notes: recover(importAnswered, neverAgain),
  import_notes_once: recover(importOnce, neverAgain),
};
```

**The limit:** if the process ends before the log keeps part 1, nobody can tell from the
log whether the notebook made the notes. The import stays owed, `onError` hears of it on
every open, and [a person settles it](#settle-an-import-nobody-answered). To have a wake
settle it instead, the notebook has to keep each request with its sources and first
result, and refuse the same request with other sources. Then declare a `receipt`.

**Before you open a log an older host wrote,**
[audit it](#audit-an-older-log-before-opening-it).

## Run it

The whole program is [`import-once-with-a-saved-answer.ts`](../../examples/import-once-with-a-saved-answer.ts),
in the installed package beside this page. Run a copy in a scratch folder, because Node
does not strip types inside `node_modules`. With Node 22.18 or later, start in the
project that has `@kampus/tea` installed:

```sh
version=$(node -p "require('./node_modules/@kampus/tea/package.json').version")
cd "$(mktemp -d)" && npm init -y
npm install "@kampus/tea@$version" effect@4.2.0 zod@4.6.6
tea=node_modules/@kampus/tea
cp "$tea/examples/import-once-with-a-saved-answer.ts" import-once.mts
node import-once.mts
```

Without an installed copy, set `version` to the exact release you are reading about. It
must ship the program. The run uses a stub notebook and temporary journal files, prints what it measured and
ends with `import-once: all checks passed`.

## Close what the log already answers

`hold` hands no owed import out again, so an import that only lost its confirmation stays
owed too. `open` closes that one. Once `ready` resolves, and `idle` after it, every answer
on the log is in State. For each delivery that the wake left owed, `open` asks whether
State still waits for it:

```ts
/** Open the log and close what it already answers, then take new Msgs. */
const open = (
  log: Log,
  onError: (error: unknown) => void,
  on = machine,
  interpret = cells,
) =>
  Effect.gen(function* () {
    // What the wake found owed. None of it has been sent again.
    const held: UnresolvedDeliveryNotice[] = [];
    let waking = true;
    const booting = yield* run(on, {
      store: log,
      interpret,
      onError: (error) => {
        if (waking && error instanceof UnresolvedDeliveryNotice)
          held.push(error);
        else onError(error);
      },
    });
    const runtime = yield* booting.ready;
    waking = false;
    // Once every answer on the log is in State, State can say which of these
    // only lost their confirmation. The others are for a person.
    if (held.length > 0) yield* runtime.idle();
    for (const notice of held)
      if (yield* awaited(log, notice.key, notice.delivery)) onError(notice);
      else
        yield* Effect.tryPromise({
          try: () => log.confirmEffect(notice.delivery),
          catch: (cause) => ({ _tag: "Unconfirmed", cause }) as const,
        });
    return runtime;
  });

/** Send a Msg the log can hold. The store refuses any other and ends the run. */
const send = (runtime: Effect.Success<ReturnType<typeof open>>, msg: Msg) =>
  Effect.gen(function* () {
    const read = current.message.safeParse(msg);
    if (!read.success)
      return yield* Effect.fail({
        _tag: "UnsupportedMsg",
        cause: read.error,
      } as const);
    return yield* runtime.dispatch(msg);
  });
```

`awaited` asks State. It reads the whole journal, so it runs only for what a wake left owed:

```ts
/** Whether the import still waits for this very delivery. Reads the journal. */
const awaited = (log: Log, importId: string | undefined, delivery: number) =>
  Effect.tryPromise({
    try: async () => {
      const s = await logState(machine, log);
      if (importId === undefined) return true;
      if (statusOf(s, importId) !== "pending") return false;
      // A refused request and its correction can both be owed. The newest counts.
      const owed = logLedger(await log.readLog()).surviving();
      const newest = owed.filter((o) => o.effect.importId === importId).at(-1);
      return newest?.id === delivery;
    },
    catch: unread,
  });
```

Checking only that State has no notes yet is not enough. A request can be refused
and corrected before the refusal is confirmed. Both deliveries are then owed while
State is pending, and only the newest one is still awaited.

**A request that was logged and not yet applied is different.** It owed nothing when the
process ended, so nobody sent its import. The wake applies it, and imports once.

**A pending import is not an edit queue.** Until its answer arrives, a new request for
the same `importId` is ignored, even with other `sources`, and it is not kept for later.
Send changed sources only once State says `rejected`.

After recovery, read the import from State. A saved answer says the log holds the
result, not that the machine applied it.

An older log can still owe an `import_notes`, whose ordinary answer has no part number.
Keep that Cmd's cell, and declare the same `hold` there.

## Settle an import nobody answered

When State still waits, `onError` gets an `UnresolvedDeliveryNotice`. Its `key` is the
`importId`, and its `nextCheck` says to look in the notebook. Make sure the old process has
stopped and nothing it sent is still on its way. Then `send` what you found:

- **The notebook has the notes:** `notes_imported`, with those notes.
- **It never got the request, or refused it:** `import_rejected`, with a `source`. Request the
  import again afterwards.
- **You cannot tell:** leave it owed.

State then waits for the delivery no longer, and the next `open` closes it.

## Refuse an import id State cannot hold

Zod's `z.record` drops the key `__proto__` without an error, so a checkpoint would lose
that import. The schemas refuse that one id, and `send` refuses it before the log and
the notebook see it:

```ts
/** The one key `z.record` drops from State without an error. */
const unsupportedId = "__proto__";

/** Everything a log holds, with each import id read by `importId`. */
const schemas = (importId: z.ZodString) => {
  const request = { importId, sources: z.array(z.string()) };
  return {
    state: z.object({
      title: z.string(),
      imports: z
        .custom<object>(
          (raw) =>
            typeof raw === "object" &&
            raw !== null &&
            Object.keys(raw).every((id) => importId.safeParse(id).success),
        )
        .pipe(z.record(importId, importState)),
    }),
    message: z.discriminatedUnion("_tag", [
      z.object({ _tag: z.literal("import_requested"), ...request }),
      z.object({
        _tag: z.literal("notes_imported"),
        importId,
        notes: z.array(note),
      }),
      z.object({
        _tag: z.literal("import_rejected"),
        importId,
        source: z.string(),
      }),
      z.object({ _tag: z.literal("titled"), title: z.string() }),
    ]),
    command: z.discriminatedUnion("_tag", [
      // Older logs can still owe this one. Nothing issues it any more.
      z.object({ _tag: z.literal("import_notes"), ...request }),
      z.object({ _tag: z.literal("import_notes_once"), ...request }),
    ]),
  };
};
const current = schemas(
  z.string().refine((id) => id !== unsupportedId, {
    error: `an import cannot be named ${unsupportedId}`,
  }),
);
/** What an older host wrote: the same records, with any string as an id. */
const older = schemas(z.string());
```

Every other id keeps its exact name, including `constructor` and `toString`. Read
State and the notebook's sources with `Object.hasOwn`, so an inherited property is
never taken for an import or for a note's text.

## When a wake cannot read the journal

- **Opening the log fails:** `open` fails with `StoreFailed` whose `operation` is
  `"load"`. Nothing was written.
- **A read in `awaited` fails:** the log is already open, so `open` fails with
  `StateUnread`.

Either way the notebook is not called and the import stays owed. Open the same
journal again to recover.

## Audit an older log before opening it

Do this once for each log written by a host whose schemas took any id. `open` cannot do
it for you: once a checkpoint has dropped `__proto__`, the log opens as if that import
was never requested.

1. Stop the older host, and keep its journal as it is.
2. Run `askedIn(olderLog(journal, snapshotEvery))`. It reads every record through the
   same schemas, with any string as an id. A record or checkpoint it cannot read fails
   it with `StateUnread`, whose `cause` is the original error: do not open that log.
3. If the answer does not hold `__proto__`, open the log as usual. You are done. If it
   does, never open that log with the new host.
4. Run `carriedFrom` on the same old log. It returns that log's own State, with its title
   and its settled imports, and without `__proto__`. Keep every field as it is, and
   change only `imports`.
5. Look up `__proto__`, and each id that is `pending` or missing there, in the notebook.
   Use `imported` with the notes the notebook made, or `rejected` only if the notebook
   shows that it refused the request or never got it. Give `__proto__` a new id.
6. Call `startFresh` with that State and an empty log, then open the fresh log as usual.
   Request a `rejected` import again there.

**If `carriedFrom` fails with `Unapplied`,** the older host logged messages it never
applied, such as a late title change. `waiting` lists each one with its `id`. Decide what
each does, call `carriedFrom` again with those ids, and make your changes to the State it
returns. It never applies or drops one for you.

**If you cannot tell how an import ended, stop at step 5.** Finding no notes does not
show that it was refused: the request may still be on its way. If the notebook holds the
notes twice, leave both there until their owner says which ones the import stands for.

These failures come before the first write, so nothing was created:

- `Unsettled`: `ids` names each import that is missing or `pending`. Settle those first.
- `RenameConflict`: choose an id the older log never asked for.
- `TargetNotEmpty`: the journal already holds a log, perhaps from your last attempt.
  Inspect it as below.
- `StateUnread`: the new journal could not be read. `cause` says why.

**`StoreFailed` is different:** the log may exist, because a write can land and lose its
acknowledgement. Do not start another journal. Stop the process, then read the same one
with `logState(machine, openLog(journal, snapshotEvery))`, which writes nothing:

- **`null`:** no log was created. Call `startFresh` on this journal again.
- **The State you gave:** the log was created. Open it as usual.
- **Anything else, or the read fails:** stop, and keep the journal until you know what
  wrote it.

```ts
/** Reads a log an older host wrote, through the same schemas. */
const olderLog = (journal: Journal, snapshotEvery: number): Log =>
  eventSourcedStore(journal, {
    ...older,
    // A log store skips a checkpoint its schema refuses. A throw stops the read.
    state: {
      safeParse: (raw) => ({ success: true, data: older.state.parse(raw) }),
    },
    snapshotEvery,
  });

/** The whole log, every record checked, or a `StateUnread` with the cause. */
const historyOf = (log: Log) =>
  Effect.tryPromise({ try: () => log.readLog(), catch: unread });

/** Every import id the whole log was asked for. This only reads. */
const askedIn = (log: Log) =>
  historyOf(log).pipe(
    Effect.map(
      ({ records }) =>
        new Set(
          records.flatMap(({ record }) =>
            record._tag === "message" && record.msg._tag === "import_requested"
              ? [record.msg.importId]
              : [],
          ),
        ),
    ),
  );

/**
 * The older log's own State to carry over, without the unsupported id. It only
 * reads, and fails while a logged Msg was never applied, until its id is in
 * `decided`: you have chosen what that Msg does to the State. The older host
 * must stay stopped, so that an id you decided on cannot come back.
 */
const carriedFrom = (log: Log, decided: ReadonlySet<string> = new Set()) =>
  Effect.gen(function* () {
    const { records } = yield* historyOf(log);
    // In log order: an id can come back after its first message was settled.
    const pending = new Map<string, Msg>();
    for (const { record } of records)
      if (record._tag === "message") pending.set(record.id, record.msg);
      else if (record._tag === "applied" || record._tag === "receipt")
        pending.delete(record.sourceId);
    const waiting = [...pending]
      .filter(([id]) => !decided.has(id))
      .map(([id, msg]) => ({ id, msg }));
    if (waiting.length > 0)
      return yield* Effect.fail({
        _tag: "Unapplied",
        waiting,
        message: "decide what each of these messages does to the State",
      } as const);
    const held = yield* Effect.tryPromise({
      try: () => logState(machine, log),
      catch: unread,
    });
    const { imports, ...rest } = held ?? { title: "", imports: {} };
    const kept = Object.entries(imports).filter(([id]) => id !== unsupportedId);
    return { ...rest, imports: Object.fromEntries(kept) } satisfies State;
  });

/**
 * Start an empty log from the State you checked against the notebook, with the
 * unsupported id as `renamed`. Its own refusals write nothing. A `StoreFailed`
 * leaves open whether the log was created: inspect it before anything else.
 */
const startFresh = (
  log: Log,
  onError: (error: unknown) => void,
  asked: ReadonlySet<string>,
  renamed: string,
  checked: State,
) =>
  Effect.gen(function* () {
    if (
      renamed === unsupportedId ||
      asked.has(renamed) ||
      Object.hasOwn(checked.imports, unsupportedId)
    )
      return yield* Effect.fail({
        _tag: "RenameConflict",
        renamed,
        message: `give ${unsupportedId} an id the older log never asked for`,
      } as const);
    const ids = [...asked].map((id) => (id === unsupportedId ? renamed : id));
    const unsettled = [
      ...new Set([...ids, ...Object.keys(checked.imports)]),
    ].filter((id) => {
      const status = statusOf(checked, id);
      return status !== "imported" && status !== "rejected";
    });
    if (unsettled.length > 0)
      return yield* Effect.fail({
        _tag: "Unsettled",
        ids: unsettled,
        message: "find out how each of these imports ended, then start again",
      } as const);
    if ((yield* historyOf(log)).records.length > 0)
      return yield* Effect.fail({
        _tag: "TargetNotEmpty",
        message: "this journal already holds a log: inspect it first",
      } as const);
    const first = notebookMachine("import_notes_once", checked);
    const runtime = yield* open(log, onError, first);
    yield* runtime.stop();
  });
```
