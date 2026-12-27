// Type-level test for #639 and #782: `send` on the Promise engine answers with
// one of three words and nothing else, takes one Msg of the run's own union, and
// is only on the handle `ready` gives, or a spread of one. Compiled by
// `pnpm typecheck`; every `@ts-expect-error` must sit on a line that fails.

import { expectTypeOf } from "vitest";
import {
  type LineMsg,
  type LineState,
  line,
  ping,
} from "../__fixtures__/answering-machines";
import type { BootingRuntime, Runtime } from "../runtime-types";
import { noopRuntime } from "../testing";
import type * as entry from "./index";
import { type BootingRun, type Run, run, type TellAnswer } from "./index";

// @ts-expect-error `tell` is gone from this entry: a ready run has `send`
type Gone = typeof entry.tell;

declare const booted: Runtime<LineState, LineMsg>;
declare const booting: BootingRuntime<LineState, LineMsg>;
declare const fromRun: BootingRun<LineState, LineMsg>;
declare const fromReady: Run<LineState, LineMsg>;

const answer: TellAnswer = fromReady.send(ping("a"));
const words: "queued" | "stopped" | "no_cell" = answer;

// A handle from `ready`, a spread of one, and `send` on its own.
const handlers = { interpret: { wait: async () => {} } };
(await run(line, handlers).ready).send(ping("a"));
const wrapped = { ...fromReady, label: "wrapped" };
wrapped.send(ping("a"));
const { send } = fromReady;
send(ping("a"));

// @ts-expect-error a booting handle has no `send`: wait for `ready`
run(line, handlers).send(ping("a"));

// @ts-expect-error a booting handle has no `send`: wait for `ready`
fromRun.send(ping("a"));

// @ts-expect-error a spread of a booting handle has none either
({ ...fromRun }).send(ping("a"));

// @ts-expect-error `noopRuntime` has no line
noopRuntime<LineState, LineMsg>().send(ping("a"));

// @ts-expect-error a `Runtime` not known to come from `ready` has no `send`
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

// A checkout page may place an order. The shipping replies are its owner's own
// business, so the page is handed a callback that names `place` alone.
type Place = { readonly _tag: "place"; readonly orderId: string };
type Booked = { readonly _tag: "shipping_booked"; readonly orderId: string };
type Delayed = { readonly _tag: "shipping_delayed"; readonly orderId: string };
type Checkout = (msg: Place) => TellAnswer;
declare const owner: Run<LineState, Place | Booked>;
declare const ownerWithOneMoreReply: Run<LineState, Place | Booked | Delayed>;

const checkouts: readonly Checkout[] = [owner.send, ownerWithOneMoreReply.send];
for (const checkout of checkouts) {
  checkout({ _tag: "place", orderId: "o-1" });
  // @ts-expect-error a shipping reply is not the page's to send
  checkout({ _tag: "shipping_booked", orderId: "o-1" });
  // @ts-expect-error nor is one the owner gained later
  checkout({ _tag: "shipping_delayed", orderId: "o-1" });
}
// The page's words are its callback's, whatever the owner's union grows to.
expectTypeOf<Parameters<Checkout>[0]["_tag"]>().toEqualTypeOf<"place">();
expectTypeOf(ownerWithOneMoreReply.send)
  .parameter(0)
  .toEqualTypeOf<Place | Booked | Delayed>();

// @ts-expect-error a run of a narrower Msg union does not take the wider one
const widerThanItsRun: (msg: LineMsg | { _tag: "other" }) => TellAnswer = send;

// A fake typed as the host's `Runtime` stays valid as one, and a real handle
// still fits where a `Runtime` is asked for.
const fake: Runtime<LineState, LineMsg> = noopRuntime<LineState, LineMsg>();
const widened: Runtime<LineState, LineMsg> = fromReady;
const widenedBooting: BootingRuntime<LineState, LineMsg> = fromRun;

void [words, fake, widened, widenedBooting, widerThanItsRun];
export type { Gone };
