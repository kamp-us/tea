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
// @ts-expect-error — writing the type argument does not open it.
acceptedTypes<string>(doc, "closed");
// @ts-expect-error — nor writing the literal.
acceptedTypes<"closed">(doc, "closed");
// @ts-expect-error — nor a union that holds one.
acceptedTypes<Doc | "closed">(doc, "closed");
// @ts-expect-error — nor widening the State to every tag.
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
  acceptedTypes({ update: machine.update }, s);
}
export function onDoc<S extends { _tag: string }>(s: S): void {
  acceptedTypes(doc, s);
}
export function onDocUnconstrained<S>(s: S): void {
  // @ts-expect-error — an unconstrained `S` may be a phase name.
  acceptedTypes(doc, s);
  acceptedTypes(doc, s as unknown);
}
