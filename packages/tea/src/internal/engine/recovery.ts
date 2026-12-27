/**
 * What a restart may do with an operation whose reply never came back.
 *
 * A logged run writes an owed Cmd before its handler starts, so a wake can find
 * work that may already have reached the outside world. Nothing on the log says
 * whether it did. Only the integration that owns the receiver knows what makes
 * another send safe, so it says so once, on the interpret cell itself, with each
 * engine's `recover`. There is no second table: the declaration is a property of
 * the callable, and the loop reads it off the cell it is about to run.
 */
import type {
  AnyCmdDef,
  Cmd,
  DeclaredErrorsOf,
  ErrorsOf,
  OkOfCmd,
  Outcome,
  Owed,
} from "../../pure/core";
import {
  isLoggedStore,
  RuntimeDiscardNotice,
  type Store,
} from "../../runtime-types";

/**
 * Where `recover` keeps the declaration on the cell. Enumerable, so a wrapper
 * that changes nothing about the effect can carry it with `Object.assign`. A
 * shared symbol, so a cell one installed copy of tea declared is read by another.
 */
export const recoveryChoice: unique symbol = Symbol.for(
  "@kampus/tea:recovery",
) as never;

/**
 * An interpret cell that says how operation `Op` recovers. A cell gets it from
 * `recover(handler, choice)`; a run on a store that keeps a log asks for one on
 * every cell.
 */
export interface RecoveryDeclared<Op extends string = string> {
  readonly [recoveryChoice]: RecoveryChoice<never, never> & {
    /** The operation, for the compiler's message. Never set. */
    readonly op?: Op;
  };
}

/**
 * What the receiver's own answer establishes about an earlier send.
 *
 *   - `settled`: the receiver returned the first outcome it recorded. `answer`
 *     is what the handler would have returned; a refusal is an outcome too.
 *   - `cannot_land`: the receiver has closed the earlier attempt off, so it can
 *     no longer take effect. "Not found" is not this: an attempt still in
 *     flight is not found either.
 *   - `unknown`: anything else.
 */
export type RecoveryAnswer<A> =
  | { readonly _tag: "settled"; readonly answer: A }
  | { readonly _tag: "cannot_land" }
  | { readonly _tag: "unknown"; readonly why: string };

/**
 * The declared choice for one operation. `key` is the operation's own business
 * key, read off the Cmd, and is what a person looks the operation up by.
 *
 *   - `repeat`: sending it again is harmless.
 *   - `receipt`: the receiver takes `key`, the canonical input and its first
 *     outcome in one atomic write, returns that outcome for the same input and
 *     refuses another input. The handler is called again, and what it gives is read
 *     as that outcome: a throw, or a value the Cmd's schemas refuse, leaves it owed.
 *   - `query`: `ask` the receiver, for at most `withinMs`, a finite limit. The handler is called
 *     again only on `cannot_land`.
 *   - `hold`: never send again. `check` tells a person what to look at.
 */
export type RecoveryChoice<C, Ask> =
  | { readonly _tag: "repeat" }
  | { readonly _tag: "receipt"; readonly key: (cmd: C) => string }
  | {
      readonly _tag: "query";
      readonly key: (cmd: C) => string;
      readonly withinMs: number;
      readonly ask: Ask;
    }
  | {
      readonly _tag: "hold";
      readonly key: (cmd: C) => string;
      readonly check: string;
    };

/**
 * What a `settled` answer carries: an `Outcome` for a `Cmd.define`d Cmd, and for
 * a hand-written one the Msg or list of Msgs its handler returns (`[]` for none).
 */
export type SettledAnswer<C, Returned> =
  unknown extends ErrorsOf<C>
    ? // biome-ignore lint/suspicious/noConfusingVoidType: the handler type it narrows says `void`
      Exclude<Returned, void | undefined | Owed> | readonly never[]
    : Outcome<OkOfCmd<C>, DeclaredErrorsOf<C>>;

/**
 * What a handler may return, spelled so that a returned `{ _tag: "sent" }` keeps
 * its literal type through `recover`'s own inference. It refuses nothing.
 */
