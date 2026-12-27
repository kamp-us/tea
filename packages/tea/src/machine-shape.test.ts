import { describe, expect, it } from "vitest";
import {
  acceptsOf,
  defineMachine,
  describeMachine,
  type Reducer,
  type Transitions,
  tryApplyCell,
} from "./index";

// ───────────────────────────────────────────────────────────────────────────
// `describeMachine` / `acceptsOf` — the per-state accept-sets as a public
// reading, replacing the `machine.update as Record<string, Record<string,
// unknown>>` cast an external consumer had to write to recover "which Msgs
// does each state accept".
//
// Two things are pinned here, and the second is the reason it is a FUNCTION
// and not a property on the machine:
//   1. the reading itself, per form;
//   2. that anything which rebuilds a machine as a fresh object literal drops
//      a property hung on it, so a property-based design would go blank on
//      the first rebuild while a derived reading keeps telling the truth about
//      the machine it is handed.
// ───────────────────────────────────────────────────────────────────────────

type LightState = { readonly _tag: "red" } | { readonly _tag: "green" };
type LightMsg = { readonly _tag: "go" } | { readonly _tag: "stop" };

function lightMachine() {
  const update: Transitions<LightState, LightMsg, never> = {
    red: { go: () => [{ _tag: "green" }, []], stop: (s) => [s, []] },
    green: { go: (s) => [s, []], stop: () => [{ _tag: "red" }, []] },
  };
  return defineMachine({
    types: { model: {} as LightState, msg: {} as LightMsg, ctx: undefined },
    init: (_loaded) => [{ _tag: "red" }, []],
    update,
  });
}

type CounterState = { readonly count: number };
type CounterMsg = { readonly _tag: "bump" } | { readonly _tag: "reset" };

function counterMachine() {
  const update: Reducer<CounterState, CounterMsg, never> = {
    bump: (s) => [{ count: s.count + 1 }, []],
    reset: () => [{ count: 0 }, []],
  };
  return defineMachine({
    types: { model: {} as CounterState, msg: {} as CounterMsg, ctx: undefined },
    init: () => [{ count: 0 }, []],
    update,
  });
}

describe("describeMachine — transitions form", () => {
  it("reports the form, the states, the Msg union, and the per-state accepts", () => {
    const shape = describeMachine(lightMachine());
    expect(shape).toEqual({
      form: "transitions",
      msgs: ["go", "stop"],
      states: ["red", "green"],
      accepts: { red: ["go", "stop"], green: ["go", "stop"] },
    });
  });

  it("a RAGGED table reports each row's real accept-set, not a uniform one", () => {
    // The dynamic-builder shape: plain `string` discriminants, rows that
    // genuinely differ. This is the case the cast at the consumer existed for.
    type S = { readonly _tag: string };
    type M = { readonly _tag: string };
    const m = defineMachine({
      types: { model: {} as S, msg: {} as M, ctx: undefined },
      init: () => [{ _tag: "idle" }, []],
      update: {
        idle: { start: () => [{ _tag: "busy" }, []] },
        busy: { cancel: () => [{ _tag: "idle" }, []], tick: (s: S) => [s, []] },
      } as unknown as Transitions<S, M, never>,
    });
    const shape = describeMachine(m);
    expect(shape.form).toBe("transitions");
    if (shape.form !== "transitions") return;
    expect(shape.accepts).toEqual({
      idle: ["start"],
      busy: ["cancel", "tick"],
    });
    expect(shape.msgs).toEqual(["start", "cancel", "tick"]);
  });
});

describe("describeMachine — a hidden row", () => {
  const cell = (s: unknown) => [s, []] as const;
  const late = { value: { toString: cell }, enumerable: false };

  it("is listed with its cells, in declaration order", () => {
    const update = Object.defineProperty({ idle: {} }, "late", late);
    expect(describeMachine({ update })).toEqual({
      form: "transitions",
      msgs: ["toString"],
      states: ["idle", "late"],
      accepts: { idle: [], late: ["toString"] },
    });
  });

  it("is enough on its own to make a transitions table", () => {
    const update = Object.defineProperty({}, "late", late);
    expect(describeMachine({ update })).toEqual({
      form: "transitions",
      msgs: ["toString"],
      states: ["late"],
      accepts: { late: ["toString"] },
    });
  });
});

describe("describeMachine — an entry that is no row", () => {
  it("is not a state, as dispatch says it has no row", () => {
    const update = { open: {}, closed: null, count: 1 };
    const machine = { update, __form: "transitions" as const };
    expect(describeMachine(machine)).toEqual({
      form: "transitions",
      msgs: [],
      states: ["open"],
      accepts: { open: [] },
    });
    const why = (tag: string) => {
      const r = tryApplyCell(machine, { _tag: tag }, { _tag: "go" });
      return r._tag === "Err" ? r.error.message : "ran";
    };
    expect(why("closed")).toContain('table has no "closed" row.');
    expect(why("open")).toContain('Check the "open" row');
  });
});

describe("describeMachine — reducer form", () => {
  it("carries the Msg set and NO per-state accepts (they do not exist)", () => {
    const shape = describeMachine(counterMachine());
    expect(shape).toEqual({ form: "reducer", msgs: ["bump", "reset"] });
    // The union is discriminated on `form`, so `accepts` is not merely absent
    // at runtime — it is unreachable in the type. Narrowing is the only way in.
    expect("accepts" in shape).toBe(false);
    expect("states" in shape).toBe(false);
  });

  it("an empty update is a reducer with no msgs", () => {
    expect(describeMachine({ update: {} })).toEqual({
      form: "reducer",
      msgs: [],
    });
  });
});

describe("acceptsOf", () => {
  it("answers per state for a transitions machine", () => {
    const m = lightMachine();
    expect(acceptsOf(m, "red")).toEqual(["go", "stop"]);
    expect(acceptsOf(m, "green")).toEqual(["go", "stop"]);
  });

  it("a state with no row accepts nothing", () => {
    expect(acceptsOf(lightMachine(), "amber")).toEqual([]);
  });

  it("a reducer accepts its whole Msg set in every state — the true answer", () => {
    // Not a stand-in for a missing accept-set: a flat reducer's dispatch never
    // reads the state, so the accept-set genuinely is state-independent.
    const m = counterMachine();
    expect(acceptsOf(m, "anything")).toEqual(["bump", "reset"]);
    expect(acceptsOf(m, "")).toEqual(["bump", "reset"]);
  });
});
