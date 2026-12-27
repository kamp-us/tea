// Type-level test for `acceptedTypes`' State argument. Compiled by
// `pnpm typecheck`; every `@ts-expect-error` must sit on a line that fails.
//
// A phase name is refused where the machine's type says its State is tagged,
// because the runtime answer to it is always `[]`. Everything else that
// compiled before still does. The words of the refusal are read in
// `accepted-types-diagnostics.test.ts`.

import {
  acceptedTypes,
  acceptsOf,
  type Cmd,
  defineMachine,
  type Machine,
  msgKeysOf,
  type Sub,
} from "../index";

type Doc =
  | { readonly _tag: "open"; readonly text: string }
  | { readonly _tag: "closed"; readonly by: string }
  | { readonly _tag: "archived" };
type DocMsg =
  | { readonly _tag: "close" }
  | { readonly _tag: "idle" }
  | { readonly _tag: "reopen" };

const doc = defineMachine<Doc, DocMsg, never, never, unknown>({
  init: (loaded) => [loaded ?? { _tag: "open", text: "" }, []],
  update: {
    open: { close: () => [{ _tag: "closed", by: "ada" }, []] },
    closed: {
      idle: (s) => [s, []],
      reopen: () => [{ _tag: "open", text: "" }, []],
    },
    archived: {},
  },
});

declare const state: Doc;
declare const name: Doc["_tag"];
declare const text: string;
declare const branded: string & { readonly __brand: "phase" };
declare const stateOrName: Doc | "closed";
declare const maybeState: Doc | null | undefined;
declare const unknownState: unknown;
// biome-ignore lint/suspicious/noExplicitAny: an `any` argument must keep compiling.
declare const anyState: any;

// ── 1. a phase name is refused, however it is typed ─────────────────────────

// @ts-expect-error — a phase name is not a State.
acceptedTypes(doc, "closed");
// @ts-expect-error — nor is the intentionally empty phase's name.
acceptedTypes(doc, "archived");
// @ts-expect-error — nor a name that is no phase.
acceptedTypes(doc, "clsoed");
// @ts-expect-error — a `const` literal does not slip past.
acceptedTypes(doc, "closed" as const);
// @ts-expect-error — nor a union of names.
acceptedTypes(doc, name);
// @ts-expect-error — nor a plain string.
acceptedTypes(doc, text);
// @ts-expect-error — nor a branded one.
acceptedTypes(doc, branded);
// @ts-expect-error — nor a value that may be a name.
acceptedTypes(doc, stateOrName);
// @ts-expect-error — nor where the type argument is the State itself.
acceptedTypes<Doc>(doc, "closed");

// ── 2. the corrected calls ──────────────────────────────────────────────────

acceptsOf(doc, "closed") satisfies readonly string[];
acceptedTypes(doc, { _tag: "closed" }) satisfies readonly string[];
msgKeysOf(doc) satisfies readonly string[];

// ── 3. every state value that compiled still does ───────────────────────────

acceptedTypes(doc, state);
acceptedTypes(doc, { _tag: "closed", by: "ada" });
acceptedTypes(doc, { _tag: "archived" });
acceptedTypes(doc, { _tag: "vanished" });
acceptedTypes(doc, { count: 1 });
acceptedTypes(doc, maybeState);
acceptedTypes(doc, null);
acceptedTypes(doc, undefined);
acceptedTypes(doc, unknownState);
acceptedTypes(doc, anyState);
acceptedTypes<Doc>(doc, state);
acceptedTypes<{ _tag: "closed" }>(doc, { _tag: "closed" });
acceptedTypes<Doc | null>(doc, maybeState ?? null);
acceptedTypes<unknown>(doc, state);

// An explicit argument type is the caller's own claim, and it is believed.
acceptedTypes<string>(doc, "closed");
// biome-ignore lint/complexity/noBannedTypes: `{}` is the case under test.
acceptedTypes<{}>(doc, "closed");

// ── 4. a State that is a string, or may be one, takes a string ──────────────

type Flip = { readonly _tag: "flip" };
type Light = "on" | "off";
type Plain<S> = Machine<S, Flip, Cmd<never>, Sub<never>, unknown>;

