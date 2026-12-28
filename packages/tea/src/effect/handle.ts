/**
 * The Effect engine's run handle (#308, ruling R4.1 of #325). Its members have
 * the Promise engine's names (the shared-handle ruling of #250); only the
 * return types differ. Each member that returns a Promise there returns an
 * Effect here, with a typed error channel a host reads with `Effect.catchTags`.
 * Members that neither wait nor fail — `getState`, `result` and the listener
 * registrations — are the same functions on both engines. `send` is the one
 * exception: it returns its answer directly there, and a lazy Effect of it here.
 */

import { Effect } from "effect";
import {
  type InstalledStateRead,
  installedState,
} from "../internal/engine/installed-state";
import {
  type LiveWorkProbe,
  liveWork,
  type Postable,
  post,
  type TellAnswer,
  type WokeOwingProbe,
  wokeOwing,
} from "../internal/engine/loop";
import { tellRun } from "../internal/engine/tell";
import type { Cmd, Port } from "../pure/core";
import type { DispatchOptions, Runtime } from "../runtime-types";
import {
  doneExitOf,
  exitOf,
  type Stopped,
  type StoreFailed,
  type SubFailed,
} from "./failures";

/**
 * What the Effect engine's `run` yields while boot is in flight. `Err` is the
 * union of the declared failures of the run's hand-written cells: a dispatch
 * whose Cmd's cell fails with one fails with it. Reading State and waiting for
 * quiescence need boot to have run, so they live on the {@link EffectRuntime}
 * that `ready` succeeds with.
 */
export interface EffectBootingRuntime<
  S,
  M extends { _tag: string },
  E extends { _tag: string } = never,
  Err = never,
> {
  /**
   * Fold `msg` and run to quiescence, as the Promise engine's `dispatch` does.
   * Fails with `Stopped` once the run is stopping or stopped, `StoreFailed`
   * when the transition's save fails, and a hand-written cell's declared
   * failure when the transition's Cmd fails with one.
   */
  dispatch(
    msg: M,
    opts?: DispatchOptions,
  ): Effect.Effect<void, Err | Stopped | StoreFailed>;
  /** `dispatch(msg, { settle: "once" })`: one transition, no follow-up drain. */
  dispatchOnce(
    msg: M,
    opts?: DispatchOptions,
  ): Effect.Effect<void, Err | Stopped | StoreFailed>;
  /**
   * A zero-arg change notifier, fired for each applied transition after its
   * save and before its first Cmd's handler starts.
   */
  subscribe(listener: () => void): () => void;
  /**
   * A `(msg, state, cmds)` hook, fired after each applied transition's Cmds,
   * with the Cmds that transition started.
   */
  observe(
    observer: (msg: M, state: S, cmds?: readonly Cmd[]) => void,
  ): () => void;
  /** Fires once with the initial State — at once if boot already ran. */
  onBoot(handler: (state: S) => void): () => void;
  /** Subscribe to the semantic event of `_tag` the run's `events` projects. */
  on<K extends E["_tag"]>(
    type: K,
    handler: (event: Extract<E, { _tag: K }>) => void,
  ): () => void;
  /** Subscribe to a typed Port. */
  subscribePort<T>(port: Port<T>, listener: (value: T) => void): () => void;
  /** Emit a value on a Port from outside a Cmd handler. */
  emitPort<T>(port: Port<T>, value: T): void;
  /**
   * Succeeds with the booted handle once boot completes. Fails with
   * `StoreFailed` when the saved state could not be restored (`"load"`) or the
   * initial save failed (`"save"`), and with a hand-written cell's declared
   * failure when a boot Cmd fails with one.
   */
  readonly ready: Effect.Effect<EffectRuntime<S, M, E, Err>, Err | StoreFailed>;
  /**
   * Stop the run: drain in-flight work, up to `disposeTimeoutMs`, stop its
   * Subs, flush the final State. `stop()` interrupts every handler still in
   * flight, so the limit is reached only by a handler that cannot be
   * interrupted. Closing the run's Scope stops the run the same way, and
   * `stop()` leaves that Scope open. So for a child under `spawn` the two
   * differ: `stop()` does not take the child out of the host's table or tell
   * the parent. Stop such a child with the `stop` helper.
   */
  stop(): Effect.Effect<void>;
}

