# Guard every operation of a logged store

Use this when your host must run its own check around everything a logged run does to its
store: that this process still holds a lease, that a transaction is open, that a lost
reply is retried. Pass `guard` to
[`eventSourcedStore`](../reference/persistence.md#eventSourcedStore) instead of wrapping
the store it returns. You need a logged run first: see
[Make a machine durable](./make-durable.md).

## 1. Write the guard

A [`LogGuard`](../reference/persistence.md#LogGuard) is given one store operation. Check
what you own, call it, check again, and return its result:

```ts
/** Your lease: the one activation that may drive this run now. tea never reads it. */
export interface Lease {
  /** Make `token` the holder, in place of any other. */
  take(token: string): Promise<void>;
  holder(): Promise<string>;
}

export class LeaseLost extends Error {}

/** `token` names one activation and is never used again. */
export const heldBy = (lease: Lease, token: string): LogGuard => {
  const check = async () => {
    const holder = await lease.holder();
    if (holder !== token) throw new LeaseLost(`${holder} drives this run now`);
  };
  return async (operation) => {
    await check();
    const result = await operation();
    await check(); // the lease may have moved while the operation ran
    return result;
  };
};
```

**The token names one activation, and is never used again.** Do not use a user, a process
name or a worker's label. If worker A loses the run to B and later takes it back under the
same label, A's first activation holds that label too. The guard cannot tell the two
apart, and the old activation's `kept` reads and repeated saves are answered from its old
memory.

**The second check is for authority that can change while an operation runs.** Its refusal
keeps a result read under a lost lease from being returned. It cannot undo a write: an
append that landed stays in the log, and the run's next owner applies it. Leave the check
out only if the lease cannot move during an operation.

## 2. Take the lease with a new token, and keep the fence

```ts
/** One activation: it takes the lease under a token of its own, then opens its own store. */
export async function openDownload(dir: string, lease: Lease) {
  const token = crypto.randomUUID();
  await lease.take(token);
  const store: LoggedStore<State, Msg, never> = eventSourcedStore(
    fileJournal(dir, { fenced: true }),
    { ...schemas, fenced: true, guard: heldBy(lease, token) },
  );
  return {
    boot: () =>
      run(downloader, {
        store,
        onError: (error, { phase }) => console.error(phase, error),
      }).ready,
    /** The State the log stands for now, read from the journal and guarded too. */
    inspect: () => logState(downloader, store),
  };
}
```

Keep `fenced: true`; the guard and the fence see different things. The fence compares the
journal's head at an append, so it refuses a writer when another host has written, with
`StoreConflictError`. It does not notice a lease that changed hands with nothing written
yet, and it does not see a read from memory at all. The guard sees the lease, and a lease
can still move between your check and the append.

## What the guard covers

It runs once for each operation, whatever answers it:

- a read from memory, such as `Cmd.answers(ctx).kept(1)` in a warm Effect cell;
- a read of the journal: a boot, `readLog()`, `logState(machine, store)`, `logOwed(store)`,
  `logStepCount(store)` and `logBirth(store)`;
- each part of a `logSteps` read: finding its start, each page, and a check before each step
  already in memory. Nothing is held while you use a step;
- a write, and `checkpoint()`;
- a save the log already keeps: an answer part saved again, or a caller `id` sent again.
  The owner's repeat shares the first save and writes nothing. A host that lost the lease
  is refused.

The two kinds of repeat wait for different things. `answers.save(msg, part)` waits until
the log keeps the answer, and a repeat waits for the guard too; neither waits for the
answer to fold, so a cell can save a part again while its own Cmd still runs.
`dispatch(msg, { id })` waits until the message has folded and its Cmds have run, so a
repeat waits for that first fold. If that is over, a repeat with `settle: "once"` returns
after the guard's check, whatever other Cmd is running.

The engine reads once more just before it hands a Cmd to its cell: is this Cmd still owed?
If the guard refuses that read, the State is already committed, the cell has not run, and
the Cmd stays owed. The dispatch fails with your error, and later inputs go on. Dispatch
the same `id` again once you hold the lease, and the engine runs what never started, and
only that. It offers that work as a wake would: a Cmd whose def has a `loggedCmd` is
restored from the State the run holds by then, and one that State no longer asks for is
confirmed and never run. If a write has failed by the time the repeat's turn comes, or fails
while it still has a Cmd to start, the repeat rejects with that write's error and the rest
stays owed for the next time the run is opened. An input sent without an `id` cannot be
repeated, so its Cmd waits for that too. A repeat never runs a cell that has already started, even one that
failed.

`load()` and `save()` always refuse on a log store, so they are not guarded.

An error the guard throws before it calls `operation` does no storage work. A direct
store call rejects with that same error, and the engine's error carries it as its
`cause`. A refused write ends the activation's writes, as any failed write does: stop the
run, and to drive it again open a new store under a new token. A refused repeat or a
refused read wrote nothing, so it fails alone: if your check refused because the lease
service was briefly away, the owner's later writes go on. That holds for a repeat of
anything in the log's repeat window, saved before a restart or after it. A cell that sends
answers without a `part` is the exception inside its own run: their ids follow send order,
so after a refused one it can send no more that way, and its Cmd stays owed.

One store's operations run one at a time, so a lock that cannot be taken twice is safe.
Do not call the guarded store from its own guard, not even to read: it would wait for
itself.

## Retry inside the guard

The guard may call `operation` again after it fails, for a write whose reply was lost. If
the append landed, the store finds it and does not write it twice; if it never landed, the
store writes it.

**Read the lease again before each retry.** The store finds a lost append by its bytes, and
they do not say who wrote them. A host that wakes and folds the same pending message writes
the same bytes you were about to, so only your lease can tell its commit from yours.

`StoreConflictError` is final: another writer moved the log, whatever it wrote. Every retry
in that guard call is refused with the same error, and nothing is taken over.

Do not call `operation` again after it succeeds, as a transaction helper does when it
rolls back and starts over. The store refuses, and the whole operation fails even if your
guard returns the first result, because that result may describe a write you undid. To
undo a write, throw: the store then reads the journal again before it answers anything
from it. Once the guard has settled, `operation` refuses, and an operation still running
holds the next one back.

## The slow path: wrapping the store

The engine reads owed work from a view the store holds in memory. A new object that lists
the store's methods does not carry that view, so the engine calls `readLog()` instead,
the whole log each time: once for every owed Cmd before it is handed out, once for every
`kept` read, and more for answers from outside. The cost of an input grows with the log.
Measured on `memoryJournal`, one Cmd and one `kept` read per input, by
[the comparison program](https://github.com/kamp-us/tea/blob/main/packages/tea/examples/guarded-log-effect.ts):

| Inputs | Store | Reads from the start, warm inputs | Entries read, warm inputs |
| --- | --- | --- | --- |
| 32 | plain, or with `guard` | 0 | 0 |
| 32 | a list of methods | 128 | 5,152 |
| 128 | plain, or with `guard` | 0 | 0 |
| 128 | a list of methods | 512 | 82,048 |

A wrapper that spreads the store (`{ ...store, appendMessage }`) keeps the view and its
speed, but reads the view answers from memory call none of the methods it replaced, so
its checks never run for them.

Both wrappers miss one more. The engine remembers each save it made in this activation and
answers a repeat from there, so a repeated `answers.save` or caller `id` calls no method of
either wrapper.

A store you write yourself has no view and always takes the slow path; it is correct, and
costs a full read each time.

Such a store must answer a repeated `appendMessage` with the position the log holds the
message at. When it answers `appended: false`, the engine reads nothing: a message whose
[`entry.seq`](../reference/tea.md#LogAppend) is after the last one this run consumed is still
to be applied, and any other is a settled repeat.

| The repeated message | `entry.seq` |
| --- | --- |
| still pending, as after an append that landed and lost its reply | the exact position of its first admission |
| applied, and still kept by the store | the exact position of its first admission |
| settled, and dropped from the store | `0` |

`0` for a pending message, or the position of anything else, makes the engine skip a message
it has not applied, or apply one twice.
