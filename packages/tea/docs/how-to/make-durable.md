# Make a machine durable and crash-recoverable

Choose the storage seam your database already supports:

- **It can append a batch atomically and read records in order:** write a
  [`Journal`](../reference/persistence.md#Journal) and pass it to
  [`eventSourcedStore`](../reference/persistence.md#eventSourcedStore). This gives
  `run` a crash-safe log; owed work survives a restart, which
  settles it as each cell [declares](#8-say-what-a-restart-may-do-with-unanswered-work).
  A plain journal requires one active writer per stream. For competing writers,
  supply a `FencedJournal` and `{ fenced: true }` to `eventSourcedStore`.
  On a Durable Object you write none: `doJournal(ctx.storage)` from
  `@kampus/tea/do` keeps the log in the object's own SQLite storage.
  An object that ran on the removed `doEventSourcedStore` has its run moved once
  with `convertDoLog`: see [step 7](#7-move-a-durable-object-off-the-old-log).
  Steps [5](#5-end-each-call-and-return-the-next-alarm) and
  [6](#6-hand-long-work-to-an-external-owner) show the logged path across calls, and
  step [9](#9-retire-a-save-the-log-already-answers) recovers a write cut off around its reply.
- **It only keeps the latest State:** give `run` a persistent `Store`. This
  saves the Model before running commands and loads it on the next boot, with
  no event log. Keep pending work in the Model so a resume handler can
  reconstruct it. Steps 1–4 below demonstrate this snapshot path.

The machine saved here is the download from
[Build and replay your first machine](../tutorial/build-your-first-machine.md).
The blocks in steps 1–7 are one file, in order, and this is its top
(steps 8 and 9 are files of their own):

```ts
import { defineMachine } from "@kampus/tea";

export type State =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "downloading";
      readonly received: number;
      readonly total: number;
    }
  | { readonly _tag: "done"; readonly total: number };

export type Msg =
  | { readonly _tag: "start"; readonly total: number }
  | { readonly _tag: "chunk"; readonly size: number };

/** A download that counts the bytes it has received until it has them all. */
export const downloader = defineMachine({
  types: { model: {} as State, msg: {} as Msg },
  init: (loaded) => [loaded ?? { _tag: "idle" }, []],
  update: {
    idle: {
      start: (_s, m) => [
        { _tag: "downloading", received: 0, total: m.total },
        [],
      ],
    },
    downloading: {
      chunk: (s, m) => {
        const received = s.received + m.size;
        return received >= s.total
          ? [{ _tag: "done", total: s.total }, []]
          : [{ ...s, received }, []];
      },
    },
    done: {},
  },
});
```

## 1. Implement the `Store` seam

A `Store<S>` loads an `unknown` value, saves the Model, and uses `migrate`
to validate loaded data. Return `null` for no saved state and `refuse(reason)`
for unreadable data. Step 4 reuses this `parse` function with a file store:

```ts
import { type Migrated, refuse, type Store } from "@kampus/tea";

/** Recognize a saved State, boot fresh on nothing, refuse anything else. */
function parse(raw: unknown): Migrated<State> {
  if (raw === null) return null;
  return typeof raw === "object" && "_tag" in raw
    ? (raw as State)
    : refuse("not a saved State");
}

function memStore(box: { snapshot: string | null }): Store<State> {
  return {
    load: () => Promise.resolve(box.snapshot),
    save: (state) => {
      box.snapshot = JSON.stringify(state);
      return Promise.resolve();
    },
    migrate: (raw) => parse(typeof raw === "string" ? JSON.parse(raw) : raw),
  };
}
```

A refusal, or a `load` or `migrate` that throws, stops the run: `ready` rejects
with a `StoreRefusedError` and nothing is written, so the saved bytes are never
overwritten by a fresh boot. To show a "couldn't restore" view instead, see
[Show a "couldn't restore" view](./restore-or-refuse.md).

The in-memory box demonstrates serialization within one process. Use
`fileStore` in step 4 or Cloudflare's `doStore` for storage that survives a
process restart; see [a logged run](../explanation/durability-model.md#a-logged-run)
for how a store with a log recovers instead.

## 2. Boot with the Store, and let it persist

```ts
import { run } from "@kampus/tea/promise";

const box = { snapshot: null as string | null };

const a = await run(downloader, { store: memStore(box) }).ready;
await a.dispatch({ _tag: "start", total: 3 });
await a.dispatch({ _tag: "chunk", size: 1 }); // _tag is now "downloading"
await a.stop(); // box.snapshot now holds the persisted Model
```

Each dispatch has saved its state through the Store. With persistent backing,
those successful writes survive the host stopping.

## 3. Resume from a fresh runtime

A brand-new `run` pointed at the same storage boots straight back to where the
old one stopped. `init(loaded)` receives the migrated Model and returns it
unchanged:

```ts
const b = await run(downloader, { store: memStore(box) }).ready;

const resumed = b.getState(); // _tag "downloading", received 1: where A stopped
```

Runtime B loads the saved count; it does not replay the earlier chunk messages.

### Resume pending commands

This downloader counts incoming messages, so it waits for the next chunk after
restore. For a machine waiting on an API call, keep the request id and arguments
in its Model and return the needed Cmds from `init(loaded, ctx)`. Return a State
that marks that work in flight too, so a fast Sub's Msg cannot request it again.
The engine saves that State, opens its Subs, then runs the init Cmds; no host
latch or resume dispatch is needed.

Use [`bootResume`](../reference/do.md#bootResume) only when the host deliberately
needs to supply a Msg after `ready`. Subscriptions are already open then, so it
cannot put resume ahead of their Msgs. `agent.run` still handles its agent boot
message automatically. Do not also dispatch that message for work init resumes.
Handlers must tolerate a repeated attempt if their previous result was not
saved; see [the repeated-effect window](../explanation/durability-model.md#effects-are-at-least-once).

### Wake without running init's Cmds

A host that sleeps and wakes on its next Msg boots on every wake, so `init`'s
Cmds run on every wake. When the host already knows this start is a wake, pass
`boot: "restored"` beside the store. A loaded State still folds through `init`,
but `init`'s Cmds are not run, and nothing is written until a transition
commits, as long as `init` returns the loaded State itself. If `init` returns a
different State, that State is saved at boot and still runs no Cmds. `stop()`
skips its save only while the State is the one the store is known to hold, and a
refused save makes that unknown, because the store may have written before it
failed. With nothing saved, `init(null)` runs
and its Cmds run, because that start is a birth.

A machine whose `init` marks work in flight and relies on its Cmds to finish it
must not use the option: the host that passes it says those Cmds already ran. A
store with a durable log needs no option, because a wake on a log never calls
`init`. The rule is recorded in
[ADR 0039](https://github.com/kamp-us/tea/blob/main/.decisions/0039-a-request-is-run-with-an-opt-in-restored-boot.md).

## 4. Refuse a second writer, if two processes can reach the storage

A plain `Store` does not refuse anything. Two runtimes pointed at one file both
drive the run to done and every effect fires twice — a retried job, a second
pod, the CLI started twice. When that is reachable, ask the store to fence:

```ts
import type { OnError } from "@kampus/tea";
import { fileStore } from "@kampus/tea/node";

// A fenced run must be given a sink, or it does not compile.
const onError: OnError = (error, { phase }) => {
  console.error(`download run, ${phase}:`, error);
};

const file = process.env.DOWNLOAD_FILE ?? "download.json";
const first = await run(downloader, {
  store: fileStore(file, parse, { fenced: true }),
  onError,
}).ready;
```

The store now carries a version. `run` reads it at boot and compare-and-swaps on
every save. **The newer starter takes the fence, and the older live writer is
the one refused** — at its next save, not at the newer one's boot:

```ts
// Process B starts while A is still running. B reads the CURRENT version at
// boot, so B's own boot save swaps cleanly and B runs.
const second = await run(downloader, {
  store: fileStore(file, parse, { fenced: true }),
  onError,
}).ready; // resolves — B now holds the fence
```

Process A is still holding the version it read before B moved it on, so A's
next save is the one that throws `StoreConflictError`. The guard therefore
belongs around every dispatch, not only around boot: a conflict can surface at
any save, and by then this process has already fired the effects it got to.
Catch it and stop dispatching — another worker owns this run now.

```ts
import { StoreConflictError } from "@kampus/tea";

let takenOver = false;
try {
  await first.dispatch({ _tag: "start", total: 3 }); // A's next save
} catch (err) {
  if (!(err instanceof StoreConflictError)) throw err;
  takenOver = true; // another process owns this run now: stop dispatching
}
```

A conflict at boot is possible too, but only in the narrow race where both
processes read the same version before either wrote. Fencing gives you
**at most one live writer from here on**, not a guarantee that the loser never
started.

Not every conflict has a dispatch to reject. The final save in `stop()` reports
under `"stop-save"`, and a save driven by a Sub or a Cmd's Msg reports under
`"follow-up"`. Both go to `onError`, which is why a fenced store needs one: with
no sink, the default rethrows and ends the process along with every other run in
it. In your sink, treat a `StoreConflictError` as "this run moved": log it and
stop that run, and leave the others alone. A run on a fenced store with no
`onError` does not compile, and if the store's type was widened to plain
`Store<S>`, or the caller is JavaScript, the run is refused at start instead:
the Promise engine's `run` throws, the Effect engine's dies, and nothing is
loaded or saved.
[ADR 0031](https://github.com/kamp-us/tea/blob/main/.decisions/0031-a-fenced-run-must-pass-on-error.md) records
this.

A fenced `fileStore` takes a lock file beside the state for each save, and a
writer that dies holding it leaves it behind. The next write steals it when the
holder is proven gone. A lock from another host is never stolen, because that
host may still be writing to a shared volume, so restoring a folder onto a new
machine can end the first write in a `FileLockTimeoutError` naming the file. Once
you know the old machine is gone, delete that file and run again.

`doStore` and `memoryStore` take the same `{ fenced: true }`. A `Store` you write
over storage that cannot compare-and-swap atomically, such as `chrome.storage`,
stays unfenced rather than pretending. Leave fencing off and single-writer is a
precondition you keep yourself; see
[What durability actually promises](../explanation/durability-model.md).

## 5. End each call and return the next alarm

Use the [executable per-call recipe](https://github.com/kamp-us/tea/blob/main/packages/tea/src/docs/how-to/make-durable.test.ts)
(the `per-call` region) when the host destroys its activation between calls:

1. Keep absolute deadlines in State. Give the feature one `deadlinesFor` selector,
   and use it in both `deadline.subs(deadlinesFor)` and the host.
2. Open a fresh journal handle over the same retained storage for every call.
   Boot on `eventSourcedStore`, with each cell of `interpret` declared as in
   [step 8](#8-say-what-a-restart-may-do-with-unanswered-work). The recipe's `deadline.subscribeWith(() => () => {})`
   backing starts no in-isolate timer because the host owns the external alarm.
3. Select deadlines due at the host's current epoch time, and send their existing
   `deadline.exceeded(id, atMs)` messages with stable caller ids. Send the call's
   inputs and await each dispatch at its default quiescent settlement.
4. Await `stop()`, read the earliest absolute `atMs` from
   `deadlinesFor(rt.getState())`, and close the journal handle. Set the platform's
   external alarm to that returned instant, or clear it for `null`. The activation
   can now end. On a wake, repeat with a fresh handle and the current time.

The recipe runs against a real file journal: one call schedules a reminder,
a second preserves the same absolute deadline, and later calls fire it once.
The host sets its platform alarm outside tea; the next deadline comes from
State, not the log's `timers` field.

A Promise handler that has not finished can keep running after `stop()` returns;
tea drops its late result ([ADR 0025](https://github.com/kamp-us/tea/blob/main/.decisions/0025-stop-gives-up-on-handlers.md)).

A log store keeps each message and the work it owes, not the State after it
([ADR 0049](https://github.com/kamp-us/tea/blob/main/.decisions/0049-a-log-store-keeps-messages-and-the-state-only-where-they-cannot-rebuild-it.md)),
so a step writes about its message's size however large the State grows. The State is
stored at birth and at checkpoints. The transition that crosses `snapshotEvery` applied
messages (default 100), or that follows frames of `snapshotEveryBytes` bytes (default
3,000,000) since the last checkpoint, whichever comes first, carries a checkpoint in its
own frame, in the same append: its State, the work still owed and the admissions not yet
applied. The bytes row is for a run of few messages that are large: a wake reads the
checkpoint and every frame after it, so the bytes bound what a wake holds in memory, and
the count does not. Set `snapshotEveryBytes` to `Number.MAX_SAFE_INTEGER` to turn it off.
Every frame says where
the newest checkpoint is, so a wake reads the newest record, then the checkpoint and the
records after it, and runs the messages applied since the checkpoint through `update`,
with no Cmd and no Sub. While a run goes on, the store holds those records plus pending
admissions. It can also hold two things from before the newest checkpoint: progress and
answers saved for work still owed, and, once it has looked for such an answer, short notes
on the checkpoints it passed. `snapshotEvery` and `snapshotEveryBytes` do not limit this
extra data. When a checkpoint is written, the store drops the answers of work no longer
owed, and drops the notes if it then follows no owed work. Separately, `readLog()` reads
the whole journal on every call, O(history). A log whose frames name no usable
checkpoint is read whole; its next checkpoint bounds every wake after it.

A step also writes each Cmd it owes, so a Cmd that carries what the State already holds
writes it again on every step
([ADR 0050](https://github.com/kamp-us/tea/blob/main/.decisions/0050-an-owed-cmd-is-written-once-and-a-checkpoint-is-due-by-bytes.md)).
A `Cmd.define`d def says what the log leaves out with `loggedCmd: { keep, restore }`:
`keep(cmd)` is the Cmd the log writes, and `restore(kept, state)` is the Cmd the handler
runs, built from the State the run holds when it hands the Cmd out, right after the step and
on a wake. `restore` answers `null` when the State no longer asks for the Cmd, and a wake
then confirms the delivery without running it, as does
[a repeat that offers a Cmd that never started](./guard-a-logged-store.md#what-the-guard-covers); right after the step that issued the Cmd a
`null` means `restore` is not the inverse of `keep`, and the run reports a failed delivery
(the dispatch rejects, the delivery stays owed) instead of dropping the work. In development
each step checks that `restore(keep(cmd), State)` is `cmd` and refuses it before it is
logged. A Cmd an older log wrote whole is handed out as its `restore` says. `defineAgent`
hands a model call logged with its whole prompt out as it was written, only while the run
still awaits it; that is a turn logged by 0.41 or 0.42, and a compaction
summary in every version. One logged without a call id, as 0.40.1 did, refuses the wake
with `StoreRefusedError`: the log is unchanged and the call stays owed
([ADR 0050](https://github.com/kamp-us/tea/blob/main/.decisions/0050-an-owed-cmd-is-written-once-and-a-checkpoint-is-due-by-bytes.md#amendments)).
`defineAgent` uses `loggedCmd` for the model call, whose prompt is the
conversation: the log holds the conversation as its messages, and in each checkpoint, not in
every call. Your `command` schema must accept the kept form, which for the model call has
`payload: null`. `readLog()` and `logLedger()` return Cmds as the log holds them, kept;
`logUpdates(machine, log)` restores each step's Cmds against the State after the step.

Give each distinct agent run its own empty log. `agent.run(input, { store })` needs an
empty store for a fresh start. The first start on a log uses the input saved at the log's
birth, whatever the host that wakes it passes. Up to 0.44 it used the input of the host that
dispatched it. If that host wrote the birth with `machine("X")`, stopped, and then started
the run with `machine("Y")`, the model was asked `"Y"`. A wake that replays that start, or
first applies it, now asks `"X"`, and passing `"Y"` does not change that. Only a call 0.41 or
0.42 logged with its prompt still asks `"Y"`, and the turns after it `"X"`. A checkpoint since
the start keeps `"Y"`. A birth logged before 0.41 saved no input, so there a first start that
is admitted and not yet applied uses the waking host's, and owes no call for the refusal
above to stop. The lower-level `machine(input)` also accepts
a start that replaces what the log holds: an `agent_start` for another `runId`, or the first
one after a cancel that came before any start. That message carries no input, so a wake that
replays or first applies it uses the input of the machine doing the waking. For example, run
`A` finishes with input `"First"`, the host wires `machine("Second")` and starts `B`, and the
process dies before the model answers. The host then wakes the log with `machine("Third")`:

| The log since `B` started | The owed call asks the model |
|---|---|
| a checkpoint holds the start of `B` | `"Second"` |
| no checkpoint, call logged without its prompt (0.43 and later) | `"Third"`; `"Second"` is nowhere in the log |
| no checkpoint, call logged with its prompt (0.41, 0.42) | `"Second"`, and the turns after it `"Third"` |
| the start of `B` is admitted and not yet applied | `"Third"` |

Before 0.41 a tool call had no id either, so no State can say whether the run still waits
for it. A wake never runs that tool. It leaves the call owed and reports it to `onError` as an
`UnresolvedDeliveryNotice`, and the run stays `running`, even for the right input.

The check below decides which input a wake may use. It does not say that a call may be sent
again: that is what each tool and the model
[declare](#8-say-what-a-restart-may-do-with-unanswered-work).

Tea does not refuse the wake for any of this. The automatic refusal above is only
for a model call already owed with no call id. Before this version wakes a log an older one
wrote, with `run` or `agent.run`, check it in your host:

1. Read it with `readLog()`, which writes nothing. In its `records`, list each `agent_start`
   after the newest of its `checkpoints`, the first start too, with those admitted and not
   yet applied.
2. Match each `runId` to the input your own authoritative records say it was given. Do not
   take it from the current configuration, or from the State `logUpdates` shows.
3. For the log's first start, compare that input with the `input` in the State of the `birth`
   record. If they differ, hold the log: no input you pass repairs it. If the birth has no
   `input`, or the start replaces what the log holds, wake with the original through
   `machine(input)`, only if it is the right one for every such start. One input cannot serve
   two that were given different ones. If the birth has no `input` and any message but a
   cancel comes between it, or the newest checkpoint, and the first start, such as an
   `agent_boot`, hold the log: the wake asks the model for nothing, whatever you pass.
4. For the last start the newest checkpoint covers, even if a later one follows it,
   compare that input with the one its State saved: `input`, or before 0.41 the input of
   the run's one stage. The checkpoint of a run that finished before 0.41 saved neither,
   so hold it unless a later start follows, and read it with `logState`, which wakes
   nothing. Then compare each model call logged with its prompt, by 0.41 or 0.42, with the
   input of the run that made it, answered calls too. If one asked for something else,
   hold.
5. Hold the log if it owes any call with no `id`, a tool's too, or if an answer after the
   newest checkpoint is to such a call. An answer can be admitted, with its call confirmed,
   and not yet applied, so the log then owes nothing. A `compact_ok` or `compact_err` has the
   id itself, not in a `cmd`. Do not add the id yourself.
6. If a record is missing or disagrees with the log, or a run you asked for is not on it, hold
   the log: do not open it with `run`, keep its original bytes, and reconcile it first.

This check relies on your records being true. The log cannot always show that one is
wrong. Since 0.43 a model call is logged without its prompt, and no version puts the
request in a summary's. If such a run was born for `"X"` and started for `"Y"`, with no
checkpoint since, a record that says `"X"` agrees with everything on the log, and the wake
asks `"X"`. Only a record made when the run was started tells you otherwise.

A log on hold, or refused with `StoreRefusedError` for a call with no id, may hold work that
was already done. Reconcile it before you try again, on this log or in a new run.

This function makes that decision. Nothing calls it for you:

```ts
import { logLedger as ledgerOf, type LogRead } from "@kampus/tea";

type AgentLog = LogRead<
  {
    readonly input?: string | null;
    readonly run: {
      readonly phase: string;
      readonly stepStates?: readonly { readonly input: unknown }[];
    };
  },
  {
    readonly _tag: string;
    readonly runId?: string;
    readonly id?: string;
    readonly cmd?: { readonly id?: string };
  },
  {
    readonly _tag: string;
    readonly id?: string;
    readonly input?: { readonly payload?: unknown };
  }
>;
type WakeDecision =
  | { readonly wake: true; readonly input: string }
  | { readonly wake: false; readonly why: string };

/** `requests`: your own record of each run you asked this log for, `runId` to input. */
function decideWake(
  log: AgentLog,
  requests: ReadonlyMap<string, string>,
): WakeDecision {
  const hold = (why: string) => ({ wake: false, why }) as const;
  const birth = log.records.find(({ record }) => record._tag === "birth");
  const born =
    birth?.record._tag === "birth" ? birth.record.state.input : undefined;
  const checkpoint = log.checkpoints?.at(-1);
  const covered = checkpoint?.through ?? 0;
  // The request the State holds where the first start meets it.
  let saved = checkpoint === undefined ? born : checkpoint.state.input;
  const toWire = new Set<string>(); // what the starts with no saved input were asked
  const onLog = new Set<string>();
  let entered = false; // a start or a cancel came before
  let current: { runId: string; original: string } | undefined;
  let coveredRun: typeof current; // the last start the checkpoint covers

  for (const { seq, record } of log.records) {
    if (record._tag !== "message") continue;
    const { _tag, runId } = record.msg;
    const first = !entered;
    if (_tag === "agent_start" || _tag === "agent_cancel") entered = true;
    // Any other message replayed first, as `agent_boot`, sets a missing request to `null`.
    else if (first && seq > covered) saved ??= null;
    if (_tag !== "agent_start" || runId === undefined) continue;
    if (runId === current?.runId) continue; // a repeated start changes nothing
    const original = requests.get(runId);
    if (original === undefined) return hold(`no record of what ${runId} asked`);
    onLog.add(runId);
    current = { runId, original };
    if (seq <= covered) {
      coveredRun = current;
      continue;
    }
    // The wake replays or applies this start.
    if (!first || saved === undefined) toWire.add(original);
    else if (saved !== original)
      return hold(
        `the wake asks ${JSON.stringify(saved)} for ${runId}, not "${original}"`,
      );
  }

  for (const runId of requests.keys())
    if (!onLog.has(runId)) return hold(`${runId} is not on the log`);
  if (current === undefined) return hold("no run is on the log");
  if (toWire.size > 1) return hold("its starts were asked different things");
  if (checkpoint !== undefined && coveredRun !== undefined) {
    // Before 0.41 a checkpoint kept the request as the input of the run's one stage.
    const { input, run } = checkpoint.state;
    const kept = input === undefined ? run.stepStates?.[0]?.input : input;
    if (kept === undefined && coveredRun === current)
      return hold("the checkpoint saved no request");
    if (kept !== undefined && kept !== coveredRun.original)
      return hold(`the checkpoint holds "${kept}" for ${coveredRun.runId}`);
  }

  // Before 0.41 no call had an id, so a wake cannot match its answer to the run.
  const owed = ledgerOf(log).surviving();
  const unnamed = owed.find(({ effect }) => effect.id === undefined);
  if (unnamed) return hold(`it owes "${unnamed.effect._tag}" with no call id`);
  // An answer can wait to be applied after its call is confirmed, so look at each one too.
  // 0.41 and 0.42 kept each model call's request, so compare it with its own run's.
  let runId: string | undefined;
  const runOf = new Map<string, string | undefined>(); // by the message a step applied
  for (const { seq, record } of log.records) {
    if (record._tag === "applied")
      for (const { effect } of record.owed) {
        if (effect._tag !== "resilient_run") continue;
        const prompt = effect.input?.payload as { input?: unknown } | null;
        const sent = prompt?.input;
        if (sent === undefined) continue; // logged without its prompt
        const asker = runOf.get(record.sourceId);
        if (asker === undefined || sent !== requests.get(asker))
          return hold(`a call of ${asker} asked ${JSON.stringify(sent)}`);
      }
    if (record._tag !== "message") continue;
    const { msg } = record;
    if (msg._tag === "agent_start") runId = msg.runId;
    runOf.set(record.id, runId);
    if (seq <= covered) continue;
    const isSummary = msg._tag === "compact_ok" || msg._tag === "compact_err";
    const call = isSummary ? msg : msg.cmd; // a summary's answer has the id itself
    if (call && call.id === undefined)
      return hold(`"${msg._tag}" answers a call with no id`);
  }
  return { wake: true, input: current.original };
}
// Before `run`: decideWake(await store.readLog(), requests)
```

Keep the `compaction` options compatible with a run in progress, too: `compactWhen`, and
`keepTurns`, which also decides whether a fold is worth making. A wake replays the turns
since the newest checkpoint with the options deployed now. This holds even with the same
instructions, and a changed policy can lose a turn with no error: a run of four turns that
owes a summary under `keepTurns: 2`, woken with `keepTurns: 1` and no checkpoint since,
runs the summary it owes, of turns 1 and 2, then keeps only turn 4, so the model never
sees turn 3 again. If the options now ask for a summary where the run asked for a turn, or the
reverse, the run no longer awaits the call the log owes: the wake confirms that call
without making it, and makes no other. If the run had already applied an answer the
options now make it ignore, the wake is refused with `StoreRefusedError` and the log is
unchanged. In the first case `agent.run` then asks again for what the run awaits. A host
that calls `run` itself is left with a run that is `running` and owes nothing, until it
dispatches `agent_boot`. A checkpoint after the decision keeps it.

Because a wake runs `update` again, `update` must be pure: the same State and Msg give
the same State. In development each live step runs `update` twice and refuses a step
whose two States differ. A wake runs the code deployed now, so keep a Msg's case in
`update` while a running run still has that Msg after its newest checkpoint; a wake
that meets an applied Msg the deployed machine can no longer handle or now ignores is refused. A log store does not hold the
current State: `load()` refuses. To read a stored run's State without waking it, call
`logState(machine, store)`: it reads what a wake reads, the newest checkpoint and the
records after it, so it costs the same on a log of ten steps and of ten thousand, and
answers `null` for a log nothing has written to. Messages admitted and not yet applied are
not in it. `logUpdates(machine, await store.readLog())` folds the whole log into one row
per step, using the decoded State at each checkpoint and the current reducer between
checkpoints. Each row contains its Msg, the State after it, and the Cmds the log recorded for it (what
the run asked for then, not what `update` would ask for now).

`readLog()` holds the whole log, so it does not suit a log that has grown past what the
process can hold. `logSteps(machine, store, { fromSeq, toSeq })` gives the same rows one at a
time from the store's journal. It starts at the newest checkpoint at or before `fromSeq` whose
State your schema accepts, else at the birth, and stops after `toSeq`. Over a journal with
`ranged: true`, as tea's own are, it holds the State it is folding, a page of four frames and
the messages admitted and not yet applied. Any other journal answers each page with the whole
rest of the log. The store also keeps two numbers for each frame it read to find a checkpoint,
for as long as you keep the store, and the first read of an early step can visit every later
checkpoint. `logSteps` needs an intact journal that holds a valid log written by 0.42 or later.
Of the frames it reads, it checks only that each decodes, follows the one before it and names
its own message in a checkpoint, and that the checkpoint it starts at agrees with itself. It
does not verify what a record says, so a forged one can misnumber later steps, and it says
nothing about the frames it did not read. Each row also carries `messageBytes` and `bytes`,
the UTF-8 bytes the journal holds for the step's message and for the step (its message and the
commit that applied it). `logStepCount(store)` says how many steps the log has applied, from
the newest checkpoint on, and `logBirth(store)` gives the State the log was born with, the
provenance its birth recorded and the bytes its frame holds, from the first frame alone. A store
that is not `eventSourcedStore` refuses `logSteps` and `logBirth`.

A store with a [`guard`](./guard-a-logged-store.md) asks it before any of these reads the
journal, once for the whole read. `logSteps` asks before every step it gives, one already in
memory included, and holds nothing while you use a step, so the store's other operations go on.

### List what a run still owes

`logOwed(store)` gives the deliveries the log still owes, and starts no handler:

```ts
import { type LoggedStore, logOwed } from "@kampus/tea";

type ExportJob = { readonly _tag: "export_report"; readonly report: string };

/** The reports the log holds no answer for, oldest first. It starts no handler. */
async function openReports<S, M extends { _tag: string }>(
  store: LoggedStore<S, M, ExportJob>,
) {
  const waiting = await logOwed(store); // readonly OwedEffect<ExportJob>[]
  return waiting.map(({ id, effect }) => ({ id, report: effect.report }));
}
```

Each entry holds the delivery's `id` and its Cmd under `effect`. Pass the store, not its log:
`logOwed(await store.readLog())` does not compile, and a log you already hold goes to
`logLedger(log).surviving()`, which gives the same entries in the same order. In 0.44 and
earlier, which have no `logOwed`, use `logLedger(await store.readLog()).surviving()`; it reads
the whole log.

`logOwed` reads the newest checkpoint and the frames after it, as `logStepCount` does. Both read
the whole log before a run's first checkpoint, when the newest one cannot be used even if an
older one could be, and for a store you wrote yourself.

`effect` is the Cmd as the log stores it, so one whose def has a `loggedCmd` lacks what `keep`
left out; a wake hands its handler the whole one. An entry says only that the log holds no
confirmation. The outside work may have finished and its answer been lost, and the stored Cmd
does not say what the other side received. Do not send it again on this evidence: ask the
external owner about its `id`.

## 6. Hand long work to an external owner

Use the [executable handler recipe](https://github.com/kamp-us/tea/blob/main/packages/tea/src/docs/how-to/make-durable.test.ts)
(the `external-work` region) with a `Cmd.define`d job and a log store:

1. Read `deliveryIdOf(ctx)` in the handler. Send that id and the Cmd to the
   external queue, await its bounded durable acknowledgement, and return `owed()`.
2. Await dispatch and `stop()`, then read
   [`logOwed(store)`](#list-what-a-run-still-owes) for the still-owed Cmds and ids.
   Close the journal; this invocation has ended without producing a result Msg.
3. On a later activation, the handler receives each surviving Cmd with the same
   id. The external receiver uses that id to ignore an already accepted handoff,
   which is why the recipe's cell declares `receipt`
   ([step 8](#8-say-what-a-restart-may-do-with-unanswered-work)). While it still
   returns `owed()`, each such activation reports the job to `onError` as an
   `UnresolvedDeliveryNotice`, so give `run` an `onError` that expects it.
4. In the call that receives the worker's reply, use that Cmd's `ok(cmd, value, at)`
   or `err(cmd, declaredError, at)` builder. Dispatch the built Msg with
   `{ answerTo: id }`. Do not combine `answerTo` with a caller `id`.
5. Await dispatch and `stop()`, read `logOwed(store)` again, and close the journal.
   The answer's admission also confirms the delivery in one write. A wake after
   admission replays an unfinished answer and never re-hands that Cmd.

The same [executable recipe](https://github.com/kamp-us/tea/blob/main/packages/tea/src/docs/how-to/make-durable.test.ts)
has an `external-answer` region. It answers on the third closed call and verifies
that the fourth call has the result without another handoff.

`owed()` requires a logged invocation; otherwise the existing interpret error
sink reports the refusal. On Effect, succeed with `owed()` after enqueueing.
For a new answer, `dispatch(msg, { answerTo: id })` clears the owed entry with
its admission atomically. Repeats of an atomic answer, including different payloads,
write nothing.
If an ordinary canonical handler reply was admitted before a crash left its delivery
owed, that first reply stands: the later call writes one confirmation record and
does not fold another reply. Unknown ids and malformed new answers are refused
before writing; corrected new answers may retry on the same activation. An ordinary
caller `id` deduplicates input for a window, not for all of history: the messages
consumed since the log's previous checkpoint, and at least the last `snapshotEvery`.
It does not confirm a delivery. A repeat older than the window is a new message, so
make the reducer settle what an id stands for, as the per-call recipe's deadline does.

Answer-bearing log frames use protocol 3 and require this reader. Ordinary frames
and checkpoints stay on protocol 2. Protocol-2 messages keep their previous meaning:
an extra field named `answerTo` is ignored. Protocol-3 message frames require a
positive safe-integer `answerTo`; older readers refuse these frames.

A log that holds a Cmd in its kept form (a def's `loggedCmd`, which `defineAgent` uses for
the model call) writes its birth and applied frames, and so its checkpoints, with protocol 4
from the first such step. An older reader refuses them: it fails to open the store with
`StoreRefusedError`, so the Run does not start, no handler is called and nothing is written.
A deployment rolled back to that older version fails at its next wake, and reads the log again
once it is rolled forward. A log whose defs keep nothing stays on protocol 2. A host that
writes through `commitStep` with Cmds in a shorter form passes `kept: true` on that step, as
the engine does.

## 7. Move a Durable Object off the old log

`doEventSourcedStore` is removed. An object whose run it kept moves that run into
the log of steps 5–6 with [`convertDoLog`](../reference/do.md#convertDoLog),
called before `run` with the schemas you open the new store with:

```ts
import type { Schema } from "@kampus/tea";
import {
  type ConvertDoLogStorage,
  convertDoLog,
  doJournal,
} from "@kampus/tea/do";
import { eventSourcedStore } from "@kampus/tea/persistence";

// Inside each stored object, once, before `run`.
async function openDownload(
  storage: ConvertDoLogStorage,
  schemas: {
    state: Schema<State>;
    message: Schema<Msg>;
    command: Schema<never>;
  },
) {
  const options = { ...schemas, fenced: true } as const;
  const moved = await convertDoLog(storage, downloader, {
    ...options,
    ctx: undefined,
  });
  if (moved._tag === "refused") {
    throw new Error(`the old log is refused at ${moved.seq}: ${moved.reason}`);
  }
  return eventSourcedStore(doJournal(storage), options);
}
```

`convertDoLog` is temporary: a later release removes it. Export each old run's
history first, then convert every stored run once, in one pass, as
[Convert every stored run once](./convert-stored-runs-once.md) lays out. The
call answers `none` where there is no old log, so it is safe to repeat. Each
step goes through the new store's own calls and passes its schemas, so a schema
that reads an old shape
(see [Read a logged run whose shape changed](./migrate-a-saved-state.md#5-read-a-logged-run-whose-shape-changed))
reads the converted run too. To upgrade each old State and Msg once, as it moves,
and keep no old-shape reader, give `convertDoLog` a `rewrite`
([Upgrade each record while it moves](./convert-stored-runs-once.md#3-upgrade-each-record-while-it-moves)).

The converted run keeps every Msg, a recording's `provenance` and the State the
run stopped at, and no State between, whatever `snapshotEvery` you pass. It
does not keep the State after each earlier step or any step's Cmds, so a run
stays about the size of its Msgs. The Cmds ran under the
old store, so no handler is handed one again; a run that stopped mid-call
resumes from its State. A log of bare Msgs is folded again with `machine`.

A conversion cut off part way leaves the old cells, and the next call carries on
from the last step written. The old cells are deleted once every step is in the
new log. A log holding a marker the old store wrote in place of an oversized
step answers `refused` and is left as it is: that step's Msg is gone.

## 8. Say what a restart may do with unanswered work

A process can stop after a handler sent a request and before the log kept its answer. On
the next start the log knows the work is owed, and nothing more: the request may have
landed or not. Only you know what the receiver does with a second one, so a run on a log
store needs a declaration on every cell of `interpret`. Without one, `run` does not
compile, and where the store's type was widened or the caller is JavaScript it is refused
at start with a `RecoveryUndeclaredError`, before anything is loaded or sent. A run on
any other store needs no declaration.

`recover(handler, choice)` puts it on the cell. Import it from the engine `run` comes
from, `@kampus/tea/promise` or `@kampus/tea/effect`:

```ts
import { Cmd, Outcome } from "@kampus/tea";
import { recover } from "@kampus/tea/promise";
import { z } from "zod";

const chargeCard = Cmd.define("charge_card", {
  input: z.object({ order: z.string(), cents: z.number() }),
  ok: z.object({ receipt: z.string() }),
  err: ["declined"],
});

/**
 * Your payment service. It writes the order, the amount and its first answer
 * together, returns that answer again, and throws on another amount.
 */
interface Payments {
  charge(
    order: string,
    cents: number,
  ): Promise<{ receipt: string } | "declined">;
}

const chargeCell = (payments: Payments) =>
  recover(
    async (cmd: ReturnType<typeof chargeCard>) => {
      const answer = await payments.charge(cmd.order, cmd.cents);
      return answer === "declined"
        ? Outcome.err({ _tag: "declined" } as const)
        : Outcome.ok(answer);
    },
    { _tag: "receipt", key: (cmd) => cmd.order },
  );
```

Pick the choice from what the receiver does, not from what you hope:

| The receiver | Choice | On a restart |
| --- | --- | --- |
| does the same thing however often it is asked, such as a read | `{ _tag: "repeat" }` | the handler is called again; if the log already keeps an answer it returned, that first answer stands, nothing is sent, and the work is reported as still owed |
| writes your key, the input and its first outcome in one step, returns that outcome for the same input, and refuses another input under the key | `{ _tag: "receipt", key }` | the handler is called again with the same key |
| can say what became of a key | `{ _tag: "query", key, withinMs, ask }` | `ask` runs, for at most `withinMs` |
| does none of these | `{ _tag: "hold", key, check }` | nothing is sent; `check` tells a person where to look |

`key` is the operation's own business key, read off the Cmd. The delivery id is not one:
it names a place on this run's log, and the receiver does not know it. A key that throws, is
empty or is not a string sends nothing: a first call fails its dispatch, and on a restart the
work is reported as still owed.

`ask` answers one of three things:

- `{ _tag: "settled", answer }`: the receiver returned the first outcome it recorded. A
  refusal is an outcome too. The answer is checked by the Cmd's own schemas, once, as a
  handler's answer is. One they refuse proves neither success nor failure, so the
  work stays owed.
- `{ _tag: "cannot_land" }`: the receiver has closed the earlier attempt off, so it can no
  longer take effect. Only this calls the handler again. "Not found" is not this, because
  a request still in flight is not found either.
- `{ _tag: "unknown", why }`: anything else.

`withinMs` is a finite number of milliseconds, at most 2,147,483,647. An answer that
arrives after it is not used. It limits `ask` and nothing else. A `repeat` or `receipt`
handler is called again while the run boots, so give its request a time limit of its own,
such as `AbortSignal.timeout`. One that never returns keeps `ready` from resolving, and
until it does the run reports nothing about the work behind it and reaches no deadline.

What a `receipt` cell gives on the second call is read the same way, as evidence about the
first. The first time a handler runs, a value its schema refuses settles `malformed_result`,
as it always has. On the second call that value, a throw, or nothing from a `Cmd.define`d
cell says nothing about the first one, so the work stays owed. A hand-written cell that
returns nothing or `[]` says there is no result, and is done.

The log may already keep an answer to the work, if the process stopped just after it was
written. The first answer always stands. The two are compared whole, as your store's `message`
schema keeps them: a longer list or one more field it keeps is another answer, and a field it
drops is no difference. Its age does not matter: for work older than the newest checkpoint, a
wake reads two records for each checkpoint since the work was issued, and then the answer. If
they cannot be read, nothing is sent and the work is reported as still owed. On `receipt` and `query`, one that contradicts it is not
folded, and the work stays owed. On `repeat`, and after `cannot_land`, there is nothing to
compare before the send, so the work is not sent over an answer its handler returned.

An answer the cell dispatches itself is compared the same way on a `receipt`: with the one
kept under the same `part`, or in the same place when it has none. A hand-written cell that
dispatches progress before it answers gives the same progress back, or its work stays owed;
after a `Cmd.define`d cell's progress, only its outcome is compared. Two things are not seen. An
answer under a `part` is not found again under another part, or with none, because that would
mean reading the whole log. And a `repeat` that dispatches something else keeps the first Msg
and is done: it said that another call does no harm.

A handler that throws on a restart does not end the run or its boot. Its error is the
notice's `cause`, and new work goes on. One that returns `owed()` is reported too. The first time a handler runs, a throw does what it
did before.

Work that stays owed is reported to `onError` as an `UnresolvedDeliveryNotice` with its
`operation`, `delivery`, `key`, `why` and `nextCheck`. As long as no handler called again
hangs, the rest of the run goes on, and a later start tries again. When you have found out what happened, answer it as in step 6:
dispatch the Msg the Cmd's `ok` or `err` builder makes with `{ answerTo: delivery }`.

A function wrapped around a declared cell does not carry the declaration. Call `recover`
on the outermost one. An agent takes the same choices on its tools and its model:
[Deploy an agent to a Durable Object](./deploy-an-agent-to-a-durable-object.md#say-what-a-restart-may-do).

## 9. Retire a save the log already answers

A process can die between a remote write and the log's record that the write is
finished. On the next wake the delivery is still owed, so tea settles it as its cell
declares ([step 8](#8-say-what-a-restart-may-do-with-unanswered-work)): on a `receipt`, as
here, the handler runs again, even when the log already holds the reply. A `Cmd.define`d
def can stop that repeat with `loggedCmd.restore`: it answers `null` when the State shows
that this request was answered.

This notebook saves a note through a remote service. The block is a file of its own:

```ts
import { Cmd, defineMachine, type OnError, Outcome } from "@kampus/tea";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { recover, run } from "@kampus/tea/promise";
import { z } from "zod";

// One entry per request, kept after its answer: this is what a wake reads to
// tell a completed save from an uncertain one.
const request = z.discriminatedUnion("status", [
  z.object({
    // "needs_reconciling": a reply came, but it does not say if the note exists.
    status: z.enum(["saving", "rejected", "needs_reconciling"]),
    text: z.string(),
  }),
  z.object({
    status: z.literal("saved"),
    text: z.string(),
    note: z.number(),
  }),
]);
const notebookState = z.object({ requests: z.record(z.string(), request) });
export type NotebookState = z.infer<typeof notebookState>;
// Prefixed, so an id such as "toString" or "__proto__" never names a property
// every object already has.
const keyOf = (requestId: string) => `request:${requestId}`;
const record = (
  s: NotebookState,
  requestId: string,
  entry: z.infer<typeof request>,
): NotebookState => ({
  requests: { ...s.requests, [keyOf(requestId)]: entry },
});

const saveInput = z.object({ requestId: z.string(), text: z.string() });
export const save = Cmd.define("save", {
  input: saveInput,
  ok: z.object({ note: z.number() }),
  err: ["rejected"],
  loggedCmd: {
    keep: (cmd) => cmd, // The log writes the whole Cmd.
    restore: (cmd, state) => {
      const { requests } = state as NotebookState;
      const status = requests[keyOf(cmd.requestId)]?.status;
      // Retire only this request's answered work. With no answer in the
      // State, the write may or may not have happened: hand the Cmd out again.
      return status === undefined || status === "saving" ? cmd : null;
    },
  },
});
export type SaveCmd = ReturnType<typeof save>;

const userRequestedSave = z.object({
  _tag: z.literal("user_requested_save"),
  ...saveInput.shape,
});

export const notebook = defineMachine({
  types: {
    model: {} as NotebookState,
    msg: {} as z.infer<typeof userRequestedSave>,
  },
  cmds: [save],
  init: (loaded) => [loaded ?? { requests: {} }, []],
  update: {
    user_requested_save: (s, { requestId, text }) =>
      s.requests[keyOf(requestId)] === undefined
        ? [
            record(s, requestId, { status: "saving", text }),
            [save({ requestId, text })],
          ]
        : [s, []], // A repeated request reads the entry it already has.
    save_ok: (s, { cmd: { requestId, text }, value }) => [
      record(s, requestId, { status: "saved", text, note: value.note }),
      [],
    ],
    save_err: (s, { cmd: { requestId, text }, error }) => [
      record(s, requestId, {
        // Only a declared rejection says that nothing was written.
        status: error._tag === "rejected" ? "rejected" : "needs_reconciling",
        text,
      }),
      [],
    ],
  },
});

const saveCommand = z.object({ _tag: z.literal("save"), ...saveInput.shape });
const notebookMessage = z.discriminatedUnion("_tag", [
  userRequestedSave,
  z.object({
    _tag: z.literal("save_ok"),
    cmd: saveCommand,
    value: z.object({ note: z.number() }),
    at: z.number(),
  }),
  z.object({
    _tag: z.literal("save_err"),
    cmd: saveCommand,
    error: z.discriminatedUnion("_tag", [
      z.object({ _tag: z.literal("rejected") }),
      z.object({
        _tag: z.literal("malformed_result"),
        issues: z.array(z.object({ path: z.string(), message: z.string() })),
      }),
    ]),
    at: z.number(),
  }),
]);

export const notebookStore = (journal: Journal, snapshotEvery = 100) =>
  eventSourcedStore(journal, {
    state: notebookState,
    message: notebookMessage,
    command: saveCommand,
    snapshotEvery,
  });

/** The note's number, or `"rejected"` when the service definitely refused it. */
export type SaveReply = number | "rejected";
export const saveOutcome = (reply: SaveReply) =>
  reply === "rejected"
    ? Outcome.err({ _tag: "rejected" as const })
    : Outcome.ok({ note: reply });

/**
 * Your notes service. It writes the `requestId`, the text and its first reply
 * together, gives that reply again for the same text, and throws on another text.
 * If it throws, `onError` hears of it and the save stays owed for the next wake.
 */
export const openNotebook = (
  journal: Journal,
  saveOnce: (requestId: string, text: string) => Promise<SaveReply>,
  onError: OnError = (error, { phase }) =>
    console.error(`notebook, ${phase}:`, error),
) =>
  run(notebook, {
    store: notebookStore(journal),
    onError,
    interpret: {
      save: recover(
        async (cmd: SaveCmd) =>
          saveOutcome(await saveOnce(cmd.requestId, cmd.text)),
        { _tag: "receipt", key: (cmd) => cmd.requestId },
      ),
    },
  }).ready;
```

`openNotebook` boots on any `Journal`. Send
`{ _tag: "user_requested_save", requestId: "milk-1", text: "milk" }` and the State
records the note the service made. The Effect engine runs the same `notebook` and
`notebookStore`; its `save` handler succeeds with `{ note }`, and takes the same choice
from that engine's `recover`.

A wake does this, in order:

1. It reads the newest checkpoint and runs the messages applied since through `update`.
2. It applies every message that was admitted and not yet applied, a waiting reply included.
3. It calls `restore` for each delivery still owed, with the State that steps 1 and 2 made.
4. For `null` it confirms the delivery without calling the handler. For a Cmd it does what
   the cell declares. This one is a `receipt`, so it calls the handler, with the delivery
   id the Cmd had before.

A request that was admitted and not yet applied owed nothing before. Step 2 applies it, and
its Cmd gets one first send, before any work that was already owed.

So what happens to `save("milk")` depends on how far its reply got:

| The process died | On the wake |
| --- | --- |
| before the reply was admitted | `restore` returns the Cmd, and the handler runs again with the same delivery id |
| after admission, before the reply was applied | the reply is applied first, then `restore` returns `null` |
| after the reply was applied, before the delivery was confirmed | the State already holds the reply, and `restore` returns `null` |

**Keep the answer under its request id.** `restore` sees only the Cmd and the State, so
the State has to say which request was answered. Two requests can carry the same text: a
"last save succeeded" flag, or a match on `"milk"`, would let one request's answer retire
the other's save, and that note would never be written. Keep the entry after the answer,
at least until the delivery is confirmed. Without it, `restore` hands the Cmd out again.
The entry also lets a repeated `user_requested_save` find its note without a new Cmd.
Any string works as a `requestId`: `keyOf` prefixes it, because a plain object already
answers to names such as `toString`, and a schema may drop a `__proto__` key.

**A missing answer does not mean the write failed.** The service may have stored the note
just before the process died, and the log cannot tell that from a write that never
arrived. `null` prevents a repeat only when the reply is in the log. In every other case
the write may be repeated, so make the repeat safe at the receiver, and declare it:

- `receipt` needs a key that the receiver stores in the same transaction as the write, with
  the input and its first reply. It answers a repeated key with that reply, and refuses the
  key for another input. Here the key is `requestId`: `milk-1` gets note 7
  every time, and a new request with the same text gets note 8. A delivery id survives a
  wake, but it is unique only within one log.
- If the receiver cannot do that, but can say what became of a request, declare a `query`.
  If it cannot be asked either, declare a `hold`: the write is not repeated, and someone
  reconciles it.

**Even a failed reply can hide a write.** The service may store the note before the handler
fails, and how the handler ended the first time decides what the wake does:

| The handler, the first time | The State says | On the wake |
| --- | --- | --- |
| returns `ok(value)`, and `value` fails the `ok` schema | `needs_reconciling`, from `malformed_result` | retired, not called again |
| throws, for example while parsing the reply | `saving`: the error goes to `onError`, there is no answer, and the delivery stays owed | called again with the same delivery id and `requestId` |
| returns `err({ _tag: "rejected" })` | `rejected` | retired, not called again |

When a wake calls it again, a throw or an unreadable reply says nothing about the first
write. The save stays `saving` and owed, and `onError` gets an `UnresolvedDeliveryNotice`
with the `requestId` as its `key` and the error as its `cause`.

`openNotebook` logs a throw with `console.error`; pass your own `onError` as its third argument
to report it elsewhere. Watch that callback, because `dispatch` still resolves. Do not leave
`onError` out of your own `run`: the default rethrows the error and can end the process.

`saveOnce` returns `"rejected"` for a refusal. Use it only when the receiver definitely refused
the write: throwing instead would send the refused save again on every wake. After a throw, the
repeat is safe only because the receiver answers the same `requestId` with the note it already
made. Before you retry a `needs_reconciling` save, ask the receiver about the same `requestId`.
Do not send a fresh id instead: the receiver takes it for a new request and can write the note
twice.

An idempotent receiver also hides a wrong `restore`: the note count stays right while the
handler runs once too often. When you test a wake, count the handler calls as well as the
notes.

`loggedCmd` is marked `@experimental`: its shape may change in a later release. It is read
only by a store with a durable log; a run on a snapshot `Store` never calls `restore`.
[The tests for this page's example](https://github.com/kamp-us/tea/blob/main/packages/tea/src/effect/save-restart.test.ts)
interrupt it at each point above on both engines.
