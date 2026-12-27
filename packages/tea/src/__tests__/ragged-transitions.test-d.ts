// Type-level test for the ragged transitions table (#203) — a cell is
// OPTIONAL, a row is NOT. Compiled by `pnpm typecheck` (tsc over `src/**`
// includes `*.test-d.ts`). No runtime assertions: every `@ts-expect-error` MUST
// sit on a line that genuinely fails to type-check, so a regression that
// re-requires every cell — or one that stops requiring a row — fails the
// package on the now-unused directive.
//
// The contract: a missing cell is a DECLARED REFUSAL the runtime answers with
// `NoCellError`, so the type level has to let an author leave it out. A missing
// row is still a compile error, because adding a phase to `S` is an obligation
// to say what it does. `ExhaustiveTransitions` buys the old floor back per
// machine, and the fourth argument of `Transitions` buys back single cells.

import { z } from "zod";
import {
  Cmd,
  type CmdOf,
  defineMachine,
  type ExhaustiveTransitions,
  type Reducer,
  type Settled,
  type Transitions,
} from "../index";
import { run } from "../promise";

type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "brewing"; readonly ms: number }
  | { readonly _tag: "done"; readonly cups: number };

type Msg =
  | { readonly _tag: "insert_coin" }
  | { readonly _tag: "brew" }
  | { readonly _tag: "tick" }
  | { readonly _tag: "collect" };

// ── 1. the ragged table: only the cells this machine needs ──────────────────
//
// 3 states × 4 messages is 12 cells under the old floor; this machine declares
// 4, and `done` accepts exactly one message. Both arguments still narrow: `s`
// is the `brewing` member (it has `.ms`), never the whole union.

const ragged: Transitions<State, Msg, never> = {
  idle: {
    insert_coin: () => [{ _tag: "brewing", ms: 0 }, []],
  },
  brewing: {
    tick: (s) =>
      s.ms >= 900
        ? [{ _tag: "done", cups: 1 }, []]
        : [{ _tag: "brewing", ms: s.ms + 100 }, []],
  },
  done: {
    collect: () => [{ _tag: "idle" }, []],
  },
};

defineMachine<State, Msg, never, never, unknown>({
  init: (loaded) => [loaded ?? { _tag: "idle" }, []],
  update: ragged,
});

// ── 2. an EMPTY row is how a state that accepts nothing is declared ─────────

const terminal: Transitions<State, Msg, never> = {
  idle: { insert_coin: () => [{ _tag: "brewing", ms: 0 }, []] },
  brewing: { tick: (s) => [s, []] },
  // Reachable, and it takes no message at all.
  done: {},
};
void terminal;

// ── 3. a MISSING ROW is still a compile error ───────────────────────────────
//
// A missing ROW is reported at the annotated binding, not inside the literal,
// so the directive sits on the declaration.

// @ts-expect-error — `done` has no row; a phase must say what it does.
const rowless: Transitions<State, Msg, never> = {
  idle: { insert_coin: () => [{ _tag: "brewing", ms: 0 }, []] },
  brewing: {},
};
void rowless;

// ── 4. an UNKNOWN message key is still refused ──────────────────────────────

const typo: Transitions<State, Msg, never> = {
  // @ts-expect-error — `insert_token` is not a Msg type; optional cells do not
  // make the key set open.
  idle: { insert_token: () => [{ _tag: "idle" as const }, []] },
  brewing: {},
  done: {},
};
void typo;

// ── 5. every settled Msg of every Cmd may be handled anywhere, nowhere ──────
//
// `grind_ok` / `grind_err` are derived from `cmds` and never spelled in `Msg`.
// They are handled in `brewing` only — no other row has to absorb them, which
// is the criterion the old floor could not meet.

const grind = Cmd.define("grind", {
  input: z.object({ beans: z.number() }),
  ok: z.object({ grams: z.number() }),
  err: ["jammed"],
});
type GrindCmd = CmdOf<typeof grind>;
type GrindSettled = Settled<typeof grind>;

const withCmds: Transitions<State, Msg | GrindSettled, GrindCmd> = {
  idle: {
    insert_coin: () => [{ _tag: "brewing", ms: 0 }, [grind({ beans: 12 })]],
  },
  brewing: {
    grind_ok: (_s, msg) => [{ _tag: "done", cups: msg.value.grams }, []],
    grind_err: () => [{ _tag: "idle" }, []],
  },
  done: {},
};

const grinder = defineMachine({
  types: { model: {} as State, msg: {} as Msg },
  cmds: [grind],
  init: (loaded: State | null) => [loaded ?? { _tag: "idle" as const }, []],
  update: withCmds,
});
void run(grinder, {
  interpret: {
    grind: async (c, ctx) => ctx.ok({ grams: c.beans * 2 }),
  },
});

// ── 6. `ExhaustiveTransitions` keeps the old floor, opt-in ──────────────────