const light = defineMachine<Light, Flip, never, never, unknown>({
  init: (loaded) => [loaded ?? "off", []],
  update: { flip: (s) => [s === "on" ? "off" : "on", []] },
});
declare const light1: Light;
declare const words: Plain<string>;
declare const mixed: Plain<string | Doc>;
declare const counter: Plain<{ count: number }>;
declare const optionalTag: Plain<{ _tag?: string }>;
// biome-ignore lint/suspicious/noExplicitAny: an erased State must keep compiling.
declare const erased: Plain<any>;
declare const opaque: Plain<unknown>;

acceptedTypes(light, "on");
acceptedTypes(light, light1);
acceptedTypes<Light>(light, "on");
acceptedTypes<string>(light, text);
acceptedTypes(words, text);
acceptedTypes<string>(words, text);
acceptedTypes(mixed, "closed");
acceptedTypes<string>(mixed, "closed");
acceptedTypes(mixed, state);
acceptedTypes(counter, "anything");
acceptedTypes<string>(counter, "anything");
acceptedTypes(optionalTag, "anything");
acceptedTypes<string>(optionalTag, "anything");
acceptedTypes(erased, "closed");
acceptedTypes<string>(erased, "closed");
acceptedTypes(opaque, "closed");
acceptedTypes<string>(opaque, "closed");

// ── 5. a bare table says nothing about its State, so nothing is refused ─────

declare const bare: { update: object };
declare const stamped: { update: object; __form?: "reducer" | "transitions" };
acceptedTypes(bare, "closed");
acceptedTypes<string>(bare, "closed");
acceptedTypes(stamped, unknownState);
acceptedTypes({ update: doc.update }, "closed");
acceptedTypes({ update: { closed: { idle: () => null } } }, "closed");
acceptedTypes<string>({ update: { closed: { idle: () => null } } }, "closed");
acceptedTypes({ __form: "transitions", update: {} }, { _tag: "closed" });
const erasedQuery: (machine: { update: object }, state: unknown) => unknown =
  acceptedTypes;
void erasedQuery;

// ── 6. a union of machines is refused a name only when each one is tagged ───

type Job = { readonly _tag: "queued" } | { readonly _tag: "done" };
declare const either: Plain<Doc> | Plain<Job>;
declare const docOrLight: Plain<Doc> | Plain<Light>;
declare const docOrBare: Plain<Doc> | { update: object };

// @ts-expect-error — both States are tagged.
acceptedTypes(either, "closed");
acceptedTypes(either, state);
acceptedTypes(docOrLight, "on");
acceptedTypes(docOrBare, "closed");

// ── 7. generic callers, whose State is not known yet ────────────────────────

export function own<S>(machine: Plain<S>, s: S, loaded: S | null): void {
  acceptedTypes(machine, s);
  acceptedTypes<S>(machine, s);
  acceptedTypes(machine, loaded);
  acceptedTypes(machine, { _tag: "closed" });
  acceptedTypes(machine, unknownState);
}
export function tagged<S extends { _tag: string }>(
  machine: Plain<S>,
  s: S,
  loaded: S | null,
): void {
  acceptedTypes(machine, s);
  acceptedTypes(machine, loaded);
}
export function anyMachine<T extends { update: object }, S>(
  machine: T,
  s: S,
): void {
  acceptedTypes(machine, unknownState);
  acceptedTypes(machine, { _tag: "closed" });
  acceptedTypes(machine, s);
  acceptedTypes(machine, text);
  acceptedTypes(machine, k);
  acceptedTypes<S>(machine, s);
}
export function onDoc<S extends { _tag: string }>(s: S): void {
  acceptedTypes(doc, s);
}
export function onDocUnconstrained<S>(s: S): void {
  // @ts-expect-error — an unconstrained `S` may be a phase name.
  acceptedTypes(doc, s);
  acceptedTypes(doc, s as unknown);
}

// ── 8. a union argument is inferred whole, not one member at a time ─────────

type K =
  | { readonly kind: "a"; readonly n: number }
  | { readonly kind: "b"; readonly s: string };
type Id =
  | (string & { readonly __brand: "user" })
  | (string & { readonly __brand: "team" });
declare const k: K;
declare const maybeK: K | null | undefined;
declare const scalar: string | number;
declare const id: Id;
declare const flatK: Plain<K>;
declare const flatScalar: Plain<string | number>;
declare const flatId: Plain<Id>;

