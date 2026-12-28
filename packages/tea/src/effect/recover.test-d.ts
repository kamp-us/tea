/**
 * What the compiler says about recovery, on both engines: the declared cell keeps
 * its inferred Cmd, ctx and services, and a cell that declares nothing is refused
 * where it is written.
 */
import { Context, Effect } from "effect";
import { expectTypeOf } from "vitest";
import {
  type BuildService,
  buildKey,
  type Desk,
  deskMachine,
  deskStore,
  type StartBuild,
} from "../__fixtures__/build-desk";
import { defineMachine, type LoggedStore, Outcome } from "../index";
import type { Journal } from "../internal/journal";
import { memoryStore } from "../mem";
import * as promise from "../promise";
import * as effect from "./index";

declare const journal: Journal;
declare const service: BuildService;
const store = deskStore(journal);
const machine = deskMachine();

// === Promise: the cell keeps its contextual Cmd and ctx ===

promise.run(machine, {
  store,
  interpret: {
    start_build: promise.recover(
      async (cmd, { ok, err }) => {
        expectTypeOf(cmd).toEqualTypeOf<StartBuild>();
        return cmd.commit === ""
          ? err({ _tag: "refused" })
          : ok({ build: "b" });
      },
      {
        _tag: "query",
        key: buildKey,
        withinMs: 5_000,
        ask: async (cmd, { ok }, signal) => {
          expectTypeOf(cmd).toEqualTypeOf<StartBuild>();
          expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
          return { _tag: "settled", answer: ok({ build: "b" }) };
        },
      },
    ),
  },
});

// A handler that ignores its Cmd still gives the key its type.
promise.run(machine, {
  store,
  interpret: {
    start_build: promise.recover(async () => Outcome.ok({ build: "b" }), {
      _tag: "receipt",
      key: (cmd) => {
        expectTypeOf(cmd).toEqualTypeOf<StartBuild>();
        return cmd.request;
      },
    }),
  },
});

// One integration's cell, declared once and handed to a run as it is.
const shared = promise.recover(
  async (cmd: StartBuild) => service.start(buildKey(cmd), cmd),
  { _tag: "receipt", key: buildKey },
);
promise.run(machine, { store, interpret: { start_build: shared } });

promise.run(machine, {
  store,
  interpret: {
    // @ts-expect-error a cell on a log store says how it recovers
    start_build: async (cmd) => service.start(buildKey(cmd), cmd),
  },
});

promise.run(machine, {
  store,
  interpret: {
    start_build: promise.recover(async () => Outcome.ok({ build: "b" }), {
      _tag: "query",
      key: buildKey,
      withinMs: 5_000,
      // @ts-expect-error "not found" settles nothing: say `unknown` and why
      ask: async () => ({ _tag: "absent" }),
    }),
  },
});

promise.run(machine, {
  store,
  interpret: {
    start_build: promise.recover(async () => Outcome.ok({ build: "b" }), {
      _tag: "query",
      key: buildKey,
      withinMs: 5_000,
      // @ts-expect-error the answer is this Cmd's own outcome
      ask: async () => ({ _tag: "settled", answer: Outcome.ok(7) }),
    }),
  },
});

// An in-memory run, a snapshot store and no store ask for nothing new.
promise.run(machine, {
  interpret: { start_build: async (cmd) => service.start("k", cmd) },
});
promise.run(machine, {
  store: memoryStore<Desk>(),
  interpret: { start_build: async (cmd) => service.start("k", cmd) },
});

// === Effect: the services of the handler and of `ask` both reach the caller ===

class Builds extends Context.Service<Builds, BuildService>()("Builds") {}
class Lookup extends Context.Service<Lookup, BuildService>()("Lookup") {}

const both = effect.run(machine, {
  store,
  interpret: {
    start_build: effect.recover(
      (cmd) =>
        Effect.gen(function* () {
          expectTypeOf(cmd).toEqualTypeOf<StartBuild>();
          yield* Builds;
          return { build: cmd.commit };
        }),
      {
        _tag: "query",
        key: buildKey,
        withinMs: 5_000,
        ask: (cmd) =>
          Effect.gen(function* () {
            const answer = (yield* Lookup).find(buildKey(cmd), cmd);
            return answer === undefined
              ? { _tag: "unknown" as const, why: "not found" }
              : { _tag: "settled" as const, answer };
          }),
      },
    ),
  },
});
type ServicesOf<T> =
  T extends Effect.Effect<unknown, unknown, infer R> ? R : never;
expectTypeOf<Extract<ServicesOf<typeof both>, Builds | Lookup>>().toEqualTypeOf<
  Builds | Lookup
>();

const one = effect.run(machine, {
  store,
  interpret: {
    start_build: effect.recover(
      (cmd) => Effect.map(Builds, () => ({ build: cmd.commit })),
      { _tag: "receipt", key: buildKey },
    ),
  },
});
expectTypeOf<
  unknown extends ServicesOf<typeof one> ? true : false
>().toEqualTypeOf<false>();
expectTypeOf<Extract<ServicesOf<typeof one>, Lookup>>().toEqualTypeOf<never>();

effect.run(machine, {
  store,
  interpret: {
    // @ts-expect-error a cell on a log store says how it recovers
    start_build: () => Effect.succeed({ build: "b" }),
  },
});
effect.run(machine, {
  interpret: { start_build: () => Effect.succeed({ build: "b" }) },
});

// === A hand-written Cmd: the handler returns Msgs, and literals stay literal ===

type NoteMsg =
  | { readonly _tag: "go" }
  | {
      readonly _tag: "sent";
      readonly at: string;
      readonly via: { kind: "mail" | "sms"; to: string[] };
    };
type Post = { readonly _tag: "post"; readonly note: string };
const notes = defineMachine({
  types: {
    model: {} as { at: string },
    msg: {} as NoteMsg,
    cmd: {} as Post,
  },
  init: () => [{ at: "" }, []],
  update: { go: (s) => [s, []], sent: (s) => [s, []] },
});
declare const noteStore: LoggedStore<{ at: string }, NoteMsg, Post>;

promise.run(notes, {
  store: noteStore,
  interpret: {
    post: promise.recover(
      async (cmd) => ({
        _tag: "sent",
        at: cmd.note,
        via: { kind: "mail", to: [cmd.note] },
      }),
      {
        _tag: "query",
        key: (cmd) => cmd.note,
        withinMs: 5_000,
        ask: async (cmd) => ({
          _tag: "settled",
          answer: {
            _tag: "sent",
            at: cmd.note,
            via: { kind: "mail", to: [] },
          },
        }),
      },
    ),
  },
});
promise.run(notes, {
  store: noteStore,
  interpret: { post: promise.recover(async () => {}, { _tag: "repeat" }) },
});
promise.run(notes, {
  store: noteStore,
  interpret: {
    // @ts-expect-error the machine has no Msg "snet"
    post: promise.recover(async (cmd) => ({ _tag: "snet", at: cmd.note }), {
      _tag: "repeat",
    }),
  },
});
effect.run(notes, {
  store: noteStore,
  interpret: {
    post: effect.recover(
      (cmd) =>
        Effect.succeed({
          _tag: "sent",
          at: cmd.note,
          via: { kind: "sms", to: [] },
        }),
      { _tag: "repeat" },
    ),
  },
});
