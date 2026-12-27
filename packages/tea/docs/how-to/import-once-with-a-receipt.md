# Import once with a numbered receipt

A handler imports two notes into a notebook, and the process ends before the
log records that the work is finished. The next wake hands the same
[Cmd](../glossary.md#cmd) out again. This guide makes that second run skip the
import, on the Effect engine, with a log store and one writer.

It uses [`Cmd.answers`](../reference/effect.md#Cmd): `save(msg, 1)` keeps a result
on the log as this delivery's part 1, and `kept(1)` reads it back.

The code is `examples/import-receipt.ts`, which also runs every case in the
table below against real journal files.

## 1. Give the new import its own Cmd

A log written before this change can still owe an `import_notes`, whose result
was an ordinary answer. Keep that Cmd readable and issue a new one,
`import_notes_once`, from now on:

```ts
import { defineMachine, logLedger, logState, logUpdates } from "@kampus/tea";
import { Cmd, run } from "@kampus/tea/effect";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { Context, Effect, Result } from "effect";
import { z } from "zod";

const note = z.object({ id: z.number(), text: z.string() });
const importState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("rejected"), source: z.string() }),
  z.object({ status: z.literal("imported"), notes: z.array(note) }),
]);
const state = z.object({
  title: z.string(),
  imports: z.record(z.string(), importState),
});
const request = { importId: z.string(), sources: z.array(z.string()) };
const message = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("import_requested"), ...request }),
  z.object({
    _tag: z.literal("notes_imported"),
    importId: z.string(),
    notes: z.array(note),
  }),
  z.object({
    _tag: z.literal("import_rejected"),
    importId: z.string(),
    source: z.string(),
  }),
  z.object({ _tag: z.literal("titled"), title: z.string() }),
]);
const command = z.discriminatedUnion("_tag", [
  // Older logs can still owe this one. Nothing issues it any more.
  z.object({ _tag: z.literal("import_notes"), ...request }),
  z.object({ _tag: z.literal("import_notes_once"), ...request }),
]);

type Note = z.infer<typeof note>;
type State = z.infer<typeof state>;
type Msg = z.infer<typeof message>;
type Command = z.infer<typeof command>;
type Import = z.infer<typeof importState>;

const put = (s: State, importId: string, next: Import): State => ({
  ...s,
  imports: { ...s.imports, [importId]: next },
});

/** The notebook's machine, issuing `importTag` for each requested import. */
const notebookMachine = (importTag: Command["_tag"]) =>
  defineMachine({
    types: { model: {} as State, msg: {} as Msg, cmd: {} as Command },
    init: (loaded) => [loaded ?? { title: "", imports: {} }, []],
    update: {
      import_requested: (s, { importId, sources }) => {
        const status = s.imports[importId]?.status;
        // Only a new import or a rejected one starts work.
        return status === "pending" || status === "imported"
          ? [s, []]
          : [
              put(s, importId, { status: "pending" }),
              [{ _tag: importTag, importId, sources }],
            ];
      },
      // The first result stands.
      notes_imported: (s, { importId, notes }) => [
        s.imports[importId]?.status === "imported"
          ? s
          : put(s, importId, { status: "imported", notes }),
        [],
      ],
      import_rejected: (s, { importId, source }) => [
        s.imports[importId]?.status === "imported"
          ? s
          : put(s, importId, { status: "rejected", source }),
        [],
      ],
      titled: (s, { title }) => [{ ...s, title }, []],
    },
  });

const machine = notebookMachine("import_notes_once");
```

State is the one place that says whether an import completed. `notes_imported`
keeps the first result, so a repeated one changes nothing.

## 2. Check the receipt, and on a wake check State

```ts
class Notebook extends Context.Service<
  Notebook,
  {
    readonly importNotes: (
      sources: readonly string[],
    ) => Effect.Effect<
      Note[],
      { readonly _tag: "blank"; readonly source: string }
    >;
  }
>()("Notebook") {}

const openLog = (journal: Journal, snapshotEvery: number) =>
  eventSourcedStore(journal, { state, message, command, snapshotEvery });
type Log = ReturnType<typeof openLog>;

/** Whether the State the log stands for holds this import. Reads the journal. */
const inState = (log: Log, importId: string) =>
  Effect.promise(() => logState(machine, log)).pipe(
    Effect.map((s) => s?.imports[importId]?.status === "imported"),
  );

/** Import now: the Msg that says how it went. */
const importNow = ({ importId, sources }: Command) =>
  Effect.gen(function* () {
    const notebook = yield* Notebook;
    return yield* notebook.importNotes(sources);
  }).pipe(
    Effect.match({
      onSuccess: (notes): Msg => ({ _tag: "notes_imported", importId, notes }),
      onFailure: ({ source }): Msg => ({
        _tag: "import_rejected",
        importId,
        source,
      }),
    }),
  );

const answersOf = (ctx: unknown) => {
  const answers = Cmd.answers<Msg>(ctx);
  return answers === undefined
    ? Effect.die(new Error("importing needs a log store"))
    : Effect.succeed(answers);
};

/** `waking` is true until the run is ready: work handed out before then is a repeat. */
const cells = (log: Log, waking: () => boolean) => ({
  // As it always was: look in State, import, return an ordinary answer.
  import_notes: (cmd: Command) =>
    Effect.gen(function* () {
      if (yield* inState(log, cmd.importId)) return;
      return yield* importNow(cmd);
    }),
  import_notes_once: (cmd: Command, ctx?: unknown) =>
    Effect.gen(function* () {
      const answers = yield* answersOf(ctx);
      if ((yield* answers.kept(1)) !== undefined) return;
      // No receipt is no permission to import: a checkpoint can drop one. A live
      // step has just issued this Cmd from State. A wake must ask State itself.
      if (waking() && (yield* inState(log, cmd.importId))) return;
      const result = yield* importNow(cmd);
      // A rejection is not a receipt: leave part 1 empty.
      if (result._tag !== "notes_imported") return result;
      yield* answers.save(result, 1);
    }),
});

/** Open the log and settle what it still owes, then take new Msgs. */
const open = (
  log: Log,
  onError: (error: unknown) => void,
  on = machine,
  cellsOf = cells,
) =>
  Effect.gen(function* () {
    let waking = true;
    const interpret = cellsOf(log, () => waking);
    const booting = yield* run(on, { store: log, interpret, onError });
    const runtime = yield* booting.ready;
    waking = false;
    return runtime;
  });
```

- **Part 1 is there:** the log holds the result, so do not import. This needs no
  further journal read.
- **Part 1 is missing on a wake:** this alone does not permit an import. The cell
  reads this import from the recovered State, and imports only if State does not
  have it.
- **Part 1 is missing on a live step:** `update` has just read State and issued this
  Cmd, and nobody has run it before. The cell imports without reading history.
  `ready` resolves only after a wake has run all the work the log owed, so
  `waking` is still true for every repeat.
- **The import is rejected:** return an ordinary answer and leave part 1 empty,
  so a corrected import can run.
- **The old Cmd:** `import_notes` still looks in State. Its answers have no part
  number, so `kept(1)` never finds them.

A receipt says the log holds the result. It does not say the machine applied it.
After recovery, read the import from State.

## 3. See when a receipt goes missing

The log store holds a window of messages, not the whole history. With a
checkpoint on every step and one message admitted after the receipt, the log
ends like this:

```text
4 message notes_imported                 part 1 is saved
5 message titled                         admitted behind it; the process ends
--- wake ---
6 applied notes_imported +checkpoint     part 1 can still be read
7 applied titled +checkpoint             part 1 is dropped from the window
  the import is handed out again         kept(1) is undefined, State has the notes
8 confirmed
```

If nothing was admitted after the receipt, step 7 does not happen and part 1 is
always there on the wake. That holds for a single writer that sends nothing until
the import's dispatch settles. A host that cannot promise it needs the State check.

This control has no State check:

```ts
/** Broken on purpose: it takes a missing part 1 as permission to import. */
const receiptOnly = (cmd: Command, ctx?: unknown) =>
  Effect.gen(function* () {
    const answers = yield* answersOf(ctx);
    if ((yield* answers.kept(1)) !== undefined) return;
    yield* answers.save(yield* importNow(cmd), 1);
  });
```

The example loses the acknowledgement, changes both source notes, and reopens a
copy of the journal. Every case ends with one applied result: notes 7 and 8 with
their original text. Only the count of calls the notebook got shows the repeat.
Each pair is a checkpoint on every step, then a replay of more than 40 messages:

| Case | Import attempts | Reads, first import | Reads, wake |
| --- | --- | --- | --- |
| Old Cmd, State lookup | 1, 1 | 2, 4 | 4, 8 |
| New Cmd | 1, 1 | 0, 0 | 3, 4 |
| New Cmd, a message behind the receipt | 1, 1 | 0, 0 | 4, 4 |
| Control, nothing behind the receipt | 1, 1 | 0, 0 | 3, 4 |
| Control, a message behind the receipt | **2**, 1 | 0, 0 | 2, 4 |
| Control on an old Cmd | **2**, **2** | 2, 4 | 2, 4 |

A rejected import takes two attempts, one refused and one corrected. If the wake
cannot read its journal, `ready` fails with `StoreFailed` whose `operation` is
`"load"`. The notebook is not called, the import stays owed, and opening the
same journal again recovers the original notes.

## What this does not cover

If the process ends after the notebook imports and before the log keeps part 1,
nothing on the log says so, and the next wake imports again. Closing that gap
needs the notebook to recognize a repeated request, for example by `importId`.
See [Effects are at-least-once](../explanation/durability-model.md#effects-are-at-least-once).