/**
 * The Effect engine's booted handle. `ready` on a real run succeeds with an
 * {@link EffectRun}, which is one of these with `send`.
 */
export interface EffectRuntime<
  S,
  M extends { _tag: string },
  E extends { _tag: string } = never,
  Err = never,
> extends EffectBootingRuntime<S, M, E, Err> {
  /** The current State. Total. */
  getState(): S;
  readonly ready: Effect.Effect<EffectRuntime<S, M, E, Err>, Err | StoreFailed>;
  /** Succeeds once every dispatched Msg and its follow-ups are processed. */
  idle(): Effect.Effect<void>;
  /**
   * The saved terminal State, or `undefined` while its save is pending or failed.
   * Without a store, answers as soon as State is set. A run a failure closed
   * reads `undefined` here; `done()` says why.
   */
  result(): S | undefined;
  /**
   * Succeeds with the terminal State only once it is saved. When a failure
   * closes the run short of a terminal State, it fails with that failure, for
   * waiting and later callers: a failed terminal save with `StoreFailed`
   * (`operation: "save"`), a Sub failure with `SubFailed`, and a reducer throw
   * under the `stop` strategy with a defect, the thrown value itself. The defect
   * is outside the error channel, so `Effect.catchTags` does not see it and
   * `Effect.catchDefect` or the fiber's `Exit` does. The Msgs already in line
   * fold first, so one of them reaching a terminal State makes that State the
   * answer. A terminal State already saved keeps its answer whatever fails
   * after it. A `stop()` with no failure leaves this waiting. Without a store,
   * answers as soon as State is set.
   */
  done(): Effect.Effect<S, StoreFailed | SubFailed>;
}

/**
 * The handle `run` yields: an {@link EffectBootingRuntime} whose `ready` succeeds
 * with an {@link EffectRun}. It has no `send`: wait for `ready`.
 */
export interface EffectBootingRun<
  S,
  M extends { _tag: string },
  E extends { _tag: string } = never,
  Err = never,
> extends EffectBootingRuntime<S, M, E, Err> {
  readonly ready: Effect.Effect<EffectRun<S, M, E, Err>, Err | StoreFailed>;
}

/**
 * What an {@link EffectBootingRun}'s `ready` succeeds with: a booted
 * {@link EffectRuntime} with `send`, which puts a Msg on this run's line without
 * waiting for it. It fits anywhere an `EffectRuntime` is asked for.
 *
 * It also carries the run's line under a key tea does not export, which is how
 * `useRuntime` from `@kampus/tea/react` takes one.
 */
export interface EffectRun<
  S,
  M extends { _tag: string },
  E extends { _tag: string } = never,
  Err = never,
> extends EffectRuntime<S, M, E, Err>,
    Postable<S, M> {
  readonly ready: Effect.Effect<EffectRun<S, M, E, Err>, Err | StoreFailed>;
  /**
   * An Effect that puts `msg` on this run's line and succeeds at once. The
   * answer means queued, not handled: this run's step has not started, and any
   * result comes back later as its own Msg. So two machines can send to each
   * other from their Cmd handlers and neither stops.
   *
   * Nothing is checked or queued until the Effect runs, and running it twice
   * sends twice. One made before a `stop()` and run after it answers `"stopped"`.
   *
   * The answer is `"stopped"` for a run that is stopping or has stopped, else
   * `"no_cell"` when its current State has no cell for the Msg, else `"queued"`.
   * Msgs already in line have not folded yet, so a Msg that only a queued one
   * makes acceptable answers `"no_cell"`. It never fails.
   *
   * It is bound to its run: `const { send } = worker` and a spread of the handle
   * both keep working. It checks the State and not the shape of `msg`, so a host
   * validates a Msg that came from outside the program before sending it.
   *
   * What happens after `"queued"` is this run's. Two sends from one sender fold
   * in the order they ran. A failed save or a cell's failure goes to this run's
   * `onError`, never back to the sender. A `stop()` that gives up drops what is
   * still in line and counts it, per Msg type, in its `DrainTimeoutNotice`.
   *
   * A Msg whose cell is gone by its turn changes no State. Without a logged store
   * it is dropped without a word. A logged store has it on record already, so it
   * records the refusal too, and this run's `onError` gets the `NoCellError`
   * under `"follow-up"`.
   *
   * `dispatch` waits for the step and its handlers. Two hand-written waiting
   * `runtime.dispatch(...)` calls into each other, one from each machine's Cmd
   * handler, stop both machines, and tea has no lock-up detector. Use `send`
   * there.
   *
   * ```ts
   * const worker = yield* (yield* run(machine, handlers)).ready;
   * const answer = yield* worker.send({ _tag: "job", id });
   * ```
   */
  readonly send: (msg: M) => Effect.Effect<TellAnswer>;
}