export type Returned<Literal extends string | number | boolean> =
  | Literal
  | { readonly [field: string]: Returned<Literal> }
  | readonly Returned<Literal>[]
  // biome-ignore lint/complexity/noBannedTypes: anything a handler returns is allowed
  | {}
  | null
  | undefined
  // biome-ignore lint/suspicious/noConfusingVoidType: a hand-written handler may return nothing
  | void;

/**
 * The declarations `run` asks for: one per operation when the store's type says
 * it keeps a log, and nothing at all otherwise. A store typed plain `Store<S>`
 * has given that type up, and `run` refuses it at start instead.
 */
export type LoggedCells<Logged extends boolean, C extends Cmd> = [
  boolean,
] extends [Logged]
  ? unknown
  : [Logged] extends [true]
    ? [C] extends [Cmd<never>]
      ? unknown
      : {
          readonly interpret: {
            readonly [K in C["_tag"]]: RecoveryDeclared<K>;
          };
        }
    : unknown;

/**
 * The one thing `run` infers `Logged` from. `load` is only here so that a plain
 * `Store<S>`, which says nothing about a log, shares a property with this type:
 * TypeScript refuses it otherwise where the Cmds are still a type parameter.
 */
export type StoreLogged<Logged extends boolean> = {
  readonly logged?: Logged;
  readonly load?: unknown;
};

/** A choice as the loop calls it: `ask` is already the engine's Promise form. */
export type LoopRecovery = RecoveryChoice<
  never,
  (cmd: never, ctx: unknown, signal: AbortSignal) => Promise<unknown>
>;

const HOW =
  '{ _tag: "repeat" } if sending it again is harmless, ' +
  '{ _tag: "receipt", key } if the receiver keeps the key, the input and its first outcome in one write, ' +
  '{ _tag: "query", key, withinMs, ask } if the receiver can say what happened, ' +
  'or { _tag: "hold", key, check } if none of these is true';

/**
 * A run on a store that keeps a log has a cell that does not say how it
 * recovers. A contract breach, so it is thrown (ADR 0011).
 */
export class RecoveryUndeclaredError extends Error {
  override readonly name = "RecoveryUndeclaredError";
  readonly _tag = "RecoveryUndeclaredError" as const;
  constructor(readonly operations: readonly string[]) {
    super(
      `@kampus/tea: ${operations.map((op) => `"${op}"`).join(", ")} ${operations.length === 1 ? "does" : "do"} not say what a restart may do when no reply came back, ` +
        `and this run's store keeps a log, so it can restart with that work owed. The handler was not called. ` +
        `Declare it on the cell in \`interpret\`: \`${operations[0]}: recover(handler, choice)\`, with \`recover\` from the engine \`run\` comes from. ` +
        `The choice is ${HOW}. ` +
        `An agent takes it as \`recovery\` on each \`tool()\` and as \`modelRecovery\` on \`defineAgent\`, for its "resilient_run" and "compact_run" calls. ` +
        `A function wrapped around a declared cell does not carry the declaration: call \`recover\` on the outermost one.`,
    );
  }
}

/**
 * Reported to `onError` under `"interpret"`, and warned about by the default
 * sink: a restart found this operation owed and could not settle it. It stays on
 * the log's ledger under `delivery`, and the rest of the run goes on.
 */
export class UnresolvedDeliveryNotice extends RuntimeDiscardNotice {
  override readonly name = "UnresolvedDeliveryNotice";
  readonly _tag = "UnresolvedDeliveryNotice" as const;
  constructor(
    readonly operation: string,
    readonly delivery: number,
    /** The operation's business key; `undefined` for a `repeat`, which has none. */
    readonly key: string | undefined,
    readonly why: string,
    readonly nextCheck: string,
    options?: ErrorOptions,
  ) {
    super(
      `@kampus/tea: "${operation}"${key === undefined ? "" : ` for key "${key}"`} (delivery ${delivery}) is still owed: ${why}. Next check: ${nextCheck}`,
      options,
    );
  }
}

/**
 * A machine's own reading of whether its State still waits on this owed Cmd, for
 * Cmds with no `loggedCmd` of their own. `false` confirms the delivery. It throws
 * for a Cmd it cannot match to anything, which is then left owed and never sent.
 */
