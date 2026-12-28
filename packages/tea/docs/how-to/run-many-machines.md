# Run many machines under one parent

tea runs one machine per `run`. It has no supervisor and no registry of runs,
and Elm has none either. A tree of machines is built from Effect scopes, `run`
from `@kampus/tea/effect`, and two helpers from the same entry:
[`spawn`](../reference/effect.md#spawn) starts a child in a scope of its own, and
[`stop`](../reference/effect.md#stop) stops one child. The parent's booted run
has [`send`](../reference/effect.md#EffectRun), which puts a notice on its line
without waiting for it.

This page starts workers under a parent. Each worker runs in a child scope of
the parent's scope, the host keeps a table of live workers by id, and the
parent gets a `child_stopped` Msg when a worker stops. The table, the ids and
the Msg names are yours. The helpers run the steps that race.

It needs the Effect engine: see
[Run a machine on the Effect engine](./run-on-the-effect-engine.md).

## 1. Write the machines

Both machines are plain tea and import nothing from Effect. The parent uses
the transitions form, so a `closed` parent has no cell for `child_stopped`.
Save them as `parent-and-workers.ts`.

```ts
import { defineMachine } from "@kampus/tea";

/** A child: counts the jobs it has done. */
export interface WorkerState {
  readonly done: number;
}

export type WorkerMsg = { readonly _tag: "job" };

export const worker = defineMachine({
  types: { model: {} as WorkerState, msg: {} as WorkerMsg },
  init: (loaded) => [loaded ?? { done: 0 }, []],
  update: {
    job: (s) => [{ done: s.done + 1 }, []],
  },
});

/** The parent: lists the children that stopped, until it closes. */
export type ParentState =
  | { readonly _tag: "open"; readonly stopped: readonly string[] }
  | { readonly _tag: "closed"; readonly stopped: readonly string[] };

export type ParentMsg =
  | { readonly _tag: "child_stopped"; readonly id: string }
  | { readonly _tag: "close" };

export const parent = defineMachine({
  types: { model: {} as ParentState, msg: {} as ParentMsg },
  init: (loaded) => [loaded ?? { _tag: "open", stopped: [] }, []],
  update: {
    open: {
      child_stopped: (s, m) => [{ ...s, stopped: [...s.stopped, m.id] }, []],
      close: (s) => [{ _tag: "closed", stopped: s.stopped }, []],
    },
    // A closed parent takes no Msg, so it has no cell for `child_stopped`.
    closed: {},
  },
});
```

## 2. Start each worker with `spawn`, and stop it with `stop`

This is host code, and it is yours to change. Save it beside the machines as
`parent-and-workers-effect.ts`.

```ts
import {
  type EffectBootingRuntime,
  type EffectRun,
  run,
  spawn,
  stop,
} from "@kampus/tea/effect";
import { Effect, type Scope } from "effect";
import {
  type ParentMsg,
  type ParentState,
  type WorkerMsg,
  type WorkerState,
  worker,
} from "./parent-and-workers";

/** A running child: its handle, and the scope that stops it. */
export interface Child {
  readonly run: EffectBootingRuntime<WorkerState, WorkerMsg>;
  readonly scope: Scope.Closeable;
}

/** The host's own table of live children, by id. tea keeps none. */
export type Children = Map<string, Child>;

/**
 * Start a worker in a child scope of `parentScope` and enrol it in
 * `children`. `stopWorker` stops that worker. Closing the parent's scope
 * stops every worker spawned under it.
 */
export const spawnWorker = (
  parentScope: Scope.Scope,
  parentRun: EffectRun<ParentState, ParentMsg>,
  children: Children,
  id: string,
): Effect.Effect<Child> =>
  spawn(parentScope, {
    start: (scope) =>
      Effect.map(run(worker, {}), (run): Child => ({ run, scope })),
    enrol: (child) => Effect.sync(() => children.set(id, child)),
    remove: Effect.sync(() => children.delete(id)),
    notify: parentRun.send({ _tag: "child_stopped", id }),
  });

/** Stop one worker. An id not in the table is a no-op. */
export const stopWorker = (
  children: Children,
  id: string,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const child = children.get(id);
    return child === undefined ? Effect.void : stop(child.scope);
  });
```

`spawn` forks a scope from `parentScope` and takes the host's four steps:

- **`start`** starts the child and returns what you keep for it. It runs with
  the child's scope provided, so `run(worker, {})` belongs to that scope and
  stops when it closes. `start` is also handed the scope. Keep it: it is what
  you hand to `stop`.
- **`enrol`** writes the child to your table.
- **`remove`** takes it out again. It runs when the child's scope closes,
  after the worker has stopped.
- **`notify`** runs after `remove`. Here it is `parentRun.send(msg)`, an Effect
  that puts `msg` on the parent's line when the parent's State has a cell for
  it, and returns at once. You make it when you call `spawn`, and it reads the
  parent when the child has stopped. `spawn` runs `notify` on a fiber nothing
  reads, so `notify` is typed to never fail. `send` carries no failure in its
  type, so it goes in bare. `parentRun` is an `EffectRun`, the handle `ready`
  gives you. The plain `EffectRuntime` has no `send`.

`stop(child.scope)` stops that one worker: its run stops, `remove` takes its
entry out and `notify` tells the parent. The table lookup is yours, so
`stopWorker` does it and then calls `stop`. Closing the parent's scope closes
every child forked from it, so the whole tree stops with it.

A worker whose Sub fails with an error it did not map to a Msg closes its own
child scope the same way, so `remove` and `notify` run. So does a worker whose
reducer throws under the default `stop` strategy: its Subs close, its final
save runs, and the parent hears `child_stopped`, with no call from you. The
parent's scope and the other workers stay up. That takes an `onError` on the
worker's `run`: with none, the default sink rethrows the failure and ends the
process, along with every run in it. The same goes for the parent.

## 3. Use it

This goes in a third file beside the other two, `parent-and-workers-main.ts`. It
imports `Scope` as a value and `Exit` with it, because it opens the parent's scope
and closes it. Run it with `Effect.runPromise(program)`.

```ts
import { run } from "@kampus/tea/effect";
import { Deferred, Effect, Exit, Scope } from "effect";
import { parent } from "./parent-and-workers";
import {
  type Children,
  spawnWorker,
  stopWorker,
} from "./parent-and-workers-effect";

export const program = Effect.gen(function* () {
  const parentScope = yield* Scope.make();
  const parentRun = yield* (yield* run(parent, {}).pipe(
    Scope.provide(parentScope),
  )).ready;
  const children: Children = new Map();

  const a = yield* spawnWorker(parentScope, parentRun, children, "a");
  yield* spawnWorker(parentScope, parentRun, children, "b");
  yield* (yield* a.run.ready).dispatch({ _tag: "job" });

  // Watch before the stop, so the notice cannot arrive unseen.
  const heardA = yield* Deferred.make<void>();
  parentRun.observe((_msg, state) => {
    if (state.stopped.includes("a")) Deferred.doneUnsafe(heardA, Exit.void);
  });

  // Stops worker "a". It returns before the parent has its notice.
  yield* stopWorker(children, "a");
  yield* Deferred.await(heardA);
  const state = parentRun.getState();

  // Stops worker "b", then the parent, which may stop before it hears of "b".
  yield* Scope.close(parentScope, Exit.void);
  return state;
});
// { _tag: "open", stopped: ["a"] }
```

Wait for the parent to have the notice before you close its scope. `stopWorker`
returns when the worker has stopped, and `notify` runs on a fiber of its own after
that. Close `parentScope` right away and the parent may stop first. The notice is
then answered `"stopped"`, and the parent never lists the worker. It may also arrive
in time, so do not count on either. `parentRun.idle()` is not that wait, because it can
finish before the notice is on the line.

The parent is not a worker. If the parent's own Sub fails, or its reducer
throws, only the parent's run stops. `parentScope` stays open, because you opened it, so the workers keep
running and `remove` and `notify` do not run. To stop the whole tree with the
parent, wait on `parentRun.done()` on a fiber of its own, and close `parentScope`
when it ends. Fork this right after the workers start:
`Effect.forkDetach(Effect.ensuring(Effect.ignore(parentRun.done()), Scope.close(parentScope, Exit.void)))`.

## 4. Do your own work between the fork and the run

A host often does more than start a run. This one gives every process its own
`Terminal` service, and its table says whether a process is `starting` or
`running`. That work goes in `start`, ahead of the run. It is a file of its
own beside `parent-and-workers.ts`.

```ts
import { Cmd, defineMachine } from "@kampus/tea";
import { type EffectRun, run, spawn, stop } from "@kampus/tea/effect";
import { Context, Effect, Layer, type Scope } from "effect";
import { z } from "zod";
import type { ParentMsg, ParentState } from "./parent-and-workers";

/** Write one line to the process's terminal. */
export const writeLine = Cmd.define("write_line", {
  input: z.object({ text: z.string() }),
  ok: z.object({}),
  err: ["closed"],
});

/** A child: counts the lines it wrote. */
export interface ProcessState {
  readonly written: number;
}

export type ProcessMsg = { readonly _tag: "input"; readonly text: string };

export const proc = defineMachine({
  types: { model: {} as ProcessState, msg: {} as ProcessMsg },
  cmds: [writeLine],
  init: (loaded) => [loaded ?? { written: 0 }, []],
  update: {
    input: (s, m) => [s, [writeLine({ text: m.text })]],
    write_line_ok: (s) => [{ written: s.written + 1 }, []],
    write_line_err: (s) => [s, []],
  },
});

/** One process's terminal. Every process gets its own. */
export class Terminal extends Context.Service<
  Terminal,
  {
    readonly write: (text: string) => Effect.Effect<void, { _tag: "closed" }>;
  }
>()("Terminal") {}

/** Boot one process. Needs a Scope and that process's Terminal. */
export const runProcess = run(proc, {
  interpret: {
    write_line: (cmd) =>
      Effect.gen(function* () {
        const terminal = yield* Terminal;
        yield* terminal.write(cmd.text);
        return {};
      }),
  },
});

/**
 * A child in the host's table. It is `starting` from the moment its scope is
 * forked until its run is up, so a lookup can tell the two apart.
 */
export type Process =
  | { readonly lifecycle: "starting" }
  | {
      readonly lifecycle: "running";
      readonly run: Effect.Success<typeof runProcess>;
      readonly scope: Scope.Closeable;
    };

/** The host's own table of processes, by id. tea keeps none. */
export type Processes = Map<string, Process>;

/**
 * Start a process under the parent with its own `terminal`. The host's work
 * between the fork and the run is in `start`: it marks the process
 * `starting`, then builds the process's services in the child's scope. A
 * build that fails or is interrupted closes that scope, which removes the
 * entry and tells the parent.
 */
export const spawnProcess = <E>(
  parentScope: Scope.Scope,
  parentRun: EffectRun<ParentState, ParentMsg>,
  processes: Processes,
  id: string,
  terminal: Layer.Layer<Terminal, E>,
): Effect.Effect<Process, E> =>
  spawn(parentScope, {
    start: (scope) =>
      Effect.gen(function* () {
        processes.set(id, { lifecycle: "starting" });
        const services = yield* Layer.build(terminal);
        const run = yield* Effect.provide(runProcess, services);
        return { lifecycle: "running", run, scope } satisfies Process;
      }),
    enrol: (process) => Effect.sync(() => processes.set(id, process)),
    remove: Effect.sync(() => processes.delete(id)),
    notify: parentRun.send({ _tag: "child_stopped", id }),
  });

/** Stop one running process. Any other id is a no-op. */
export const stopProcess = (
  processes: Processes,
  id: string,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const process = processes.get(id);
    return process?.lifecycle === "running" ? stop(process.scope) : Effect.void;
  });
```

`Layer.build(terminal)` builds the process's services in the child's scope, so
they are released when the process stops. If the build fails, `spawnProcess`
fails with the same error. If it is interrupted, the spawn ends there. Either
way `spawn` closes the child's scope, so `remove` deletes the `starting` entry
and `notify` tells the parent.

## What the helpers guarantee

You do not guard any of these in host code.

- **The table never holds a child whose scope has closed.** `spawn` runs the
  fork, the removal finalizer, `start` and `enrol` as one uninterruptible
  step. An interrupt waits for the step to finish, unless your own `start`
  marks a part of itself interruptible. A child whose scope closed before
  `enrol` is removed again. Tuval wrote these as separate steps and looked up
  dead children
  ([phoenix #7898](https://github.com/kamp-us/phoenix/issues/7898)).
- **Stopping a child never waits for the parent.** `notify` runs on a fiber of
  its own that the closing scope does not wait for. So a parent's Cmd handler
  can call `stop`, even though the parent's `dispatch` waits for that handler.
- **Stopping a child twice is safe.** The second `stop` succeeds and sends no
  second notice.
- **`send` promises queued, not handled.** It puts the Msg on the receiver's
  line and answers at once, before the receiver's step has run. A result comes
  back later as its own Msg. So a child can send to its parent from a Cmd handler,
  the parent can answer from its own, and neither stops. The Promise engine's
  booted run has
  [`send`](./run-on-the-promise-engine.md#4-send-to-another-machine-without-waiting)
  too, with the same three answers.
- **`send` says where the Msg stands, in three words.** `"stopped"` means the
  receiver is stopping or has stopped, so the Msg is not on the line, and it
  comes first. `"no_cell"` means the receiver's current State has no cell for it,
  so it is not on the line either. `"queued"` means it is. Tuval sent a notice the
  parent no longer took and logged an error per spawn
  ([phoenix #8927](https://github.com/kamp-us/phoenix/issues/8927)).
- **`send` reads the receiver when the Effect runs.** `worker.send(msg)` on its
  own checks and queues nothing. Make one, stop the run, then run it, and the
  answer is `"stopped"`. Run it twice and it sends twice.
- **Only the handle `ready` gives has `send`.** That is an `EffectRun`. The handle
  straight from `run` has none, with a store or without one, and neither does an
  `EffectRuntime` built by hand. `send` is bound to its run and reads that run's
  own machine, so `const { send } = worker` and a spread of the run both work.
- **Two sends from one sender fold in the order they ran.**
- **A Msg whose cell is gone by its turn never changes the State.** Without a
  logged store it is dropped without a word, with or without an `onError`.
- **A failed save of the receiver reaches the receiver's `onError`.** It does
  not come back to the sender, and `spawn` does not report it.

These stay yours:

- **A logged receiver reports a Msg whose cell is gone by its turn.** With a
  store such as `eventSourcedStore`, the log records the refusal and the
  receiver's `onError` gets a `NoCellError` under `"follow-up"`. Pass an `onError`
  there: the default sink rethrows it, which ends the process.
- **`"no_cell"` reads the State as it is now.** Msgs already on the line have
  not folded yet. A Msg that only a queued one makes acceptable answers
  `"no_cell"`, so wait for the first one's result before sending the second.
- **A result belongs to a request.** `dispatch` can settle while the work it
  asked another machine for is still going. Keep the request's id in the State
  that waits and declare it as the machine's `identity`, so another request's
  answer is dropped before `update` runs. See
  [Ignore an answer that arrives too late](./ignore-a-late-answer.md). Making ids,
  deciding who may send, and retrying are your host's.
- **Check what comes from outside.** `send` reads the State, not the shape of the
  Msg. Validate a value from outside the program before you send it. Hand a caller
  that may send one Msg a callback typed for that Msg alone, such as
  `(msg: Place) => Effect.Effect<TellAnswer>`. The run's own `send` fits it, and
  a reply you add to the run's Msgs later does not reach that caller.
- **A Cmd handler ends in a Msg or nothing.** End one that only sends with
  `Effect.asVoid(parentRun.send(msg))`.
- **`idle()` and `dispatch` speak for one run.** A machine waiting on a Msg
  from another run looks quiet to its own `idle()`. Wait for its State, or use
  `done()` with a `terminal`.
- **Two hand-written waiting `dispatch` calls into each other can still stop
  both machines.** A step ends only when its Cmd handlers return, and `dispatch`
  waits for the receiver's step. A handler in each machine waiting on the other
  is a ring, and tea has no lock-up detector. Use `send` there.

Stop a child with `stop`, or by closing its scope. `child.run.stop()` is not
one of them: it stops the run and leaves the scope open, so the entry stays in
your table and the parent is not told.

`remove` also runs for a child that never reached `enrol`, so write it to be
safe on an id the table does not hold. `Map.delete` is.

The page's examples are `examples/parent-and-workers.ts`,
`examples/parent-and-workers-effect.ts`, `examples/parent-and-workers-main.ts` and
`examples/process-tree-effect.ts`.

## Upgrade from `tell`

`tell` is gone from `@kampus/tea/effect`. The run knows its own machine, so drop
the first argument and call the run `ready` gives:

| Before | After |
|---|---|
| `yield* tell(parent, parentRun, msg)` | `yield* parentRun.send(msg)` |
| `notify: tell(parent, parentRun, msg)` | `notify: parentRun.send(msg)` |

It is still an Effect that checks and queues when it runs. The three answers and
`TellAnswer` are unchanged.

- `ready` now succeeds with an object of its own, not the handle `run` yielded. If
  you compare handles or key a `Map` by one, use the ready run throughout.
- A handle cast past its type, such as `{} as EffectRun<S, M>`, used to give an
  Effect that died with tea's own "needs a run handle" error. It has no `send`
  now, so the call throws JavaScript's `TypeError` at once, before there is an
  Effect. `Effect.exit` around the result does not catch it.
