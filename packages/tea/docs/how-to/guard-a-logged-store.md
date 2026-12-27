# Guard every operation of a logged store

Use this when your host must run its own check around everything a logged run does to its
store: that this process still holds a lease, that a transaction is open, that a lost
reply is retried. Pass `guard` to
[`eventSourcedStore`](../reference/persistence.md#eventSourcedStore) instead of wrapping
the store it returns. You need a logged run first: see
[Make a machine durable](./make-durable.md).

## 1. Write the guard

A [`LogGuard`](../reference/persistence.md#LogGuard) is given one store operation. Check
what you own, then call it and return its result:

```ts
/** Your lease: who may drive this run now. tea never reads it. */
export interface Lease {
  holder(): Promise<string>;
}

export class LeaseLost extends Error {}

export const heldBy =
  (lease: Lease, me: string): LogGuard =>
  async (operation) => {
    const holder = await lease.holder();
    if (holder !== me) throw new LeaseLost(`${holder} drives this run now`);
    return operation();
  };
```

## 2. Pass it beside the fence

```ts
export function openDownload(dir: string, lease: Lease, me: string) {
  const store: LoggedStore<State, Msg, never> = eventSourcedStore(
    fileJournal(dir, { fenced: true }),
    { ...schemas, fenced: true, guard: heldBy(lease, me) },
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

The guard decides who should drive the run. The fence still decides who may write: a
lease can move between your check and the append, and the fenced append then refuses the
older writer with `StoreConflictError`. Keep both.

## What the guard covers

It runs once for each operation, whatever answers it:

- a read from memory, such as `Cmd.answers(ctx).kept(1)` in a warm Effect cell;
- a read of the journal: a boot, `readLog()` and `logState(machine, store)`;
- a write, and `checkpoint()`;
- a save the log already keeps: an answer part saved again, or a caller `id` sent again.
  The owner's repeat shares the first save, and does not wait for it to fold. A host that
  lost the lease is refused.

`load()` and `save()` always refuse on a log store, so they are not guarded.

An error the guard throws before it calls `operation` does no storage work. A direct
store call rejects with that same error, and the engine's error carries it as its
`cause`. A refused write ends the activation's writes, as any failed write does: stop the
run and boot again when you own it.

One store's operations run one at a time, so a lock that cannot be taken twice is safe.
Do not call the store from its own guard: it would wait for itself. The guard may call
`operation` again after it fails, to retry a write that landed but whose reply was lost;
the store reads the log again and does not write the message twice. Check that you still own the run before each retry: a
`StoreConflictError` can mean another host took it over, and the retry reads the new head
and would write over that host's fence. Once the guard has
settled, `operation` refuses, and an operation still running holds the next one back.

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
its checks never run for them. A store you write yourself has no view and always takes
the slow path; it is correct, and costs a full read each time.