export type AsksFor<S> = (cmd: { readonly _tag: string }, state: S) => boolean;

/**
 * Where a machine keeps its {@link AsksFor}. Not enumerable, so a machine built
 * around this one, whose State is another, does not carry it. `Symbol.for`, so an
 * engine from another installed copy of tea reads it too.
 */
export const asksFor: unique symbol = Symbol.for("@kampus/tea:asks-for");

// A timer set for longer fires at once.
const LONGEST_WAIT_MS = 2 ** 31 - 1;

/** Refuse a malformed choice where it is written: a JavaScript caller has no other check. */
function assertChoice(choice: unknown): void {
  const given = (choice ?? {}) as Record<string, unknown>;
  const needs: Record<string, readonly (readonly [string, string])[]> = {
    repeat: [],
    receipt: [["key", "function"]],
    query: [
      ["key", "function"],
      ["ask", "function"],
      ["withinMs", "number"],
    ],
    hold: [
      ["key", "function"],
      ["check", "string"],
    ],
  };
  const tag = String(given._tag);
  const fields = Object.hasOwn(needs, tag) ? needs[tag] : undefined;
  if (fields === undefined)
    throw new TypeError(
      `@kampus/tea: recover(handler, choice) got the choice "${tag}". Pass ${HOW}.`,
    );
  for (const [field, type] of fields)
    if (typeof given[field] !== type || given[field] === "")
      throw new TypeError(
        `@kampus/tea: recover(handler, { _tag: "${tag}" }) needs \`${field}\`, a ${type}. Pass ${HOW}.`,
      );
  const withinMs = given.withinMs as number;
  if (tag === "query" && !(withinMs > 0 && withinMs <= LONGEST_WAIT_MS))
    throw new TypeError(
      `@kampus/tea: recover's \`withinMs\` must be more than 0 ms and at most ${LONGEST_WAIT_MS} ms: a restart never waits on a receiver without a limit.`,
    );
}

/** Put `choice` on a fresh callable, leaving the caller's `handler` as it was. */
export function declareRecovery(handler: unknown, choice: unknown): unknown {
  if (typeof handler !== "function")
    throw new TypeError(
      "@kampus/tea: recover(handler, choice) needs the interpret handler first.",
    );
  assertChoice(choice);
  return Object.assign((...args: unknown[]) => handler(...args), {
    [recoveryChoice]: choice,
  });
}

/**
 * Put `from`'s declaration on `cell`, for a wrapper of tea's own that changes
 * nothing about what a second send does. A cell that declares none stays bare.
 */
export function carryRecovery<F>(cell: F, from: unknown): F {
  const choice = choiceOf(from);
  return choice === undefined
    ? cell
    : (Object.assign(cell as object, { [recoveryChoice]: choice }) as F);
}

/**
 * The choice on this cell, or `undefined` for a cell that declares none. Throws on
 * one that is not a choice: the property can be written without `recover`.
 */
export function choiceOf<Ask>(
  cell: unknown,
): RecoveryChoice<never, Ask> | undefined {
  if (typeof cell !== "function") return undefined;
  const choice = (cell as { [recoveryChoice]?: unknown })[recoveryChoice];
  if (choice === undefined) return undefined;
  assertChoice(choice);
  return choice as RecoveryChoice<never, Ask>;
}

/**
 * Refuse a run on a log store whose cells do not all declare a choice. Each
 * engine's `run` calls it before the loop starts, so nothing is loaded.
 *
 * It asks about every cell it can see: the table's own names, enumerable or not, and the machine's
 * `Cmd.define`d names, which a get-only proxy answers for. A hand-written Cmd
 * behind a proxy that lists no keys is invisible here; the loop refuses that one
 * when it is about to run it.
 */
export function refuseUndeclaredRecovery<S>(
  store: Store<S> | undefined,
  table: Readonly<Record<string, unknown>>,
  defs: readonly AnyCmdDef[],
): void {
  if (store === undefined || !isLoggedStore(store)) return;
  const names = new Set([
    ...Object.getOwnPropertyNames(table),
    ...defs.map((def) => def.cmdType),
  ]);
  const undeclared = [...names].filter(
    (name) => typeof table[name] === "function" && !choiceOf(table[name]),
  );
  if (undeclared.length > 0) throw new RecoveryUndeclaredError(undeclared);
}