/** Run a loop call, ending with the typed Exit its rejection maps to. */
function settled<A, Err>(
  call: () => Promise<A>,
): Effect.Effect<A, Err | Stopped | StoreFailed> {
  return Effect.flatten(
    Effect.promise(() =>
      call().then(
        (value) => Effect.succeed(value),
        (error: unknown) => exitOf<Err>(error),
      ),
    ),
  );
}

/**
 * Build the Effect handle over the loop's Promise one. A booted run is an object
 * of its own, so the booting handle never has a `send`, not even once boot is
 * done. The spread keeps the symbol-keyed probes.
 */
export function effectHandle<
  S,
  M extends { _tag: string },
  E extends { _tag: string },
  Err,
>(
  machine: Parameters<typeof tellRun>[0],
  loop: Runtime<S, M, E> &
    LiveWorkProbe &
    Postable<S, M> &
    WokeOwingProbe &
    InstalledStateRead<S>,
): EffectBootingRun<S, M, E, Err> &
  LiveWorkProbe &
  Postable<S, M> &
  InstalledStateRead<S> {
  const booting: Omit<EffectRun<S, M, E, Err>, "send"> &
    LiveWorkProbe &
    WokeOwingProbe &
    InstalledStateRead<S> = {
    [liveWork]: loop[liveWork],
    [wokeOwing]: loop[wokeOwing],
    [post]: loop[post],
    [installedState]: loop[installedState],
    dispatch: (msg, opts) => settled(() => loop.dispatch(msg, opts)),
    dispatchOnce: (msg, opts) => settled(() => loop.dispatchOnce(msg, opts)),
    subscribe: (listener) => loop.subscribe(listener),
    observe: (observer) => loop.observe(observer),
    onBoot: (handler) => loop.onBoot(handler),
    on: (type, handler) => loop.on(type, handler),
    subscribePort: (port, listener) => loop.subscribePort(port, listener),
    emitPort: (port, value) => loop.emitPort(port, value),
    getState: () => loop.getState(),
    result: () => loop.result(),
    // Boot never passes the dispatch gate, so `ready` never fails `Stopped`.
    // Suspended: `ready` is not built yet when this line runs.
    ready: Effect.suspend(() =>
      settled<unknown, Err>(() => loop.ready).pipe(Effect.as(ready)),
    ) as Effect.Effect<EffectRun<S, M, E, Err>, Err | StoreFailed>,
    // `idle` rejects only on a livelock, and `stop` never does.
    idle: () => Effect.promise(() => loop.idle()),
    done: () =>
      Effect.flatten(
        Effect.promise(() =>
          loop.done().then((state) => Effect.succeed(state), doneExitOf),
        ),
      ),
    stop: () => Effect.promise(() => loop.stop()),
  };
  const ready: EffectRun<S, M, E, Err> = {
    ...booting,
    send: (msg) => Effect.sync(() => tellRun<S, M>(machine, loop, msg)),
  };
  return booting;
}
