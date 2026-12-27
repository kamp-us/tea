// A `Transitions` table typed on its own, handed to `defineMachine` beside a
// plain `init`: the table names State, Msg and Cmd, so nothing is written twice.
//
// The accepted calls are real code here, so `pnpm typecheck:test` compiles them.
// The refused ones are compiled from text, because what matters is WHERE the
// error lands: on the wrong value, as it does when `init` is annotated.

import { join } from "node:path";
import ts from "typescript";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { cacheDir, inMemoryProgram, PKG_ROOT } from "./docs/in-memory-program";
import {
  type Cmd,
  defineMachine,
  type Machine,
  type NoCtx,
  type Reducer,
  replay,
  type Sub,
  type Transitions,
} from "./index";
import { run } from "./promise";

type Doc =
  | { readonly _tag: "viewing"; readonly text: string }
  | {
      readonly _tag: "editing";
      readonly draft: string;
      readonly decision: "undecided" | "keep_draft";
    }
  | { readonly _tag: "closed" };
type DocMsg =
  | { readonly _tag: "edit"; readonly draft: string }
  | { readonly _tag: "removed_remotely" };
type Load = {
  readonly _tag: "load";
  readonly id: string;
  readonly from: "cache" | "server";
};

const pure: Transitions<Doc, DocMsg, Cmd<never>> = {
  viewing: {
    edit: (_s, m) => [
      { _tag: "editing", draft: m.draft, decision: "undecided" },
      [],
    ],
    removed_remotely: () => [{ _tag: "closed" }, []],
  },
  // `edit` is left out: a cell is optional, a row is not.
  editing: {
    removed_remotely: (s) => [{ ...s, decision: "keep_draft" }, []],
  },
  closed: {},
};
const loading: Transitions<Doc, DocMsg, Load> = {
  viewing: {
    edit: (s, m) => [
      { _tag: "editing", draft: m.draft, decision: "undecided" },
      [{ _tag: "load", id: s.text, from: "server" }],
    ],
    removed_remotely: () => [{ _tag: "closed" }, []],
  },
  editing: {},
  closed: {},
};

describe("a typed table and a plain init", () => {
  const doc = defineMachine({
    init: () => [{ _tag: "viewing", text: "hello" }, []],
    update: pure,
  });

  it("infers every type from the table", () => {
    expectTypeOf(doc).toEqualTypeOf<
      Machine<Doc, DocMsg, Cmd<never>, Sub<never>, unknown>
    >();
    const annotated = defineMachine({
      init: (): readonly [Doc, readonly Cmd<never>[]] => [
        { _tag: "viewing", text: "hello" },
        [],
      ],
      update: pure,
    });
    expectTypeOf(doc).toEqualTypeOf(annotated);
  });

  it("closes a viewed document that is removed remotely", () => {
    const { state } = replay(doc, {
      ctx: {},
      msgs: [{ _tag: "removed_remotely" }],
    });
    expect(state).toEqual({ _tag: "closed" });
  });

  it("keeps the draft of an edited one, changing only its decision", () => {
    const edit = { _tag: "edit", draft: "mine" } as const;
    const before = replay(doc, { ctx: {}, msgs: [edit] }).state;
    const after = replay(doc, {
      ctx: {},
      msgs: [edit, { _tag: "removed_remotely" }],
    }).state;
    expect(before).toEqual({
      _tag: "editing",
      draft: "mine",
      decision: "undecided",
    });
    expect(after).toEqual({ ...before, decision: "keep_draft" });
  });

  it("refuses a second removal once closed", () => {
    expect(() =>
      replay(doc, {
        ctx: {},
        msgs: [{ _tag: "removed_remotely" }, { _tag: "removed_remotely" }],
      }),
    ).toThrow(/removed_remotely/);
  });

  it("takes an initial command", () => {
    const loader = defineMachine({
      init: () => [
        { _tag: "viewing", text: "" },
        [{ _tag: "load", id: "doc-1", from: "cache" }],
      ],
      update: loading,
    });
    expectTypeOf(loader).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, Sub<never>, unknown>
    >();
    expect(replay(loader, { ctx: {}, msgs: [] }).cmds).toEqual([
      { _tag: "load", id: "doc-1", from: "cache" },
    ]);
  });

  it("takes a loaded state, a ctx, and either property order", () => {
    const restored = defineMachine({
      update: loading,
      init: (loaded, ctx: { readonly title: string }) => [
        loaded ?? { _tag: "viewing", text: ctx.title },
        [],
      ],
    });
    expectTypeOf(restored).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, Sub<never>, { readonly title: string }>
    >();
    const phases = [
      defineMachine({
        init: () => [{ _tag: "editing", draft: "", decision: "undecided" }, []],
        update: loading,
      }),
      defineMachine({ init: () => [{ _tag: "closed" }, []], update: loading }),
    ];
    expect(phases.map((m) => m.init(null, {})[0]._tag)).toEqual([
      "editing",
      "closed",
    ]);
  });
});

