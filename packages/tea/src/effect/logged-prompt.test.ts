/**
 * The Effect half of `src/agent/logged-prompt.test.ts`: a wake on this engine makes a released
 * writer's owed model call only while the run awaits it, and refuses one logged with no id. It
 * lives here because it imports `effect`, which only this entry may do.
 */
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  answer,
  expectOwedCallKept,
  expectWakeRefused,
  releasedLogs,
  unidentifiedLogs,
  type Wake,
  wiredFor,
} from "../agent/fixtures/released-writer-wake";
import { run } from "./index";

describe("a call owed by a released writer's log, on the Effect engine", () => {
  const wakeOn =
    (engine: typeof run): Wake =>
    async ({ store, onError, handed, input }) => {
      const wired = wiredFor(input);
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
            const booting = yield* engine(
              wired.machine as never,
              options as never,
            );
            const rt = yield* booting.ready;
            yield* rt.idle();
            yield* rt.stop();
          }),
        ) as Effect.Effect<void>,
      );
    };
  const wake = wakeOn(run);

  it.each(
    releasedLogs,
  )("$writer ($prompt prompt), $tail, $stand", async (log) => {
    await expectOwedCallKept(log, wake);
  });

  it.each(
    releasedLogs,
  )("$writer ($prompt prompt), $tail, $stand, woken for another request", async (log) => {
    await expectOwedCallKept(log, wake, "CHANGED");
  });

  it.each(
    unidentifiedLogs,
  )("0.40.1 (no call id), $lostIn, $tail, $stand: the wake is refused", async (log) => {
    await expectWakeRefused(log, wake);
  });

  it.each(
    unidentifiedLogs,
  )("0.40.1 (no call id), $lostIn, $tail, $stand: an engine from another install refuses too", async (log) => {
    vi.resetModules();
    const other = await import("./index");
    expect(other.run).not.toBe(run);
    await expectWakeRefused(log, wakeOn(other.run));
  });
});
