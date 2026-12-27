// Type-level test for #639 and #782: `send` on the Effect engine gives an Effect
// of one of three words that cannot fail and needs no service, takes one Msg of
// the run's own union, and is only on the handle `ready` gives, or a spread of
// one. Compiled by `pnpm typecheck`; every `@ts-expect-error` must sit on a line
// that fails.

import { Effect } from "effect";
import { expectTypeOf } from "vitest";
import {
  type LineMsg,
  type LineState,
  line,
  ping,
  type RingChildMsg,
} from "../__fixtures__/answering-machines";
import type { TellAnswer as PromiseAnswer } from "../promise";
import { useRuntime } from "../react";
import type * as entry from "./index";
import {
  type EffectBootingRun,
  type EffectBootingRuntime,
  type EffectRun,
  type EffectRuntime,
  run,
  type TellAnswer,
} from "./index";

// @ts-expect-error `tell` is gone from this entry: a ready run has `send`
type Gone = typeof entry.tell;

declare const booted: EffectRuntime<LineState, LineMsg>;
declare const booting: EffectBootingRuntime<LineState, LineMsg>;
declare const fromRun: EffectBootingRun<LineState, LineMsg>;
declare const fromReady: EffectRun<LineState, LineMsg>;

// Three words, no failure and no service.
expectTypeOf(fromReady.send(ping("a"))).toEqualTypeOf<
  Effect.Effect<"queued" | "stopped" | "no_cell", never, never>
>();
// The same answer type on both engines.
expectTypeOf<TellAnswer>().toEqualTypeOf<PromiseAnswer>();

// A handle from `ready`, a spread of one, and `send` on its own.
const handlers = { interpret: { wait: () => Effect.void } };
const program = Effect.gen(function* () {
  const starting = yield* run(line, handlers);
  // @ts-expect-error a booting handle has no `send`: wait for `ready`
  starting.send(ping("a"));
  return yield* (yield* starting.ready).send(ping("a"));
});
const { send } = fromReady;
void [program, { ...fromReady, label: "x" }.send(ping("a")), send(ping("a"))];

// @ts-expect-error a booting handle has no `send`: wait for `ready`
fromRun.send(ping("a"));

// @ts-expect-error a spread of a booting handle has none either
({ ...fromRun }).send(ping("a"));

// @ts-expect-error an `EffectRuntime` not known to come from `ready` has no `send`
booted.send(ping("a"));

// @ts-expect-error a booting handle has no `send`: wait for `ready`
booting.send(ping("a"));

// @ts-expect-error a Msg outside the machine's union
fromReady.send({ _tag: "unknown" });

// @ts-expect-error a Msg with a field of the wrong type
fromReady.send({ _tag: "ping", name: 1 });

// @ts-expect-error a Msg with a field missing
fromReady.send({ _tag: "ping" });

// @ts-expect-error no Msg
fromReady.send();

// @ts-expect-error one Msg and nothing else
fromReady.send(ping("a"), ping("b"));

// @ts-expect-error the removed `tell`'s arguments: the run knows its machine
fromReady.send(line, fromReady, ping("a"));

declare const fromOutside: unknown;
// @ts-expect-error a value from outside the program is validated first
fromReady.send(fromOutside);

// A handler's own answer is a Msg or nothing, so an answer is dropped on purpose.
run(line, { interpret: { wait: () => Effect.asVoid(send(ping("a"))) } });
// @ts-expect-error `send`'s answer is not a Msg
run(line, { interpret: { wait: () => send(ping("a")) } });

// A caller that may only `ping` is handed a callback that names `ping` alone.
// The run's other Msgs are its owner's own business.
type PingOnly = (
  msg: Extract<LineMsg, { _tag: "ping" }>,
) => Effect.Effect<TellAnswer>;
declare const ownerWithMoreMsgs: EffectRun<LineState, LineMsg | RingChildMsg>;

const callbacks: readonly PingOnly[] = [fromReady.send, ownerWithMoreMsgs.send];
for (const callback of callbacks) {
  callback({ _tag: "ping", name: "a" });
  // @ts-expect-error a private Msg is not the caller's to send
  callback({ _tag: "close" });
  // @ts-expect-error nor is one the owner gained later
  callback({ _tag: "answer", round: 1 });
}
// The caller's words are its callback's, whatever the owner's union grows to.
expectTypeOf<Parameters<PingOnly>[0]["_tag"]>().toEqualTypeOf<"ping">();
expectTypeOf(ownerWithMoreMsgs.send)
  .parameter(0)
  .toEqualTypeOf<LineMsg | RingChildMsg>();

// @ts-expect-error a run of a narrower Msg union does not take the wider one
const widerThanItsRun: (
  msg: LineMsg | { _tag: "other" },
) => Effect.Effect<TellAnswer> = send;

// `useRuntime` takes a ready run of this engine, whose `dispatch` is an Effect.
const useReadyRun = () => useRuntime(fromReady);

void [widerThanItsRun, useReadyRun];
export type { Gone };