acceptedTypes(flatK, k);
acceptedTypes(flatK, maybeK);
acceptedTypes<K>(flatK, k);
acceptedTypes(flatScalar, scalar);
acceptedTypes(flatScalar, "closed");
acceptedTypes(flatId, id);
acceptedTypes(bare, k);
acceptedTypes(bare, maybeK);
acceptedTypes(bare, scalar);
acceptedTypes(bare, id);
acceptedTypes(bare, stateOrName);
acceptedTypes(doc, k);
// @ts-expect-error — a union that may be a string is no tagged State.
acceptedTypes(doc, scalar);
// @ts-expect-error — nor is a union of branded names.
acceptedTypes(doc, id);

// ── 9. generic callers over a bare table, a flat State and a known machine ──

export function bareTable<S>(s: S): void {
  acceptedTypes(bare, s);
  acceptedTypes({ update: {} }, s);
}
export function stampedTable<
  T extends { update: object; __form?: "reducer" | "transitions" },
  S,
>(machine: T, s: S): readonly string[] {
  return acceptedTypes(machine, s);
}
export function flatState<S>(s: S): void {
  acceptedTypes(flatK, s);
  acceptedTypes(words, s);
}
export function flatName<S extends string>(machine: Plain<S>, s: S): void {
  acceptedTypes(machine, s);
  acceptedTypes(words, s);
}
export function docLike<T extends Plain<Doc>>(machine: T): void {
  acceptedTypes(machine, state);
  acceptedTypes(machine, { _tag: "closed" });
  // @ts-expect-error — `T` is known to be a machine with a tagged State.
  acceptedTypes(machine, "closed");
}
export function unrelated<S>(machine: Plain<S>, s: Doc | null): void {
  acceptedTypes(machine, s);
  // @ts-expect-error — `S` may be tagged, and a string is not known to be one.
  acceptedTypes(machine, text);
}
const stringQuery: (machine: { update: object }, state: string) => unknown =
  acceptedTypes;
void stringQuery;
stampedTable(doc, state);

// ── 10. a machine or an argument LINKED to the State by a constraint ────────

export function linkedMachine<S, M extends Plain<S>>(m: M, s: S): void {
  acceptedTypes(m, s);
  acceptedTypes(m, k);
  acceptedTypes<S>(m, s);
}
export function linkedState<S, Q extends S>(m: Plain<S>, q: Q): void {
  // @ts-expect-error — a `Q extends S` over a generic `S` is not resolved…
  acceptedTypes(m, q);
  // …so the State is written out.
  acceptedTypes<S>(m, q);
}
export function linkedBoth<S, M extends Plain<S>, Q extends S>(
  m: M,
  q: Q,
  loaded: Q | null,
): void {
  // @ts-expect-error — the same `Q`, over a generic machine.
  acceptedTypes(m, q);
  acceptedTypes<S>(m, q);
  acceptedTypes<S | null>(m, loaded);
}
export function linkedTagged<
  S extends { _tag: string },
  M extends Plain<S>,
  Q extends S,
>(m: M, s: S, q: Q): void {
  acceptedTypes(m, s);
  acceptedTypes(m, q);
}
export function docMember<Q extends Doc>(q: Q): void {
  acceptedTypes(doc, q);
}
declare const docMachine: Plain<Doc>;
linkedMachine(docMachine, state);
linkedState(docMachine, state);

// An argument type COMPUTED from an open type parameter is not resolved either.
type StateOf<M> = M extends {
  init: (...args: never) => readonly [infer State, unknown];
}
  ? State
  : never;
export function computedState<M extends { update: object }>(
  m: M,
  s: StateOf<M>,
): void {
  // @ts-expect-error — `StateOf<M>` is open while `M` is…
  acceptedTypes(m, s);
  // …so it is written out.
  acceptedTypes<StateOf<M>>(m, s);
}
export function partialState<S>(m: Plain<S>, s: S, part: Partial<S>): void {
  // @ts-expect-error — nor is a mapped type over an open `S`.
  acceptedTypes(m, part);
  acceptedTypes(m, s);
}

// ── 11. an inline table may carry other keys, but it must have `update` ─────

acceptedTypes({ update: {}, note: "inline" }, k);
// @ts-expect-error — `update` is what the answer is read from.
acceptedTypes({ note: "inline" }, k);
// @ts-expect-error — a known key keeps its type.
acceptedTypes({ update: {}, __form: "table" }, k);