/** An answer that parses as one; anything else a receiver sent back is unknown. */
export function parseAnswer(raw: unknown): RecoveryAnswer<unknown> {
  const answer = (raw ?? {}) as Partial<Record<string, unknown>>;
  if (answer._tag === "cannot_land") return { _tag: "cannot_land" };
  if (answer._tag === "settled" && answer.answer != null)
    return { _tag: "settled", answer: answer.answer };
  return {
    _tag: "unknown",
    why:
      answer._tag === "unknown" && typeof answer.why === "string"
        ? answer.why
        : "the receiver's answer does not say what happened",
  };
}

/** Same data. A field that is `undefined` is one that is not there. */
function sameData(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b)
    return Object.is(a, b);
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => sameData(item, b[i]))
    );
  // What a schema can turn a stored value into and `Object.keys` shows nothing of.
  if (a instanceof Date && b instanceof Date)
    return Object.is(a.getTime(), b.getTime());
  if (
    (a instanceof Map && b instanceof Map) ||
    (a instanceof Set && b instanceof Set)
  )
    return sameData([...a], [...b]);
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const kind = Object.prototype.toString;
  return (
    kind.call(a) === kind.call(b) &&
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every((field) =>
      sameData(x[field], y[field]),
    )
  );
}

/**
 * Whether a record says what the log already keeps, all of it and nothing else.
 * `retained` is the store's own reading of the record, so a field its schema drops is
 * no difference and one it keeps is. `clocked`: tea minted the Msg, so its `at` is when
 * it was read; in a hand-written Msg `at` is the answer's.
 */
export function sameAnswer<M>(
  kept: M,
  read: M,
  clocked: boolean,
  retained: (msg: M) => unknown,
): boolean {
  const form = retained(read);
  return clocked
    ? sameData({ ...kept, at: 0 }, { ...(form as object), at: 0 })
    : sameData(kept, form);
}

export const ANOTHER_ANSWER = "the log already keeps another answer for it";

/** The answers the log already keeps for one delivery. */
export interface KeptAnswers<M> {
  /** What its handler returned as one Msg. */
  readonly returned: M | undefined;
  /** What it dispatched itself or returned in a list, in order. */
  readonly sent: readonly M[];
}

/**
 * The Msgs of the receiver's `read` that the log does not keep yet, each with its
 * number; throws when the log keeps something `read` contradicts. The two can have
 * different forms: a handler can return its Msg, return a list, or dispatch it.
 *
 * `outcomes` picks a `Cmd.define`d Cmd's one outcome out of what the log keeps, and
 * the rest is progress. A hand-written Cmd has no such mark, so everything kept has
 * to be in `read`. `retained`: see {@link sameAnswer}.
 */
export function unkept<M>(
  kept: KeptAnswers<M>,
  read: readonly M[],
  single: boolean,
  outcomes: ((msg: M) => boolean) | undefined,
  retained: (msg: M) => unknown,
): readonly (readonly [number, M])[] {
  const numbered = read.map((msg, i) => [single ? 0 : i + 1, msg] as const);
  const all =
    kept.returned === undefined ? kept.sent : [...kept.sent, kept.returned];
  // A returned Msg is a handler's whole answer; what it sent before is progress.
  const settled =
    outcomes === undefined
      ? kept.returned === undefined
        ? kept.sent
        : [kept.returned]
      : all.filter(outcomes);
  const agrees =
    outcomes === undefined
      ? kept.returned === undefined || read.length === 1
        ? settled.every(
            (msg, i) =>
              i in read && sameAnswer(msg, read[i] as M, false, retained),
          )
        : false
      : settled.every(
          (msg) => 0 in read && sameAnswer(msg, read[0] as M, true, retained),
        );
  if (!agrees) throw new Error(ANOTHER_ANSWER);
  return settled.length === 0 || outcomes === undefined
    ? numbered.slice(settled.length)
    : [];
}
