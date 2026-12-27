# Import once with a numbered receipt

On the Effect engine with a log store, save an import's result as the delivery's
part 1 and read it before importing again. If the process then ends before the log
confirms the work, the next wake skips the import:

```ts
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
```

**The limit:** if the process ends after the notebook imports and before the log
keeps part 1, the next wake imports again. Closing that gap needs the notebook to
recognize a repeated request, for example by `importId`
([Effects are at-least-once](../explanation/durability-model.md#effects-are-at-least-once)).

## Run the example

The whole program is
[`import-receipt.ts`](https://github.com/kamp-us/tea/blob/main/packages/tea/examples/import-receipt.ts)
on GitHub; the npm package does not contain it. In an empty folder, with Node 22
(tested on 22.24):

```sh
npm install @kampus/tea effect@4.2.0 zod@4.5.4
curl -fsSLO https://raw.githubusercontent.com/kamp-us/tea/main/packages/tea/examples/import-receipt.ts
node --experimental-strip-types import-receipt.ts
```

It uses a stub notebook and temporary journal files, prints the counts below and
ends with `import-receipt: all checks passed`.

## Decide when to import

State is the one place that says whether an import completed. A receipt says the
log holds the result, not that the machine applied it, so read the import from
State after recovery.

- **Part 1 is there:** do not import.
- **Part 1 is missing on a wake:** this alone does not permit an import. Look for
  this import in the recovered State first (`inState` uses
  [`logState`](../reference/tea.md#logState)).
- **Part 1 is missing on a live step:** `update` has just issued this Cmd from
  State, and nobody has run it before. Import without reading history.
- **The import is rejected:** leave part 1 empty, so a corrected one can run.

`ready` resolves only after a wake has run all the work the log owed, so it marks
the end of `waking`:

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
    const interpret = cellsOf(log, () => waking);
    const booting = yield* run(on, { store: log, interpret, onError });
    const runtime = yield* booting.ready;
    waking = false;
    return runtime;
  });
```

Give the new behavior its own Cmd. An older log can still owe an `import_notes`,
whose ordinary answer has no part number, so `kept(1)` never finds it. That Cmd
keeps the State lookup it always had.

## Why part 1 can be missing

The log store holds a window of messages. With a checkpoint on every step, one
message admitted behind the receipt is enough to drop it:

```text
4 message notes_imported                 part 1 is saved
5 message titled                         admitted behind it; the process ends
--- wake ---
6 applied notes_imported +checkpoint     part 1 can still be read
7 applied titled +checkpoint             part 1 is dropped
  the import is handed out again         kept(1) is undefined, State has the notes
8 confirmed
```

Part 1 alone is enough only for a single writer that sends nothing until the
import's dispatch settles. This control relies on it everywhere:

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
copy of the journal. Every case ends with one applied result, notes 7 and 8 with
their original text, so only the import attempts show a repeat. Each pair is a
checkpoint on every step, then a replay of more than 40 messages:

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
`"load"`. The notebook is not called, the import stays owed, and opening the same
journal again recovers the original notes.
