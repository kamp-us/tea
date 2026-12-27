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
import { recover, run } from "./index";

/** The fakes only answer: calling one again does no harm. */
const REPEAT = { _tag: "repeat" } as const;

describe("a call owed by a released writer's log, on the Effect engine", () => {
  const wake: Wake = async ({ store, onError, handed, wired }) => {
    const options = {
      store,
      onError,
      interpret: {
        resilient_run: recover((cmd: { readonly key: string }) => {
          handed.push(cmd);
          return Effect.succeed({
            key: cmd.key,
            purpose: "act",
            output: answer,
          });
        }, REPEAT),
        read: recover(() => Effect.die("no document is owed"), REPEAT),
        compact_run: recover(
          (cmd: { readonly key: string; readonly id: string }) => {
            handed.push(cmd);
            const output = { summary: answer.content };
            return Effect.succeed({
              _tag: "compact_ok",
              key: cmd.key,
              id: cmd.id,
              result: { key: cmd.key, purpose: cmd.key, output },
              at: 3,
            });
          },
          REPEAT,
        ),
        tool_rejected: recover(() => Effect.die("no refusal is owed"), REPEAT),
      },
      subscribe: wired.subscribe,
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* run(wired.machine as never, options as never);
          const rt = yield* booting.ready;
          yield* rt.idle();
          yield* rt.stop();
        }),
      ) as Effect.Effect<void>,
    );
  };

  it.each(
    releasedLogs,
  )("$writer $lost ($prompt prompt), $tail, $stand", async (log) => {
    await expectOwedCallKept(log, wake);
  });

  it.each(
    releasedLogs,
  )("$writer $lost ($prompt prompt), $tail, $stand, woken for another request", async (log) => {
    await expectOwedCallKept(log, wake, "CHANGED");
  });

  it.each(
    unidentifiedLogs,
  )("0.40.1 (no call id), $lostIn, $tail, $stand: the wake is refused", async (log) => {
    await expectWakeRefused(log, wake);
  });

  // An app can hold two installs of tea: the agent built by one, and `run` and the store of the
  // other.
  describe("with the agent built by another install", () => {
    const otherAgent = async () => {
      vi.resetModules();
      const other = await import("../agent/fixtures/released-writer-wake");
      expect(other.wiredFor).not.toBe(wiredFor);
      return other.wiredFor;
    };

    it.each(
      releasedLogs,
    )("$writer $lost ($prompt prompt), $tail, $stand", async (log) => {
      await expectOwedCallKept(log, wake, "CHANGED", await otherAgent());
    });

    it.each(
      unidentifiedLogs,
    )("0.40.1 (no call id), $lostIn, $tail, $stand: the wake is refused", async (log) => {
      await expectWakeRefused(log, wake, await otherAgent());
    });
  });
});
