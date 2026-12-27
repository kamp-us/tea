/**
 * Helpers for running child machines under a parent on the Effect engine
 * (#556, ruling R1.1 of #554).
 *
 * tea still runs one machine per `run` and keeps no table of runs (#312). A
 * host that builds a tree of runs keeps its own table, ids and Msg names, and
 * hands the steps that race to these functions: `spawn` starts a child and
 * enrols it as one step, and `stop` stops one child. A child reaches its parent
 * through the parent run's own `send`.
 */

import { Effect, Exit, Scope } from "effect";

/**
 * The host's own steps of a {@link spawn}. The host owns the table of
 * children, their ids and the parent's Msg names; `spawn` owns the order the
 * steps run in and keeps an interrupt from landing between them.
 */
export interface SpawnSteps<A, E = never, R = never> {
  /**
   * Start the child and return what the host keeps for it. It runs with the
   * child's scope provided, so a `run(machine, opts)` in it belongs to that
   * scope, and so does anything else it acquires. `scope` is the same scope,
   * for a host that keeps it to stop the child with `stop`. A failure
   * closes the child's scope, which runs `remove` and `notify`.
   */
  readonly start: (scope: Scope.Closeable) => Effect.Effect<A, E, R>;
  /** Add the started child to the host's table. */
  readonly enrol: (child: A) => Effect.Effect<unknown>;
  /**
   * Take the child out of the host's table. It runs when the child's scope
   * closes, after its run has stopped, whether or not `enrol` ran, so it must
   * be safe on a child the table does not hold.
   */
  readonly remove: Effect.Effect<unknown>;
  /**
   * Say the child stopped, usually the parent run's `send`. It runs
   * after `remove`, on a fiber of its own that the closing scope never waits
   * for, so even a step that does wait cannot hold the close.
   *
   * It cannot fail: nothing reads that fiber, so the step itself handles what
   * its notice can fail with. A `send` has nothing to handle, and it checks the
   * parent when this step runs, not when it is made. Only the handle the parent's
   * `ready` gave has one. A defect in this step is not observed by `spawn` and ends
   * the fiber unseen.
   */
  readonly notify: Effect.Effect<unknown>;
}

const spawnedScopes = new WeakMap<Scope.Scope, Scope.Closeable>();

/**
 * The child scope `spawn` forked, when `scope` is one: the host's unit of work,
 * so a run inside it that a Sub failure or a reducer throw under `stop` stops
 * closes it, and `remove` and `notify` run (ADR 0033). Every other Scope
 * belongs to whoever opened it.
 */
export const spawnedScope = (scope: Scope.Scope): Scope.Closeable | undefined =>
  spawnedScopes.get(scope);

/**
 * Start a child in a scope forked from `parentScope` and enrol it in the
 * host's table, as one uninterruptible step. Stop a child with `stop`,
 * or by closing its scope; closing `parentScope` stops every child spawned
 * under it.
 *
 * What it guarantees, with no guard in host code:
 *
 *   - the table never holds a child whose scope has closed. The fork, the
 *     removal finalizer, `start` and `enrol` all happen or none do, and a
 *     child whose scope closed before `enrol` is removed again;
 *   - closing a child never waits for the parent. `notify` runs on a detached
 *     fiber, so a parent Cmd handler can stop a child;
 *   - `remove` runs after the child's run has stopped.
 *
 * Nothing reads the fiber `notify` runs on, so `spawn` reports no failure of
 * it and `notify` is typed to have none. A `send` carries no failure, and a
 * failed save of the parent reaches the parent's own `onError`. A defect in
 * `notify` ends that fiber unseen.
 *
 * A child whose run fails stops the same way, with no host call: a Sub failure
 * the Sub did not map to a Msg, or a reducer throw under the default `stop`
 * strategy, closes the child's scope, so `remove` and `notify` run.
 *
 * `child.run.stop()` is not one of the two ways to stop a child. It stops the
 * run and leaves the scope open, so the entry stays in the table and the
 * parent is not told.
 *
 * ```ts
 * const child = yield* spawn(parentScope, {
 *   start: (scope) =>
 *     Effect.map(run(worker, {}), (run) => ({ run, scope })),
 *   enrol: (child) => Effect.sync(() => children.set(id, child)),
 *   remove: Effect.sync(() => children.delete(id)),
 *   notify: parentRun.send({ _tag: "child_stopped", id }),
 * });
 * ```
 */
export const spawn = <A, E = never, R = never>(
  parentScope: Scope.Scope,
  steps: SpawnSteps<A, E, R>,
): Effect.Effect<A, E, Exclude<R, Scope.Scope>> =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const scope = yield* Scope.fork(parentScope);
      spawnedScopes.set(scope, scope);
      // Added before `start`, so it runs after everything `start` put in the
      // scope has been released, the child's run included.
      yield* Scope.addFinalizer(
        scope,
        Effect.andThen(steps.remove, Effect.forkDetach(steps.notify)),
      );
      const child = yield* steps.start(scope).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
      yield* steps.enrol(child);
      // A scope that closed under `start` ran `remove` before `enrol`.
      if (scope.state._tag === "Closed") yield* steps.remove;
      return child;
    }),
  );

/**
 * Stop one child that `spawn` started. `scope` is the child's scope,
 * the one its `start` was handed.
 *
 * It closes that scope, so the child's run stops, `remove` takes the entry
 * out of the host's table and `notify` tells the parent. It does not wait for
 * `notify`, so a parent Cmd handler can call it. Stopping a child that has
 * already stopped succeeds and sends no second notice.
 *
 * ```ts
 * yield* stop(child.scope);
 * ```
 */
export const stop = (scope: Scope.Closeable): Effect.Effect<void> =>
  Scope.close(scope, Exit.void);
