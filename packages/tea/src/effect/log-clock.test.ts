import { Effect, Exit, Scope } from "effect";
import {
  clockMachine,
  logClockContract,
} from "../internal/persistence/log-clock.fixture";
import { run } from "./index";

logClockContract("Effect", async (store, opts) => {
  const scope = Scope.makeUnsafe();
  const boot = await Effect.runPromise(
    run(clockMachine, {
      ...opts,
      store,
      interpret: { left: () => Effect.void, right: () => Effect.void },
    }).pipe(Scope.provide(scope)),
  );
  const live = await Effect.runPromise(boot.ready);
  return {
    getState: () => live.getState(),
    dispatch: (msg, options) => Effect.runPromise(live.dispatch(msg, options)),
    stop: async () => {
      await Effect.runPromise(live.stop());
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
});
