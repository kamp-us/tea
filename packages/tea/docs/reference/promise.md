# @kampus/tea/promise

> the Promise engine: `run` boots a machine and drives its serial dispatch loop on Promises, and `driveToDone` runs one to its terminal state. The run `ready` gives has `send`, which puts a Msg on its line without waiting for it.

Tier: `stable`

```ts
import { … } from "@kampus/tea/promise";
```

## Exports (13)

| Symbol | Kind | Tier | Summary |
| --- | --- | --- | --- |
| [`BootingRun`](#BootingRun) | Interface | stable | The handle `run` returns: a BootingRuntime whose `ready` resolves to a Run. |
| [`driveToDone`](#driveToDone) | Function | stable | Drive a machine from `start` to its terminal State in one call, then tear the runtime down. |
| [`DriveToDoneOptions`](#DriveToDoneOptions) | Type | stable | Options for `driveToDone`. |
| [`PromiseRunOptions`](#PromiseRunOptions) | Type | stable | The options of the Promise engine's `run`. |
| [`recover`](#recover) | Function | stable | Say, on the cell, what a restart may do with this operation when no reply came back. |
| [`RecoveryAnswer`](#RecoveryAnswer) | Type | stable | What the receiver's own answer establishes about an earlier send. |
| [`RecoveryChoice`](#RecoveryChoice) | Type | stable | The declared choice for one operation. |
| [`RecoveryDeclared`](#RecoveryDeclared) | Interface | stable | An interpret cell that says how operation `Op` recovers. |
| [`RecoveryUndeclaredError`](#RecoveryUndeclaredError) | Class | stable | A run on a store that keeps a log has a cell that does not say how it recovers. |
| [`run`](#run) | Function | stable | Start a machine on the Promise engine and return its runtime. |
| [`Run`](#Run) | Interface | stable | What a BootingRun's `ready` resolves to: a booted Runtime with `send`, which puts a Msg on this run's line without waiting for it. |
| [`TellAnswer`](#TellAnswer) | Type | stable | What a ready run's `send` answers, at once, about the Msg it was handed, the same on both engines. |
| [`UnresolvedDeliveryNotice`](#UnresolvedDeliveryNotice) | Class | stable | Reported to `onError` under `"interpret"`, and warned about by the default sink: a restart found this operation owed and could not settle it. |

## Declarations

<a id="BootingRun"></a>

### `BootingRun`

```ts
interface BootingRun<S, M extends { _tag: string }, E extends { _tag: string } = never> extends BootingRuntime<S, M, E> {
  /**
   * Resolves to the booted `Runtime<S, M>` after boot completes (or rejects with
   * the boot error). This is the ONLY way to obtain a `Runtime` — and a
   * `Runtime` is the only handle whose `getState()` is total. Awaiting `ready` is
   * the single gate between "boot in flight" and "State exists":
   *
   * ```ts
   * const runtime = await run(machine, opts).ready;
   * runtime.getState(); // total — never throws-before-boot
   * ```
   *
   * Idempotent — the same settled promise, resolving to the same `Runtime`, comes
   * back on every read. Expresses canon §2.3 (boot is a named, awaitable moment).
   */
  ready: Promise<Run<S, M, E>>;
}
```

<a id="driveToDone"></a>

### `driveToDone`

```ts
function driveToDone<
  S,
  M extends { _tag: string },
  E extends { _tag: string } = never,
  B extends (booted: S) => M = (booted: S) => M,
>(
  handle: BootingRuntime<S, M, E>,
  start: M | B,
  isTerminal: (state: S) => boolean,
  opts?: DriveToDoneOptions<S, M>,
): Promise<S>
```

<a id="DriveToDoneOptions"></a>

### `DriveToDoneOptions`

```ts
type DriveToDoneOptions<S, M extends { _tag: string } = never> = DriveCancellation<S, M> & {
  /**
   * Marks a terminal State as a FAILURE. A State this holds for ends the drive
   * like any terminal one — the runtime is stopped — but the drive REJECTS with
   * `DriveFailedError` carrying it instead of resolving. A failed State is
   * terminal by definition; it need not also satisfy `isTerminal`. Omit → the
   * drive never rejects on State, only on a runtime error.
   */
  readonly failed?: (state: S) => boolean;
}
```

<a id="PromiseRunOptions"></a>

### `PromiseRunOptions`

```ts
type PromiseRunOptions<
  S,
  M extends { _tag: string },
  C extends Cmd,
  U extends Sub,
  Ctx,
  E extends { _tag: string },
> = CtxArg<Ctx> & NoInfer<RunHandlers<M, C, U, Ctx>> & StoreAndOnError<S> & {
  /**
   * How the run starts. Omit it and nothing changes: `init` folds the loaded
   * State, the engine saves what `init` returned, runs `init`'s Cmds, and
   * `stop()` saves the last State once more (ADR 0028).
   *
   * `"restored"` is for a host that already knows this start is a wake, not
   * a new process: a Durable Object woken by its next Msg, a request handler.
   * With a loaded State, `init` still folds it, but its Cmds are not run and
   * nothing is written at boot while `init` returns the loaded State itself.
   * A transition still saves before its Cmds run. `stop()` skips its save
   * only while the State is the one the store is known to hold (the loaded
   * State or the last one a save accepted), and a refused save clears that,
   * because the store may have written before it failed. So a start that
   * changed nothing writes nothing and, on a fenced store, takes no turn at
   * the fence. With nothing saved, `init(null)` runs, its Cmds run and its
   * State is saved. A store with a durable log, or no store, is not changed
   * by it (ADR 0039).
   */
  boot?: "restored";
  /**
   * Stop the run from outside, for a host that holds the runtime itself. Once
   * `signal` aborts the runtime queues `cancel`'s Msg, starts no further Cmd and
   * stops waiting on the handler in flight, which a promise cannot recall; what
   * that handler returns later reaches no one. A signal that is already aborted,
   * or aborts while the store is loading, settles the cancel before `ready`
   * resolves, so a host reading `ready` sees a run that ended and resumes
   * nothing. `cancel` is chosen off the State, and PURE; it must land a State
   * the run does not resume from. A `cancel` that throws is reported to
   * `onError`. A pair, so a signal with no `cancel` cannot be written. Not
   * available with a store that keeps a log: `run` throws.
   *
   * `driveToDone` takes the same pair to stop a run it drives.
   */
  cancellation?: {
    readonly cancel: (state: S) => M;
    readonly signal: AbortSignal;
  };
  /**
   * The clock that stamps `at` on a `Cmd.define`d effect's settled Msg at
   * the interpret edge, and on each `telemetry` event. Defaults to
   * `Date.now`. Inject a fixed one for a deterministic run; a `replay` log
   * carries its own `at`s and never reads this.
   */
  clock?: () => number;
  /**
   * How long `stop()` waits for work it cannot interrupt before giving up
   * on it. Defaults to 5_000ms. It bounds two waits, one after the other:
   * the queue, where a Cmd handler may still be running, and then the
   * teardown work that returned a Promise (an async `release` in
   * `defineManagedResource`, an async Sub cleanup).
   *
   * `stop()` awaits those disposals so a host doing
   * `await runtime.stop(); env.evict()` cannot drop the isolate mid-release —
   * the leak the managed-resource battery exists to prevent, relocated to
   * shutdown. The bound is what keeps a handler that never returns, or a
   * release that never settles, from hanging the host: on expiry `stop()`
   * reports a `DrainTimeoutNotice` or a `DisposeTimeoutNotice` (warn-only,
   * like every `RuntimeDiscardNotice`) and resolves anyway, because `stop()`
   * resolving is a contract (ADR 0025). The Subs are still stopped and the
   * final save still runs, except that a run started with `boot: "restored"`
   * skips it while the State is the one the store is known to hold. A
   * handler `stop()` gave up on keeps running; what it returns later is
   * dropped.
   *
   * tea starts no store call after `stop()` has returned. A store call
   * already under way when `stop()` gave up is not cancelled and can
   * finish after `stop()` has returned. A fenced store refuses that late
   * save with `StoreConflictError`. A custom plain store that waits before
   * it writes takes it over what a newer run saved, unless it checks at
   * its own write point. So a host that starts a new run on the same store
   * after a `stop()` that gave up needs a fenced store. A run
   * stopped while its `store.load()` was pending saves nothing when the
   * load returns: `ready` resolves with the loaded State, unsaved.
   */
  disposeTimeoutMs?: number;
  /**
   * The SEMANTIC event projector. Maps one APPLIED transition `(msg, state)`
   * to zero-or-more public events of `E`; `[]` skips the transition. Maps the
   * machine's PRIVATE Msg vocabulary to NAMED events — the private names never
   * reach `on`'s `E` surface. Omit → `E = never` and `on` is uncallable. PURE.
   */
  events?: (msg: M, state: S) => readonly E[];
  /**
   * Declared policy for a reducer (`update`) throw. Always surfaced via
   * `onError` (`phase: "reduce"`); the strategy decides what the runtime does
   * next. Defaults to `"stop"`. See `Supervision`.
   */
  supervision?: Supervision;
  /**
   * A sink handed `{ seq, msgType, at }` for every applied transition —
   * the observe-only telemetry `withTelemetry` used to add by wrapping the
   * machine (#268). Fire-and-forget; see TelemetrySink.
   */
  telemetry?: TelemetrySink;
  /**
   * The run-terminality predicate — makes the run's outcome first-class. Fed to
   * `Runtime.result()` and `Runtime.done()`. PURE. Omit → never terminal.
   *
   * `done()` resolves with a saved terminal State. When a failure closes the
   * run short of one, it rejects with that failure, for waiting and later
   * callers: the save's own error, a `SubFailedError`, or what a reducer threw
   * under the `stop` strategy. A `stop()` with no failure leaves it pending.
   */
  terminal?: (state: S) => boolean;
}
```

<a id="recover"></a>

### `recover`

```ts
function recover<
  C,
  Ctx,
  Literal extends string | number | boolean,
  A extends string | number | boolean | void | {} | { readonly [field: string]: Returned<Literal> } | readonly Returned<Literal>[] | null | undefined,
  D,
  const Choice extends RecoveryChoice<C, (
    cmd: C,
    ctx: Ctx,
    signal: AbortSignal,
  ) => Promise<RecoveryAnswer<SettledAnswer<C, A>>>>,
>(
  handler: (cmd: C, ctx: Ctx, dispatch?: D) => Promise<A>,
  choice: Choice,
): ((cmd: C, ctx: Ctx, dispatch?: D) => Promise<NoInfer<A>>) & RecoveryDeclared<never>
```

Recommended for:

- [A run on a log store is refused because an operation does not say what a restart may do](../README.md#recovery)

<a id="RecoveryAnswer"></a>

### `RecoveryAnswer`

```ts
type RecoveryAnswer<A> =
  | { readonly _tag: "settled"; readonly answer: A }
  | { readonly _tag: "cannot_land" }
  | {
    readonly _tag: "unknown";
    readonly why: string;
  }
```

<a id="RecoveryChoice"></a>

### `RecoveryChoice`

```ts
type RecoveryChoice<C, Ask> =
  | { readonly _tag: "repeat" }
  | {
    readonly _tag: "receipt";
    readonly key: (cmd: C) => string;
  }
  | {
    readonly _tag: "query";
    readonly ask: Ask;
    readonly key: (cmd: C) => string;
    readonly withinMs: number;
  }
  | {
    readonly _tag: "hold";
    readonly check: string;
    readonly key: (cmd: C) => string;
  }
```

<a id="RecoveryDeclared"></a>

### `RecoveryDeclared`

```ts
interface RecoveryDeclared<Op extends string = string> {
  readonly "[recoveryChoice]": RecoveryChoice<never, never> & {
    /** The operation, for the compiler's message. Never set. */
    readonly op?: Op;
  };
}
```

<a id="RecoveryUndeclaredError"></a>

### `RecoveryUndeclaredError`

```ts
class RecoveryUndeclaredError extends Error {
  constructor(operations: readonly string[]);
  readonly _tag: "RecoveryUndeclaredError";
  readonly name: "RecoveryUndeclaredError";
  readonly operations: readonly string[];
}
```

<a id="run"></a>

### `run`

```ts
function run<
  S,
  M extends { _tag: string },
  C extends Cmd,
  U extends Sub,
  Ctx,
  E extends { _tag: string } = never,
  Logged extends boolean = boolean,
>(
  machine: Machine<S, M, C, U, Ctx>,
  opts: PromiseRunOptions<S, M, C, U, Ctx, E> & { readonly store?: StoreLogged<Logged> } & LoggedCells<Logged, NoInfer<C>>,
): BootingRun<S, M, E>
```

<a id="Run"></a>

### `Run`

```ts
interface Run<S, M extends { _tag: string }, E extends { _tag: string } = never> extends Runtime<S, M, E> {
  /** Resolves to this same `Runtime` once boot completes. Idempotent. */
  ready: Promise<Run<S, M, E>>;
  /**
   * Put `msg` on this run's line and return at once. The answer means queued,
   * not handled: this run's step has not started, and any result comes back
   * later as its own Msg. So two machines can send to each other from their Cmd
   * handlers and neither stops.
   *
   * The answer is `"stopped"` for a run that is stopping or has stopped, else
   * `"no_cell"` when its current State has no cell for the Msg, else `"queued"`.
   * Msgs already in line have not folded yet, so a Msg that only a queued one
   * makes acceptable answers `"no_cell"`.
   *
   * It is bound to its run: `const { send } = worker` and a spread of the handle
   * both keep working. It checks the State and not the shape of `msg`, so a host
   * validates a Msg that came from outside the program before sending it.
   *
   * What happens after `"queued"` is this run's. Two sends from one sender fold
   * in the order they were made. A failed save or a handler's throw goes to this
   * run's `onError`, never back to the sender. A `stop()` that gives up drops
   * what is still in line and counts it, per Msg type, in its
   * `DrainTimeoutNotice`.
   *
   * A Msg whose cell is gone by its turn changes no State. Without a logged store
   * it is dropped without a word. A logged store has it on record already, so it
   * records the refusal too, and this run's `onError` gets the `NoCellError`
   * under `"follow-up"`.
   *
   * `dispatch` waits for the step and its handlers. Two hand-written
   * `await runtime.dispatch(...)` calls into each other, one from each machine's
   * Cmd handler, stop both machines, and tea has no lock-up detector. Use `send`
   * there.
   *
   * ```ts
   * const worker = await run(machine, handlers).ready;
   * const answer = worker.send({ _tag: "job", id });
   * ```
   */
  readonly send: (msg: M) => TellAnswer;
}
```

<a id="TellAnswer"></a>

### `TellAnswer`

```ts
type TellAnswer = "no_cell" | "queued" | "stopped"
```

<a id="UnresolvedDeliveryNotice"></a>

### `UnresolvedDeliveryNotice`

```ts
class UnresolvedDeliveryNotice extends RuntimeDiscardNotice {
  constructor(
    operation: string,
    delivery: number,
    key: string | undefined,
    why: string,
    nextCheck: string,
    options?: ErrorOptions,
  );
  readonly _tag: "UnresolvedDeliveryNotice";
  readonly delivery: number;
  /** The operation's business key; `undefined` for a `repeat`, which has none. */
  readonly key: string | undefined;
  readonly name: "UnresolvedDeliveryNotice";
  readonly nextCheck: string;
  readonly operation: string;
  readonly why: string;
}
```