describe("an init that returns the State alone", () => {
  const free: Transitions<Doc, DocMsg> = {
    viewing: { removed_remotely: () => [{ _tag: "closed" }, []] },
    editing: {},
    closed: {},
  };
  const doc = defineMachine({
    init: () => ({ _tag: "viewing", text: "hello" }),
    update: free,
  });
  const removed: DocMsg = { _tag: "removed_remotely" };

  it("infers a machine with no Cmd and no Sub", () => {
    expectTypeOf(doc).toEqualTypeOf<
      Machine<Doc, DocMsg, never, Sub<never>, unknown>
    >();
  });

  it("runs with nothing to hand over, and replays", async () => {
    expect(doc.init(null, {})).toEqual([
      { _tag: "viewing", text: "hello" },
      [],
    ]);
    expect(replay(doc, { ctx: {}, msgs: [removed] }).state).toEqual({
      _tag: "closed",
    });
    const running = await run(doc, {}).ready;
    await running.dispatch(removed);
    expect(running.getState()).toEqual({ _tag: "closed" });
    await running.stop();
  });

  it("takes a loaded state, a ctx, and a table that emits Cmds", () => {
    const restored = defineMachine({
      init: (loaded) => loaded ?? { _tag: "closed" },
      update: loading,
    });
    expectTypeOf(restored).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, Sub<never>, unknown>
    >();
    const seeded = defineMachine({
      init: (_loaded, ctx: { readonly text: string }) => ({
        _tag: "viewing",
        text: ctx.text,
      }),
      update: free,
    });
    expect(seeded.init(null, { text: "a" })[0]).toEqual({
      _tag: "viewing",
      text: "a",
    });
  });

  it("still asks for a handler when the machine has a Sub", () => {
    type Tick = Sub<"tick", { readonly ms: number }>;
    const subs: NonNullable<
      Machine<Doc, DocMsg, never, Tick, unknown>["subs"]
    > = [{ _tag: "tick", deps: () => ({ ms: 1 }) }];
    const ticking = defineMachine({
      init: () => ({ _tag: "closed" }),
      update: free,
      subs,
    });
    // @ts-expect-error — `subscribe` is missing.
    const start = () => run(ticking, {});
    void start;
    expect(ticking.subs).toBe(subs);
  });

  it("wraps init once, and does not call it", () => {
    const init = vi.fn((): Doc => ({ _tag: "closed" }));
    const once = defineMachine({ init, update: free });
    const paired = once.init;
    expect(init).not.toHaveBeenCalled();
    expect(defineMachine({ ...once, update: free }).init).toBe(paired);
    expect(defineMachine(Object.freeze(once) as never)).toBe(once);
    expect(once.init).toBe(paired);
    paired(null, {});
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("runs a machine that starts a Cmd and lists no subs", async () => {
    const loads: Transitions<Doc, DocMsg, Load> = {
      viewing: {},
      editing: {},
      closed: {},
    };
    const m = defineMachine({
      init: () => [
        { _tag: "viewing", text: "Hello" },
        [{ _tag: "load", id: "D", from: "cache" }],
      ],
      update: loads,
    });
    const fetched: string[] = [];
    const running = await run(m, {
      interpret: {
        load: async (cmd) => {
          fetched.push(cmd.id);
          return [];
        },
      },
    }).ready;
    await vi.waitFor(() => expect(fetched).toEqual(["D"]));
    await running.stop();
    expect(fetched).toEqual(["D"]);
  });

  it("takes every property of a phase whose tag is a union", () => {
    type Shared = { readonly _tag: "a" | "b"; readonly n: number; m?: 1 };
    const shared: Transitions<Shared, DocMsg> = { a: {}, b: {} };
    const m = defineMachine({
      init: () => ({ _tag: "a", n: 1, m: 1 }),
      update: shared,
    });
    expect(m.init(null, {})[0]).toEqual({ _tag: "a", n: 1, m: 1 });
  });

  it("leaves the definition as its author wrote it", () => {
    const spec = { init: (): Doc => ({ _tag: "closed" }), update: free };
    const { init } = spec;
    const first = defineMachine(spec);
    const second = defineMachine(spec);
    // What `spec` says its `init` returns is still what it returns.
    const phase: Doc["_tag"] = spec.init()._tag;
    expect(phase).toBe("closed");
    expect(spec.init).toBe(init);
    expect(Object.getOwnPropertyNames(spec)).toEqual(["init", "update"]);
    expect(first).not.toBe(second);
    for (const m of [first, second])
      expect(m.init(null, {})).toEqual([{ _tag: "closed" }, []]);
  });

  it("defines a definition that cannot be written to", () => {
    const pair: readonly [Doc, readonly never[]] = [{ _tag: "closed" }, []];
    const locked = { init: () => pair, update: free };
    Object.defineProperty(locked, "init", {
      configurable: false,
      writable: false,
    });
    expect(defineMachine(locked).init(null, {})).toBe(pair);
    const frozen = { init: () => pair, update: free };
    Object.freeze(frozen);
    expect(defineMachine(frozen).init(null, {})).toBe(pair);
    // One that already carries the tag `defineMachine` writes, listed or not.
    for (const enumerable of [true, false]) {
      const formed = { init: () => pair, update: free };
      Object.defineProperty(formed, "__form", {
        value: "transitions",
        enumerable,
      });
      Object.freeze(formed);
      const m = defineMachine(formed);
      expect(m.init(null, {})).toBe(pair);
      expect(Object.keys(m)).toEqual(Object.keys(formed));
      expect(Object.isFrozen(formed)).toBe(true);
    }
  });

  it("keeps what a definition inherits, hides or computes", () => {
    class Spec {
      readonly #start: Doc = { _tag: "closed" };
      readonly update = free;
      reads = 0;
      init(): Doc {
        return this.#start;
      }
      get identity(): undefined {
        this.reads += 1;
        return undefined;
      }
    }
    const spec = new Spec();
    Object.defineProperty(spec, "note", { value: "hidden", enumerable: false });
    const m = defineMachine(spec);
    expect(m).toBeInstanceOf(Spec);
    expect(m.init(null, {})).toEqual([{ _tag: "closed" }, []]);
    expect(replay(m, { ctx: {}, msgs: [] }).state).toEqual({ _tag: "closed" });
    expect(Reflect.get(m, "note")).toBe("hidden");
    // Nothing inherited or hidden turned into an own, listed key.
    expect(Object.keys(m)).toEqual(Object.keys(spec));
    // The getter is still a getter, and defining the machine did not read it.
    expect(spec.reads).toBe(0);
    void m.identity;
    void m.identity;
    expect(spec.reads).toBe(2);
  });

  it("reads a definition's private fields through its getters", async () => {
    class Spec {
      readonly #start: readonly [Doc, readonly never[]] = [
        { _tag: "viewing", text: "" },
        [],
      ];
      readonly #update = free;
      readonly #subs = [{ _tag: "tick", deps: () => ({ ms: 1 }) }] as const;
      get update() {
        return this.#update;
      }
      get subs() {
        return this.#subs;
      }
      readonly init = () => this.#start;
    }
    const spec = new Spec();
    const m = defineMachine(spec);
    expect(m.update).toBe(free);
    expect(m.subs).toBe(spec.subs);
    expect(m.init(null, {})).toBe(spec.init());
    expect(Object.keys(m)).toEqual(Object.keys(spec));
    expect(replay(m, { ctx: {}, msgs: [removed] }).state).toEqual({
      _tag: "closed",
    });
    const stopped = vi.fn();
    const running = await run(m, { subscribe: { tick: () => stopped } }).ready;
    await running.dispatch(removed);
    expect(running.getState()).toEqual({ _tag: "closed" });
    await running.stop();
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("defines a copy spread from a machine as a definition of its own", () => {
    const pair: readonly [Doc, readonly never[]] = [{ _tag: "closed" }, []];
    const first = defineMachine({ init: () => pair, update: free });
    for (const freeze of [false, true]) {
      const copy = { ...first, update: free };
      if (freeze) Object.freeze(copy);
      const second = defineMachine(copy);
      expect(second).not.toBe(copy);
      expect(Object.getOwnPropertyNames(copy)).toEqual(["init", "update"]);
      // The pair comes back untouched, through the one wrapper it already had.
      expect(second.init).toBe(first.init);
      expect(second.init(null, {})).toBe(pair);
      expect(defineMachine(second as never)).toBe(second);
    }
  });

  it("calls init on whatever object it is called on", () => {
    const seen: unknown[] = [];
    const spec = {
      init(): Doc {
        seen.push(this);
        return { _tag: "closed" };
      },
      update: free,
    };
    const m = defineMachine(spec);
    const host = { init: m.init };
    const loose = m.init;
    m.init(null, {});
    host.init(null, {});
    loose(null, {});
    expect(seen[0]).toBe(spec);
    expect(seen[1]).toBe(host);
    expect(seen[2]).toBeUndefined();
  });

  it("hands back the author's own pair, and a flat machine's own init", () => {
    const pair: readonly [Doc, readonly never[]] = [{ _tag: "closed" }, []];
    const paired = defineMachine({ init: () => pair, update: free });
    expect(paired.init(null, {})).toBe(pair);
    const init = (): readonly [{ n: number }, readonly never[]] => [
      { n: 0 },
      [],
    ];
    const flat: Reducer<{ n: number }, DocMsg, never> = {
      edit: (s) => [s, []],
      removed_remotely: (s) => [s, []],
    };
    const spec = { init, update: flat };
    expect(defineMachine(spec)).toBe(spec);
    expect(spec.init).toBe(init);
  });

  it.each([
    undefined,
    null,
    5,
    {},
    Promise.resolve({ _tag: "closed" }),
  ])("does not pass %s off as a State", (bad) => {
    const m = defineMachine({ init: () => bad, update: free } as never) as {
      init: (loaded: null, ctx: object) => unknown;
    };
    expect(m.init(null, {})).toBe(bad);
  });

  it("takes a State that is an array only as the pair", () => {
    type Row = readonly number[] & { readonly _tag: "row" };
    const row: Row = Object.assign([1, 2], { _tag: "row" as const });
    const rows: Transitions<Row, DocMsg> = { row: {} };
    const m = defineMachine({ init: () => [row, []], update: rows });
    expect(m.init(null, {})[0]).toBe(row);
    const alone = () =>
      // @ts-expect-error — an array is read as the pair.
      defineMachine({ init: () => row, update: rows });
    void alone;
  });

  it("fits an annotated Machine as the docs say", () => {
    const annotated: Machine<
      Doc,
      DocMsg,
      Cmd<never>,
      Sub<never>,
      unknown
    > = defineMachine({ init: (): Doc => ({ _tag: "closed" }), update: free });
    const later: Machine<Doc, DocMsg, never, Sub<never>, unknown> = doc;
    // The pair still fits an annotation whose Sub is `never`.
    const pair: Machine<Doc, DocMsg, never, never, unknown> = defineMachine({
      init: () => [{ _tag: "closed" }, []],
      update: free,
    });
    for (const m of [annotated, later, pair]) expect(m.update).toBe(free);
  });
});

// The three calls that compiled before `C` and `Sub` came from the definition
// alone, each beside what replaces it.
describe("a machine's type says what it uses", () => {
  type Tick = Sub<"tick", { readonly ms: number }>;
  type Wide = Machine<Doc, DocMsg, Load, Sub, unknown>;
  const starts = (): readonly [Doc, readonly Load[]] => [
    { _tag: "closed" },
    [{ _tag: "load", id: "D", from: "cache" }],
  ];
  const free: Transitions<Doc, DocMsg> = {
    viewing: {},
    editing: {},
    closed: {},
  };
  const interpret = { load: async () => [] };
  const subscribe = { tick: () => () => {} };
  const quiet = defineMachine({ init: starts, update: loading });
  const ticking = defineMachine({
    init: starts,
    update: loading,
    subs: [{ _tag: "tick", deps: () => ({ ms: 1 }) }],
  });

  it("takes no handler for a Sub no machine lists", () => {
    const starters = [
      () => run(quiet, { interpret }),
      () => run(quiet, { interpret, subscribe: {} }),
      // @ts-expect-error — no `subs`, so this handler could never run.
      () => run(quiet, { interpret, subscribe }),
    ];
    expect(starters).toHaveLength(3);
  });

  it("takes from init only the Cmds its table names", () => {
    const named = defineMachine({ init: starts, update: loading });
    expectTypeOf(named).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, Sub<never>, unknown>
    >();
    const refused = [
      // @ts-expect-error — the table names no Cmd.
      () => defineMachine({ init: starts, update: free }),
      () =>
        defineMachine({
          init: () => [
            { _tag: "closed" as const },
            // @ts-expect-error — nor does `as const` name one.
            [{ _tag: "load" as const }],
          ],
          update: free,
        }),
    ];
    expect(refused).toHaveLength(2);
  });

  it("reads a conditional start as the phases it is written with", async () => {
    // TypeScript adds `text?: undefined` to the closed branch of each of these.
    const paired = defineMachine({
      init: (loaded) => [
        loaded ? { _tag: "viewing", text: "again" } : { _tag: "closed" },
        [{ _tag: "load", id: "D", from: "cache" }],
      ],
      update: loading,
    });
    const quietPair = defineMachine({
      init: (loaded) => [
        loaded ? { _tag: "viewing", text: "again" } : { _tag: "closed" },
        [],
      ],
      update: loading,
    });
    const alone = defineMachine({
      init: (loaded) =>
        loaded ? { _tag: "viewing", text: "again" } : { _tag: "closed" },
      update: loading,
    });
    for (const m of [paired, quietPair, alone]) {
      expectTypeOf(m).toEqualTypeOf<
        Machine<Doc, DocMsg, Load, Sub<never>, unknown>
      >();
      const running = await run(m, { interpret }).ready;
      expect(running.getState()).toEqual({ _tag: "closed" });
      await running.stop();
    }
    const listening = defineMachine({
      init: (loaded) => [
        loaded ? { _tag: "viewing", text: "again" } : { _tag: "closed" },
        [],
      ],
      update: loading,
      subs: [{ _tag: "tick", deps: () => ({ ms: 1 }) }],
    });
    // @ts-expect-error — it lists a Sub, so `subscribe` is missing.
    const start = () => run(listening, { interpret });
    void start;
  });

  it("wants a table and an annotated init to say no Cmd the same way", () => {
    const marked = (): readonly [Doc, readonly Cmd<never>[]] => [
      { _tag: "closed" },
      [],
    ];
    const none = (): readonly [Doc, readonly never[]] => [
      { _tag: "closed" },
      [],
    ];
    const markedTable: Transitions<Doc, DocMsg, Cmd<never>> = {
      viewing: {},
      editing: {},
      closed: {},
    };
    // @ts-expect-error — `never` on the table, `Cmd<never>` on `init`.
    const mixed = () => defineMachine({ init: marked, update: free });
    void mixed;
    const aligned = [
      defineMachine({ init: none, update: free }),
      defineMachine({ init: marked, update: markedTable }),
      defineMachine({ init: () => [{ _tag: "closed" }, []], update: free }),
    ];
    expect(aligned).toHaveLength(3);
  });

  it("needs a slot declared wide to hold a machine with subs", () => {
    let slot = quiet;
    // @ts-expect-error — `slot` holds a machine with no Sub.
    slot = ticking;
    const list = [quiet];
    // @ts-expect-error — and so does `list`.
    list.push(ticking);
    // @ts-expect-error — and so does a copy that adds one.
    const copy: typeof quiet = { ...quiet, subs: ticking.subs };
    void [slot, copy];

    let wide: Wide = quiet;
    wide = ticking;
    const wideList: Wide[] = [quiet];
    wideList.push(ticking);
    const wideCopy: Wide = { ...quiet, subs: ticking.subs };
    for (const m of [wide, wideList[1], wideCopy])
      expect(m?.subs).toBe(ticking.subs);
    // Declared wide, it may hold a Sub, so `run` asks for `subscribe` again.
    // @ts-expect-error — `subscribe` is missing.
    const start = () => run(wide, { interpret });
    void start;
  });

  it("keeps every Sub a definition does have", () => {
    expectTypeOf(ticking).toEqualTypeOf<Wide>();
    const reading = defineMachine({
      init: (loaded) => loaded ?? { _tag: "closed" },
      update: free,
      subs: [
        {
          _tag: "tick",
          deps: (s) => (s._tag === "viewing" ? { ms: s.text.length } : null),
        },
      ],
    });
    expectTypeOf(reading).toEqualTypeOf<
      Machine<Doc, DocMsg, never, Sub, unknown>
    >();
    const declared: Machine<Doc, DocMsg, Load, Tick, unknown> = defineMachine({
      init: (_loaded) => [{ _tag: "closed" }, []],
      update: loading,
    });
    const spread = defineMachine({
      ...declared,
      init: starts,
      update: loading,
    });
    expectTypeOf(spread).toEqualTypeOf(declared);
    const unhandled = [
      // @ts-expect-error — `subscribe` is missing.
      () => run(ticking, { interpret }),
      // @ts-expect-error — `subscribe` is missing.
      () => run(reading, {}),
      // @ts-expect-error — `subscribe` is missing.
      () => run(spread, { interpret }),
    ];
    const handled = () => run(spread, { interpret, subscribe });
    void handled;
    expect(unhandled).toHaveLength(3);
  });
});

describe("the forms that never needed the table", () => {
  type Inc = { readonly _tag: "inc"; readonly by: number };

  it("still widens the literals of a flat init", () => {
    const counter = defineMachine({
      init: () => [{ n: 0, label: "a" }, []],
      update: {
        inc: (s, m: Inc) => [{ n: s.n + m.by, label: "b" }, []],
      },
    });
    expectTypeOf(counter.init(null, {})[0]).toEqualTypeOf<{
      n: number;
      label: string;
    }>();
    const reducer: Reducer<{ n: number }, Inc, Cmd<never>> = {
      inc: (s, m) => [{ n: s.n + m.by }, []],
    };
    expectTypeOf(
      defineMachine({ init: () => [{ n: 0 }, []], update: reducer }),
    ).toEqualTypeOf<Machine<{ n: number }, Inc, Cmd<never>, Sub, unknown>>();
  });

  it("still takes a table nobody annotated", () => {
    const loose = {
      on: {
        halt: (s: {
          _tag: string;
        }): readonly [{ _tag: string }, readonly never[]] => [s, []],
      },
    };
    const m = defineMachine({
      init: () => [{ _tag: "on" }, []],
      update: loose,
    });
    expectTypeOf(m.init(null, {})[0]).toEqualTypeOf<{ _tag: string }>();
  });

  it("still takes explicit type arguments", () => {
    const explicit = defineMachine<Doc, DocMsg, Load, never, NoCtx>({
      init: () => [{ _tag: "closed" }, []],
      update: loading,
    });
    expectTypeOf(explicit).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, never, NoCtx>
    >();
  });

  // `Sub` and `Ctx` do not come from the table. They are inferred from wherever
  // the call names them, exactly as before the table form existed.
  type Tick = Sub<"tick", { readonly ms: number }>;
  type Db = { readonly db: string };
  type Ticking = Machine<Doc, DocMsg, Load, Tick, Db>;
  const init = (loaded: Doc | null): readonly [Doc, readonly Load[]] => [
    loaded ?? { _tag: "closed" },
    [],
  ];
  const initDb = (
    loaded: Doc | null,
    _ctx: Db,
  ): readonly [Doc, readonly Load[]] => init(loaded);
  const subs: NonNullable<Ticking["subs"]> = [
    { _tag: "tick", deps: () => ({ ms: 1 }) },
  ];
  const ticking: Ticking = defineMachine({
    init: initDb,
    update: loading,
    subs,
  });

  it("still takes its Sub from the type it is assigned to", () => {
    const none: Machine<Doc, DocMsg, Load, never, unknown> = defineMachine({
      init,
      update: loading,
    });
    const tick: Machine<Doc, DocMsg, Load, Tick, unknown> = defineMachine({
      init,
      update: loading,
    });
    const plain: Machine<Doc, DocMsg, Load, never, unknown> = defineMachine({
      init: () => [{ _tag: "closed" }, []],
      update: loading,
    });
    for (const m of [none, tick, plain, ticking])
      expect(m.update).toBe(loading);
  });

  it("still takes its Sub and Ctx from a spread machine", () => {
    expectTypeOf(
      defineMachine({ ...ticking, update: loading }),
    ).toEqualTypeOf<Ticking>();
    const none = defineMachine<Doc, DocMsg, Load, never, unknown>({
      init,
      update: loading,
    });
    expectTypeOf(defineMachine({ ...none, update: loading })).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, never, unknown>
    >();
    // A new plain `init` keeps the spread machine's Sub.
    expectTypeOf(
      defineMachine({
        ...ticking,
        init: () => [{ _tag: "closed" }, []],
        update: loading,
      }),
    ).toEqualTypeOf<Machine<Doc, DocMsg, Load, Tick, unknown>>();
  });

  it("still reads four type arguments as State, Msg, Cmd and Sub", () => {
    const four = defineMachine<Doc, DocMsg, Load, Tick>({
      types: { model: {} as Doc, msg: {} as DocMsg },
      init,
      update: loading,
    });
    expectTypeOf(four).toEqualTypeOf<
      Machine<Doc, DocMsg, Load, Tick, unknown>
    >();
  });
});

// ── what the compiler says ──────────────────────────────────────────────────

// Each test below compiles a program, which a busy machine does slowly.
vi.setConfig({ testTimeout: 60_000 });

const dir = cacheDir("typed-table-init");
const file = join(dir, "doc.ts");
const PRELUDE = `import { defineMachine, type Transitions } from "@kampus/tea";
type Doc =
  | { readonly _tag: "viewing"; readonly text: string }
  | { readonly _tag: "editing"; readonly draft: string }
  | { readonly _tag: "closed" };
type DocMsg = { readonly _tag: "edit"; readonly draft: string } | { readonly _tag: "removed" };
type Load = { readonly _tag: "load"; readonly id: string; readonly from: "cache" | "server" };
export const update: Transitions<Doc, DocMsg, Load> = { viewing: {}, editing: {}, closed: {} };
void defineMachine;
`;

/** Each diagnostic: the source from where it starts to the end of the line, and its last line. */
const refusals = (
  body: string,
  overrides?: ts.CompilerOptions,
): { at: string; says: string }[] => {
  const text = PRELUDE + body;
  const program = inMemoryProgram(dir, new Map([[file, text]]), overrides);
  // The caller's file only: tea's own source is not written for every option a
  // consumer may turn on, and a consumer reads its declarations.
  const caller = program.getSourceFile(file);
  if (caller === undefined) throw new Error(`${file} is not in the program`);
  return ts.getPreEmitDiagnostics(program, caller).map((d) => ({
    at: text.slice(d.start ?? 0).split("\n")[0] ?? "",
    says: (
      ts
        .flattenDiagnosticMessageText(d.messageText, "\n")
        .split("\n")
        .find((line) => /^\s*(Type|Property|Object literal)/.test(line)) ?? ""
    ).trim(),
  }));
};

const call = (init: string): string =>
  `export const m = defineMachine({ init: () => ${init}, update });`;
const annotated = (init: string): string =>
  `export const m = defineMachine({ init: (): readonly [Doc, readonly Load[]] => ${init}, update });`;

describe("a wrong init is refused at the wrong value", () => {
  it.each([
    [
      "a phase the table does not have",
      `[{ _tag: "viewng", text: "" }, []]`,
      `_tag: "viewng"`,
      `Type '"viewng"' is not assignable to type `,
    ],
    [
      "a command payload of the wrong type",
      `[{ _tag: "closed" }, [{ _tag: "load", id: 5, from: "cache" }]]`,
      "id: 5",
      "Type 'number' is not assignable to type 'string'.",
    ],
    [
      "a command payload outside its union",
      `[{ _tag: "closed" }, [{ _tag: "load", id: "a", from: "disk" }]]`,
      `from: "disk"`,
      `Type '"disk"' is not assignable to type '"cache" | "server"'.`,
    ],
    [
      "a command the table does not emit",
      `[{ _tag: "closed" }, [{ _tag: "laod" }]]`,
      `_tag: "laod"`,
      `Type '"laod"' is not assignable to type '"load"'.`,
    ],
  ])("%s, where the annotated call reports it", (_name, init, at, says) => {
    for (const body of [call(init), annotated(init)]) {
      const found = refusals(body);
      expect(found).toHaveLength(1);
      expect(found[0]?.at.startsWith(at)).toBe(true);
      expect(found[0]?.says).toContain(says);
    }
  });

  it.each([
    ["a phase", `{ _tag: "viewng", text: "" }`, `_tag: "viewng"`],
    ["a field", `{ _tag: "viewing", text: 5 }`, `text: 5`],
  ])("%s of a State returned alone, at the wrong value", (_name, state, at) => {
    const [first] = refusals(call(`(${state})`));
    expect(first?.at.startsWith(at)).toBe(true);
  });

  it.each([
    ["Load", "() =>"],
    ["Load", "(_loaded) =>"],
    ["never", "() =>"],
    ["never", "(_loaded) =>"],
  ])("a Cmd that is not in Transitions<…, %s>, from %s", (cmds, head) => {
    const [first] = refusals(`
const table: Transitions<Doc, DocMsg, ${cmds}> = { viewing: {}, editing: {}, closed: {} };
export const m = defineMachine({ init: ${head} [{ _tag: "closed" }, [{ _tag: "laod", id: 5 }]], update: table });`);
    expect(first?.at).toMatch(/^(\{ )?_tag: "laod"/);
  });

  it("an extra property of a State returned alone, at that property", () => {
    const [first] = refusals(
      call(`({ _tag: "viewing", text: "", txet: "x" })`),
    );
    expect(first?.at.startsWith("txet")).toBe(true);
  });

  // In the pair, an extra property on a phase with no optional one compiled
  // before, written `as const`, so only this one can be refused there.
  it.each([
    `({ _tag: "open", noet: "x" })`,
    `[{ _tag: "open", noet: "x" }, []]`,
  ])("a misspelled optional property in %s, at that property", (start) => {
    const [first] = refusals(`
type Door = { readonly _tag: "open"; readonly note?: string } | { readonly _tag: "shut" };
declare const door: Transitions<Door, DocMsg>;
export const m = defineMachine({ init: () => ${start}, update: door });`);
    expect(first?.at.startsWith("noet")).toBe(true);
  });

  it.each([
    [`loaded ? { _tag: "open", noet: "x" } : { _tag: "shut" }`],
    [`loaded ?? { _tag: "open", noet: "x" }`],
    [`{ _tag: "shut", noet: undefined }`],
  ])("a misspelled property in a State returned alone from %s", (start) => {
    const found = refusals(`
type Door = { readonly _tag: "open"; readonly note?: string } | { readonly _tag: "shut" };
declare const door: Transitions<Door, DocMsg>;
export const m = defineMachine({ init: (loaded) => (${start}), update: door });`);
    expect(found).not.toEqual([]);
  });

  // The optional property TypeScript adds to a branch has another type under
  // `exactOptionalPropertyTypes`, which a consumer may turn on.
  it.each([
    true,
    false,
  ])("nothing in a conditional start, exactOptionalPropertyTypes %s", (exactOptionalPropertyTypes) => {
    const found = refusals(
      `import { run } from "@kampus/tea/promise";
const m = defineMachine({
  init: (loaded) => [loaded ? { _tag: "viewing", text: "again" } : { _tag: "closed" }, []],
  update,
});
export const start = () => run(m, { interpret: { load: async () => [] } });`,
      { exactOptionalPropertyTypes },
    );
    expect(found).toEqual([]);
  });

  // TypeScript looks inside a returned expression and not inside a block body.
  // A method or a block body is refused too, on `init`.
  it.each([
    `init() { return { _tag: "viewng", text: "" }; }`,
    `init: () => { return { _tag: "viewing", text: "", txet: "x" }; }`,
  ])("refuses %s on init", (init) => {
    const [first] = refusals(
      `export const m = defineMachine({ ${init}, update });`,
    );
    expect(first?.at.startsWith("init")).toBe(true);
  });

  it.each([
    "<Doc, DocMsg, Load>",
    "<Doc, DocMsg, Load, never>",
    "<Doc, DocMsg, Load, never, unknown>",
  ])("reads defineMachine%s as it always has", (args) => {
    const found = refusals(
      `export const m = defineMachine${args}({ init: () => ({ _tag: "closed" }), update });`,
    );
    expect(found).not.toEqual([]);
  });

  it("leaves the table's own refusals on the table", () => {
    const table = (rows: string): string =>
      `export const t: Transitions<Doc, DocMsg, Load> = ${rows};`;
    const [misspelled] = refusals(
      table(
        `{ viewing: { edt: () => [{ _tag: "closed" }, []] }, editing: {}, closed: {} }`,
      ),
    );
    expect(misspelled?.at.startsWith("edt")).toBe(true);
    const [missing] = refusals(table(`{ viewing: {}, editing: {} }`));
    expect(missing?.at.startsWith("t: Transitions")).toBe(true);
    expect(missing?.says).toContain("Property 'closed' is missing");
    expect(refusals(table(`{ viewing: {}, editing: {}, closed: {} }`))).toEqual(
      [],
    );
  });
});

// The first overload's parameter has two members that exist only to give `init`
// a context. They are types of no machine, so no call may be accepted as one,
// however its discriminators are spelled.
describe("the context members are not machines", () => {
  const NULL_TABLE = "__form: false, update: null";
  const ROWS = "__form: true, init: () => [0, []], update: {}";
  it.each([
    ["the null member", NULL_TABLE],
    ["the null member, given an init", `${NULL_TABLE}, init: () => [0, []]`],
    ["the null member, given any", `${NULL_TABLE}, cmds: any, types: any`],
    ["the literal member", ROWS],
    ["the literal member, given a list", `${ROWS}, cmds: []`],
    ["the literal member, given undefined", `${ROWS}, cmds: undefined`],
    ["the literal member, given any", `${ROWS}, cmds: any, types: any`],
  ])("refuses %s", (_name, fields) => {
    const found = refusals(
      `declare const any: any;\nexport const m = defineMachine({ ${fields} });\nvoid any;`,
    );
    expect(found[0]?.says).toMatch(/is not assignable to type/);
  });
});

it("refuses four type arguments without `types`, as it always has", () => {
  const found = refusals(
    `export const m = defineMachine<Doc, DocMsg, Load, never>({ init: () => [{ _tag: "closed" }, []], update });`,
  );
  expect(found[0]?.says).toMatch(/Property 'types' is missing/);
});

// The last overload exists to place an error, so it may not accept what the
// `types` forms refused.
it.each([
  ["a value that is no `types`", "5"],
  ["a wrong State", "{ model: 1, msg: any }"],
  ["a wrong Msg", "{ model: any, msg: 1 }"],
  ["a wrong Cmd", "{ model: any, msg: any, cmd: 5 }"],
  [
    "no Cmd, though the table emits one",
    "{ model: any as Doc, msg: any as DocMsg }",
  ],
])("refuses `types` that hold %s, beside a typed table", (_name, types) => {
  const found = refusals(
    `declare const any: any;\nexport const m = defineMachine({ types: ${types}, init: () => [{ _tag: "closed" }, []], update });`,
  );
  expect(found[0]?.at).toMatch(/^types/);
});

describe("in an editor", () => {
  let text = "";
  let version = 0;
  const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(PKG_ROOT, "tsconfig.test.json"), ts.sys.readFile)
      .config,
    // Only the options are read; the program is the one file below.
    { ...ts.sys, readDirectory: () => [file] },
    PKG_ROOT,
  );
  const service = ts.createLanguageService({
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    getScriptFileNames: () => [file],
    getScriptVersion: (path) => (path === file ? String(version) : "0"),
    getScriptSnapshot: (path) => {
      const body = path === file ? text : ts.sys.readFile(path);
      return body === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(body);
    },
    fileExists: (path) => path === file || ts.sys.fileExists(path),
    getCurrentDirectory: () => PKG_ROOT,
    getCompilationSettings: () => options,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  });
  /** Load `body` with its `‸` taken out, and return where it was. */
  const caret = (body: string): number => {
    const at = PRELUDE.length + body.indexOf("‸");
    text = PRELUDE + body.replace("‸", "");
    version += 1;
    return at;
  };
  const offered = (body: string): string[] =>
    (service.getCompletionsAtPosition(file, caret(body), {})?.entries ?? [])
      .filter((entry) => entry.kind !== ts.ScriptElementKind.constElement)
      .map((entry) => entry.name);
  const hover = (body: string): string =>
    ts
      .displayPartsToString(
        service.getQuickInfoAtPosition(file, caret(body))?.displayParts,
      )
      .replace(/\s+/g, " ");

  it("offers the starting phases and the command's payload", () => {
    expect(offered(call(`[{ _tag: "‸" }, []]`)).sort()).toEqual([
      "closed",
      "editing",
      "viewing",
    ]);
    expect(
      offered(
        call(`[{ _tag: "closed" }, [{ _tag: "load", id: "", from: "‸" }]]`),
      ).sort(),
    ).toEqual(["cache", "server"]);
  });

  it("hovers as the machine, and narrows by phase", () => {
    const made = call(`[{ _tag: "closed" }, []]`);
    expect(hover(`${made}\n‸m;`)).toBe(
      "const m: Machine<Doc, DocMsg, Load, Sub<never>, unknown>",
    );
    expect(
      hover(
        `${made}\nconst [s] = m.init(null, {}); if (s._tag === "editing") ‸s;`,
      ),
    ).toBe(`const s: { readonly _tag: "editing"; readonly draft: string; }`);
  });

  it("offers the starting phases for a State returned alone", () => {
    expect(offered(call(`({ _tag: "‸" })`))).toEqual([
      "viewing",
      "editing",
      "closed",
    ]);
  });

  // A call that does not compile yet takes its completions from the first
  // overload, so that overload has to stay the `types` + `cmds` form.
  it("still completes a `types` machine that is half written", () => {
    expect(offered(`defineMachine({ types: { ‸ } });`)).toEqual(
      expect.arrayContaining(["model", "msg", "cmd", "sub", "ctx"]),
    );
    expect(
      offered(
        `defineMachine<{ n: number }, DocMsg, Load, never, {}>({ init: () => [{ n: 0 }, []], update: { ‸ } });`,
      ),
    ).toEqual(expect.arrayContaining(["edit", "removed"]));
  });
});
