/**
 * The Effect half of `src/agent/logged-prompt.test.ts`: a wake on this engine makes a released
 * writer's owed model call only while the run awaits it. It lives here because it imports
 * `effect`, which only this entry may do.
 */
import { Effect } from "effect";
import { describe, it } from "vitest";
import {
  answer,
  expectOwedCallKept,
  releasedLogs,
  wiredFor,
} from "../agent/fixtures/released-writer-wake";
import { run } from "./index";

describe("a call owed by a released writer's log, on the Effect engine", () => {
  it.each(
    releasedLogs,
  )("$writer ($prompt prompt), $tail, $stand", async (log) => {
    await expectOwedCallKept(log, async ({ store, onError, handed }) => {
      const wired = wiredFor();
      const options = {
        store,
        onError,
        interpret: {
          resilient_run: (cmd: { readonly key: string }) => {
            handed.push(cmd);
            return Effect.succeed({
              key: cmd.key,
              purpose: "act",
              output: answer,
            });
          },
          read: () => Effect.die("no document is owed"),
          compact_run: () => Effect.die("no summary is owed"),
          tool_rejected: () => Effect.die("no refusal is owed"),
        },
        subscribe: wired.subscribe,
      };
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const booting = yield* run(
              wired.machine as never,
              options as never,
            );
            const rt = yield* booting.ready;
            yield* rt.idle();
            yield* rt.stop();
          }),
        ) as Effect.Effect<void>,
      );
    });
  });
});
