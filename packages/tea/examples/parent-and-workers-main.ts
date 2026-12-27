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