const full: ExhaustiveTransitions<State, Msg, never> = {
  idle: {
    insert_coin: () => [{ _tag: "brewing", ms: 0 }, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
    collect: (s) => [s, []],
  },
  brewing: {
    insert_coin: (s) => [s, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
    collect: (s) => [s, []],
  },
  done: {
    insert_coin: (s) => [s, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
    collect: () => [{ _tag: "idle" }, []],
  },
};

// An exhaustive table is an ordinary transitions table to `defineMachine` —
// the annotation is the author's floor, not a second form.
defineMachine<State, Msg, never, never, unknown>({
  init: (loaded) => [loaded ?? { _tag: "idle" }, []],
  update: full,
});

const holed: ExhaustiveTransitions<State, Msg, never> = {
  idle: {
    insert_coin: () => [{ _tag: "brewing", ms: 0 }, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
    collect: (s) => [s, []],
  },
  brewing: {
    insert_coin: (s) => [s, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
    collect: (s) => [s, []],
  },
  // @ts-expect-error — `collect` is missing; the opt-in floor still demands
  // every cell.
  done: {
    insert_coin: (s) => [s, []],
    brew: (s) => [s, []],
    tick: (s) => [s, []],
  },
};
void holed;

// ── 7. the reducer form still resolves to the reducer overload ──────────────
//
// Optional cells weaken `Transitions`, and that overload is declared FIRST. A
// flat reducer table must still bind the reducer form — every cell required,
// narrowed against the whole Msg union rather than a row.

type Flat = { readonly _tag: "counting"; readonly n: number };
type FlatMsg =
  | { readonly _tag: "bump"; readonly by: number }
  | { readonly _tag: "reset" };

const reducer: Reducer<Flat, FlatMsg, never> = {
  bump: (s, m) => [{ ...s, n: s.n + m.by }, []],
  reset: (s) => [{ ...s, n: 0 }, []],
};

defineMachine<Flat, FlatMsg, never, never, unknown>({
  init: (loaded) => [loaded ?? { _tag: "counting", n: 0 }, []],
  update: reducer,
});

// @ts-expect-error — `reset` is missing; the reducer form is still total.
const partialReducer: Reducer<Flat, FlatMsg, never> = {
  bump: (s, m) => [{ ...s, n: s.n + m.by }, []],
};
void partialReducer;

// ── 8. the fourth argument requires the cells it names, and only those ──────

const promised = {
  idle: {},
  brewing: {},
  done: {
    collect: (s, msg) => {
      const tag: "collect" = msg._tag;
      void tag;
      return [{ _tag: "done", cups: s.cups - 1 }, []];
    },
  },
} satisfies Transitions<State, Msg, never, { done: "collect" }>;

const moved = {
  idle: { collect: () => [{ _tag: "idle" }, []] },
  brewing: {},
  // @ts-expect-error — `done` owes both; a `collect` in another row is not one.
  done: { tick: (s) => [s, []] },
} satisfies Transitions<State, Msg, never, { done: "collect" | "tick" }>;
void moved;

// A union of promises owes what each member names, here a group of states too.
const union = {
  // @ts-expect-error — `insert_coin` is missing.
  idle: {},
  // @ts-expect-error — `undefined` is not a cell.
  brewing: { collect: undefined },
  // @ts-expect-error — `collect` is missing.
  done: {},
} satisfies Transitions<
  State,
  Msg,
  never,
  { idle: "insert_coin" } | Record<"brewing" | "done", "collect">
>;
void union;

const openMsg = {
  idle: {},
  brewing: {},
  // @ts-expect-error — `collect` is missing, though Msg's tag is any string.
  done: {},
} satisfies Transitions<State, { _tag: string }, never, { done: "collect" }>;
void openMsg;

// ── 9. a promising table is an ordinary table, and not the reverse ──────────

const collects: Transitions<State, Msg, never, { done: "collect" }> = promised;
const fromTable = defineMachine({
  init: (loaded: State | null) => [loaded ?? { _tag: "idle" as const }, []],
  update: collects,
});
const inferredInit: (loaded: State | null, ctx: unknown) => unknown =
  fromTable.init;
void inferredInit;

const ordinary: Transitions<State, Msg, never> = collects;
// @ts-expect-error — `ordinary` no longer says `done` handles `collect`.
const remembers: typeof collects = ordinary;
void remembers;
// TypeScript counts this union as equal to `{ done: "collect" }`; the cell it
// adds is owed all the same.
type AndTick = { done: "collect" } | { done: "collect"; idle: "tick" };
// @ts-expect-error — `idle` may lack `tick`.
const adds: Transitions<State, Msg, never, AndTick> = collects;
void adds;

// With nothing promised, a table generic in its Msg still takes empty rows.
export function emptyRows<M extends { _tag: string }>(): Transitions<
  State,
  Msg | M,
  never
> {
  return { idle: {}, brewing: {}, done: {} };
}

// ── 10. a promise names real states and real messages ───────────────────────

type NoMsg = Extract<Msg["_tag"], `${string}_ok`>;
export type Promises = [
  // A filter that selects nothing requires nothing.
  Transitions<State, Msg, never, Record<never, never> | { done: NoMsg }>,
  // @ts-expect-error — a bare message tag names no state.
  Transitions<State, Msg, never, "collect">,
  // @ts-expect-error — `undefined` is not a message.
  Transitions<State, Msg, never, { done: undefined }>,
  // @ts-expect-error — `dnoe` is not a state, whatever it asks for.
  Transitions<State, Msg, never, { dnoe: never }>,
  // @ts-expect-error — an empty promise does not hide the bad one beside it.
  Transitions<State, Msg, never, Record<never, never> | { dnoe: "tick" }>,
  Transitions<
    State,
    Msg,
    never,
    // @ts-expect-error — nor does a valid one; `tik` is not a message.
    { done: "tick" } | { done: "tick"; idle: "tik" }
  >,
];
