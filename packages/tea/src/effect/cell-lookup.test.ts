/**
 * Which cell a Msg runs, and what a person is told when the screen did not
 * change. Both answers must be the same from every surface: inspection,
 * `applyCell` and `tryApplyCell`, a run on either engine, and replay.
 */

import { Cause, Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import {
  acceptedTypes,
  acceptsOf,
  applyCell,
  type BootingRuntime,
  type Cmd,
  defineMachine,
  describeMachine,
  foldMsgs,
  IdentityDropNotice,
  matchesIdentity,
  msgKeysOf,
  NoCellError,
  noop,
  type OnError,
  replay,
  type Transitions,
  tryApplyCell,
  tryFoldMsgs,
} from "../index";
import { recorder, replayTrace, type Trace } from "../persistence";
import { run as runPromise } from "../promise";
import { run as runEffect } from "./index";

type Save = Cmd<"save"> & { readonly text: string };
type Doc =
  | { readonly _tag: "open"; readonly request: number; readonly text: string }
  | { readonly _tag: "closed"; readonly text: string };
type DocMsg =
  | { readonly _tag: "edit"; readonly request: number; readonly text: string }
  | { readonly _tag: "saved"; readonly answers: number }
  | { readonly _tag: "refresh" }
  | { readonly _tag: "close" }
  | { readonly _tag: "reopen" };

const OPEN: Doc = { _tag: "open", request: 2, text: "draft" };
const CLOSED: Doc = { _tag: "closed", text: "draft" };

const docMachine = defineMachine({
  types: { model: {} as Doc, msg: {} as DocMsg, cmd: {} as Save },
  init: (loaded) => [loaded ?? OPEN, []],
  update: {
    open: {
      // The owner declines an edit made under another request.
      edit: (s, m) =>
        m.request === s.request
          ? [{ ...s, text: m.text }, [{ _tag: "save", text: m.text }]]
          : [s, []],
      saved: (s, m) => [{ ...s, text: `${s.text} (saved ${m.answers})` }, []],
      refresh: noop,
      close: (s) => [{ _tag: "closed", text: s.text }, []],
    },
    // `edit` is left out: a typed refusal.
    closed: { reopen: (s) => [{ _tag: "open", request: 1, text: s.text }, []] },
  },
  identity: {
    ofState: (s) => (s._tag === "open" ? s.request : undefined),
    ofMsg: (m) => (m._tag === "saved" ? m.answers : undefined),
  },
});

/** What one Msg did, as a host can tell it from public results alone. */
type Told =
  | { readonly did: "refused"; readonly why: string }
  | { readonly did: "dropped" }
  | {
      readonly did: "ran";
      readonly sameState: boolean;
      readonly state: unknown;
      readonly cmds: readonly unknown[];
    };

type AnyMsg = { readonly _tag: string };

function offline(state: Doc, msg: DocMsg): Told {
  const stepped = tryApplyCell<Doc, DocMsg, Save>(docMachine, state, msg);
  if (stepped._tag === "Err")
    return { did: "refused", why: stepped.error.message };
  const [next, cmds] = stepped.value;
  if (!matchesIdentity(docMachine.identity, state, msg)) {
    expect(next).toBe(state);
    expect(cmds).toEqual([]);
    return { did: "dropped" };
  }
  return { did: "ran", sameState: next === state, state: next, cmds };
}

/** The members both engines' runs share, with `dispatch` as a Promise. */
interface Live {
  readonly dispatch: (msg: DocMsg) => Promise<void>;
  readonly getState: () => Doc;
  readonly observe: (
    observer: (msg: DocMsg, state: Doc, cmds?: readonly Cmd[]) => void,
  ) => unknown;
}

async function live(
  runtime: Live,
  reports: unknown[],
  msg: DocMsg,
): Promise<Told> {
  const before = runtime.getState();
  let ran: Told | undefined;
  runtime.observe((_msg, state, cmds) => {
    ran = { did: "ran", sameState: state === before, state, cmds: cmds ?? [] };
  });
  try {
    await runtime.dispatch(msg);
  } catch (error) {
    expect(error).toBeInstanceOf(NoCellError);
    expect(runtime.getState()).toBe(before);
    expect(ran).toBeUndefined();
    return { did: "refused", why: (error as NoCellError).message };
  }
  if (ran !== undefined) return ran;
  expect(reports).toEqual([expect.any(IdentityDropNotice)]);
  expect(runtime.getState()).toBe(before);
  return { did: "dropped" };
}

async function onPromise(state: Doc, msg: DocMsg): Promise<Told> {
  const reports: unknown[] = [];
  const onError: OnError = (error) => {
    reports.push(error);
  };
  const machine = { ...docMachine, init: () => [state, []] as const };
  const runtime = await runPromise(machine, {
    interpret: { save: async () => {} },
    onError,
  }).ready;
  try {
    return await live(runtime, reports, msg);
  } finally {
    await runtime.stop();
  }
}

/** Run an Effect, rejecting with its failure or defect as it stands. */
async function settle<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

function onEffect(state: Doc, msg: DocMsg): Promise<Told> {
  const reports: unknown[] = [];
  const machine = { ...docMachine, init: () => [state, []] as const };
  return settle(
    Effect.scoped(
      Effect.gen(function* () {
        const booting = yield* runEffect(machine, {
          interpret: { save: () => Effect.void },
          onError: (error) => {
            reports.push(error);
          },
        });
        const runtime = yield* booting.ready;
        return yield* Effect.promise(() =>
          live(
            {
              dispatch: (m) => settle(runtime.dispatch(m)),
              getState: () => runtime.getState(),
              observe: (observer) => runtime.observe(observer),
            },
            reports,
            msg,
          ),
        );
      }),
    ),
  );
}

const EDIT_WHEN_CLOSED =
  '@kampus/tea: no update cell for msg._tag "edit" in state "closed" — ' +
  "no update handler ran, so the state did not change and no Cmds were " +
  `returned. Check the "closed" row of the machine's update table. ` +
  'This state accepts: "reopen".';

const CASES: readonly (readonly [string, Doc, DocMsg, Told])[] = [
  [
    "a typed omission is refused",
    CLOSED,
    { _tag: "edit", request: 2, text: "new" },
    { did: "refused", why: EDIT_WHEN_CLOSED },
  ],
  [
    "an explicit noop ran and kept the state",
    OPEN,
    { _tag: "refresh" },
    { did: "ran", sameState: true, state: OPEN, cmds: [] },
  ],
  [
    "an edit its owner declines ran and kept the state",
    OPEN,
    { _tag: "edit", request: 1, text: "new" },
    { did: "ran", sameState: true, state: OPEN, cmds: [] },
  ],
  [
    "a stale reply is dropped before any cell",
    OPEN,
    { _tag: "saved", answers: 1 },
    { did: "dropped" },
  ],
  [
    "a handled edit gives the new state and its Cmd",
    OPEN,
    { _tag: "edit", request: 2, text: "new" },
    {
      did: "ran",
      sameState: false,
      state: { _tag: "open", request: 2, text: "new" },
      cmds: [{ _tag: "save", text: "new" }],
    },
  ],
];

describe("why the screen did or did not change", () => {
  it.each(
    CASES,
  )("%s, offline and on both engines", async (_name, state, msg, told) => {
    expect(offline(state, msg)).toEqual(told);
    expect(await onPromise(state, msg)).toEqual(told);
    expect(await onEffect(state, msg)).toEqual(told);
  });

  it.each(CASES)("%s, in replay", (_name, state, msg, told) => {
    const folded = tryFoldMsgs<Doc, DocMsg, Save>(docMachine, state, [msg]);
    const trace: Trace<Doc, DocMsg> = {
      loaded: state,
      msgs: [msg],
      finalState: state,
    };
    const replayed = replayTrace(docMachine, trace);
    if (told.did === "refused") {
      expect(folded._tag === "Err" && folded.error.error.message).toBe(
        told.why,
      );
      expect(replayed.refusal).toEqual({
        index: 0,
        msg,
        stateName: "closed",
        acceptedTypes: ["reopen"],
      });
      expect(() =>
        replay(docMachine, { loaded: state, msgs: [msg], ctx: undefined }),
      ).toThrow(told.why);
      return;
    }
    const after = told.did === "ran" ? told.state : state;
    const cmds = told.did === "ran" ? told.cmds : [];
    expect(folded).toEqual({ _tag: "Ok", value: after });
    expect(replayed).toMatchObject({ states: [after], cmds: [cmds] });
    expect(
      replay(docMachine, { loaded: state, msgs: [msg], ctx: undefined }),
    ).toMatchObject({ state: after, cmds });
  });

  // A recording holds what ran. So a replay shows the noop and the declined edit,
  // and the stale reply and the refused edit only by their absence.
  const SESSION: readonly DocMsg[] = [
    { _tag: "refresh" },
    { _tag: "saved", answers: 1 },
    { _tag: "edit", request: 1, text: "new" },
    { _tag: "edit", request: 2, text: "new" },
    { _tag: "close" },
    { _tag: "edit", request: 2, text: "newer" },
  ];
  const RAN = SESSION.filter((_, at) => at !== 1 && at !== 5);

  async function record(engine: "promise" | "effect") {
    const reports: unknown[] = [];
    const refusals: NoCellError[] = [];
    const onError: OnError = (error) => {
      reports.push(error);
    };
    const keep = (error: unknown) => {
      if (!(error instanceof NoCellError)) throw error;
      refusals.push(error);
    };
    if (engine === "promise") {
      const booting = runPromise(docMachine, {
        interpret: { save: async () => {} },
        onError,
      });
      const recording = recorder(booting, { captureSteps: true });
      const runtime = await booting.ready;
      for (const msg of SESSION) await runtime.dispatch(msg).catch(keep);
      await runtime.stop();
      return { trace: recording.dump(), reports, refusals };
    }
    return settle(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* runEffect(docMachine, {
            interpret: { save: () => Effect.void },
            onError,
          });
          // The recorder reads only the observers both engines' handles share.
          const recording = recorder(
            booting as unknown as BootingRuntime<Doc, DocMsg>,
            { captureSteps: true },
          );
          const runtime = yield* booting.ready;
          for (const msg of SESSION)
            yield* Effect.promise(() =>
              settle(runtime.dispatch(msg)).catch(keep),
            );
          return { trace: recording.dump(), reports, refusals };
        }),
      ),
    );
  }

  it.each([
    "promise",
    "effect",
  ] as const)("a session recorded on the %s engine replays to the same account", async (engine) => {
    const { trace, reports, refusals } = await record(engine);
    expect(reports).toEqual([expect.any(IdentityDropNotice)]);
    expect(refusals.map((e) => e.message)).toEqual([EDIT_WHEN_CLOSED]);
    expect(trace.msgs).toEqual(RAN);

    const replayed = replayTrace(docMachine, trace);
    expect(replayed.matches).toBe(true);
    expect(replayed.states).toEqual(trace.steps?.map((step) => step.state));
    expect(replayed.cmds).toEqual([
      [],
      [],
      [{ _tag: "save", text: "new" }],
      [],
    ]);

    // Folded whole, the session drops the stale reply and stops at the refusal
    // the live run gave, with the same message.
    const folded = tryFoldMsgs<Doc, DocMsg, Save>(docMachine, OPEN, SESSION);
    expect(folded._tag === "Err" && folded.error.index).toBe(5);
    expect(folded._tag === "Err" && folded.error.error.message).toBe(
      refusals[0]?.message,
    );
  });

  it("a reply that is stale and has no cell is still dropped, not refused", () => {
    const update = { open: {}, closed: {} };
    const bare = { ...docMachine, update, __form: "transitions" as const };
    const stale: DocMsg = { _tag: "saved", answers: 1 };
    expect(applyCell(bare, OPEN, stale)).toEqual([OPEN, []]);
    expect(tryApplyCell(bare, OPEN, stale)).toEqual({
      _tag: "Ok",
      value: [OPEN, []],
    });
  });
});

// === own cells, and names every object inherits ===

type Phase = { readonly _tag: string; readonly n: number };
const bump = (s: Phase) => [{ ...s, n: s.n + 1 }, []] as const;
const at = (tag: string): Phase => ({ _tag: tag, n: 0 });

/** Dynamic tables: their tags are plain strings, as when built in a loop. */
function dynamic(update: object) {
  return defineMachine({
    types: { model: {} as Phase, msg: {} as AnyMsg, ctx: undefined },
    init: (loaded) => [loaded ?? at("idle"), []],
    update: update as Transitions<Phase, AnyMsg, never>,
  });
}

/** Every surface's answer to "does `state` take `tag`?", which must be one answer. */
async function answers(update: object, stateTag: string, tag: string) {
  const machine = dynamic(update);
  const state = at(stateTag);
  const msg = { _tag: tag };
  const stored = { ...machine, init: () => [state, []] as const };
  const took = async (step: () => unknown): Promise<unknown> => {
    try {
      await step();
      return true;
    } catch (error) {
      if (error instanceof NoCellError) return false;
      return error;
    }
  };
  const shape = describeMachine(machine);
  return {
    msgKeysOf: msgKeysOf(machine).includes(tag),
    describeMachine:
      shape.form === "reducer"
        ? shape.msgs.includes(tag)
        : shape.states.includes(stateTag) &&
          shape.msgs.includes(tag) &&
          shape.accepts[stateTag]?.includes(tag) === true,
    acceptedTypes: acceptedTypes(machine, state).includes(tag),
    acceptsOf: acceptsOf(machine, stateTag).includes(tag),
    applyCell: await took(() => applyCell(machine, state, msg)),
    tryApplyCell: tryApplyCell(machine, state, msg)._tag === "Ok",
    foldMsgs: await took(() => foldMsgs(machine, state, [msg])),
    replay: await took(() =>
      replay(machine, { loaded: state, msgs: [msg], ctx: undefined }),
    ),
    promise: await took(async () => {
      const runtime = await runPromise(stored, { ctx: undefined }).ready;
      try {
        await runtime.dispatch(msg);
        expect(runtime.getState().n).toBe(1);
      } finally {
        await runtime.stop();
      }
    }),
    effect: await took(() =>
      settle(
        Effect.scoped(
          Effect.gen(function* () {
            const booting = yield* runEffect(stored, { ctx: undefined });
            const runtime = yield* booting.ready;
            yield* runtime.dispatch(msg);
            expect(runtime.getState().n).toBe(1);
          }),
        ),
      ),
    ),
  };
}

const everywhere = (answer: boolean) => ({
  msgKeysOf: answer,
  describeMachine: answer,
  acceptedTypes: answer,
  acceptsOf: answer,
  applyCell: answer,
  tryApplyCell: answer,
  foldMsgs: answer,
  replay: answer,
  promise: answer,
  effect: answer,
});

/** An object whose `prototype` carries entries its author did not declare on it. */
const inheriting = (prototype: object, own: object): object =>
  Object.assign(Object.create(prototype), own);

/** A row that is itself a function, as a class with static cells is. */
const callableRow = Object.defineProperty(
  Object.assign(() => {}, { go: bump, toString: bump }),
  "hidden",
  { value: bump, enumerable: false },
);

/** `table` with `value` declared under `key` as a non-enumerable own property. */
const hiding = (table: object, key: string, value: unknown): object =>
  Object.defineProperty(table, key, { value, enumerable: false });

describe("only a table's own callable cells count, on every surface", () => {
  it.each([
    ["flat: inherited toString", { go: bump }, "idle", "toString", false],
    [
      "flat: own toString",
      { go: bump, toString: bump },
      "idle",
      "toString",
      true,
    ],
    ["flat: inherited constructor", { go: bump }, "idle", "constructor", false],
    [
      "flat: cell on a prototype",
      inheriting({ stop: bump }, { go: bump }),
      "idle",
      "stop",
      false,
    ],
    ["flat: own non-callable", { go: bump, stop: "no" }, "idle", "stop", false],
    [
      "phased: inherited toString",
      { idle: { go: bump } },
      "idle",
      "toString",
      false,
    ],
    [
      "phased: own toString",
      { idle: { go: bump, toString: bump } },
      "idle",
      "toString",
      true,
    ],
    [
      "phased: cell on a prototype row",
      { idle: inheriting({ stop: bump }, { go: bump }) },
      "idle",
      "stop",
      false,
    ],
    [
      "phased: own non-callable",
      { idle: { go: bump, stop: null } },
      "idle",
      "stop",
      false,
    ],
    [
      "phased: row on a prototype",
      inheriting({ late: { go: bump } }, { idle: {} }),
      "late",
      "go",
      false,
    ],
    [
      "phased: Object.prototype member as a row",
      { idle: { go: bump } },
      "toString",
      "call",
      false,
    ],
    [
      "phased: __proto__ as a row",
      { idle: { go: bump } },
      "__proto__",
      "toString",
      false,
    ],
    [
      "phased: own row named toString",
      { idle: {}, toString: { go: bump } },
      "toString",
      "go",
      true,
    ],
    [
      "phased: non-enumerable own cell on a callable row",
      { idle: {}, late: callableRow },
      "late",
      "hidden",
      true,
    ],
    [
      "phased: own toString on a callable row",
      { idle: {}, late: callableRow },
      "late",
      "toString",
      true,
    ],
    [
      "phased: Function.prototype member on a callable row",
      { idle: {}, late: callableRow },
      "late",
      "call",
      false,
    ],
    [
      "flat: hidden cell beside a visible one",
      hiding({ go: bump }, "stop", bump),
      "idle",
      "stop",
      true,
    ],
    [
      "flat: every cell hidden",
      hiding({}, "toString", bump),
      "idle",
      "toString",
      true,
    ],
    [
      "phased: hidden cell in a visible row",
      { idle: hiding({}, "stop", bump) },
      "idle",
      "stop",
      true,
    ],
    [
      "phased: hidden row beside a visible one",
      hiding({ idle: {} }, "late", { toString: bump }),
      "late",
      "toString",
      true,
    ],
    [
      "phased: every row hidden",
      hiding({}, "late", { toString: bump }),
      "late",
      "toString",
      true,
    ],
    [
      "phased: hidden cell in a hidden row",
      hiding({}, "late", hiding({}, "stop", bump)),
      "late",
      "stop",
      true,
    ],
    [
      "phased: inherited toString in a hidden row",
      hiding({}, "late", { go: bump }),
      "late",
      "toString",
      false,
    ],
    [
      "phased: hidden row on a prototype",
      inheriting(hiding({}, "late", { go: bump }), { idle: {} }),
      "late",
      "go",
      false,
    ],
    [
      "phased: hidden value that is no row",
      hiding({ idle: {} }, "late", 1),
      "late",
      "go",
      false,
    ],
    [
      "phased: hidden row on a callable table",
      hiding(Object.assign(class {}, { idle: {} }), "late", { go: bump }),
      "late",
      "go",
      true,
    ],
    [
      "phased: a callable table's own prototype",
      Object.assign(class {}, { idle: { go: bump } }),
      "prototype",
      "constructor",
      false,
    ],
  ] as const)("%s", async (_name, update, state, tag, taken) => {
    expect(await answers(update, state, tag)).toEqual(everywhere(taken));
  });

  it("inspection lists the same cells: own and callable, and no inherited row", () => {
    const flat = dynamic({ go: bump, toString: bump, junk: 1 });
    expect(msgKeysOf(flat)).toEqual(["go", "toString"]);
    expect(describeMachine(flat)).toEqual({
      form: "reducer",
      msgs: ["go", "toString"],
    });
    const phased = dynamic(
      inheriting(
        { late: { stop: bump } },
        { idle: { go: bump, junk: 1 }, toString: { stop: bump }, done: {} },
      ),
    );
    expect(describeMachine(phased)).toEqual({
      form: "transitions",
      msgs: ["go", "stop"],
      states: ["idle", "toString", "done"],
      accepts: { idle: ["go"], toString: ["stop"], done: [] },
    });
  });
});

describe("the refusal names the place it looked", () => {
  const why = (update: object, state: Phase | null, tag: string): string => {
    const stepped = tryApplyCell(dynamic(update), state as Phase, {
      _tag: tag,
    });
    if (stepped._tag === "Ok") throw new Error("expected a refusal");
    return stepped.error.message.slice(
      stepped.error.message.indexOf("returned. ") + "returned. ".length,
    );
  };

  it.each([
    [
      "a flat table",
      { go: bump },
      at("idle"),
      `Check the machine's flat update table, keyed by msg._tag. This state accepts: "go".`,
    ],
    [
      "an empty row",
      { idle: { go: bump }, done: {} },
      at("done"),
      `Check the "done" row of the machine's update table. This state accepts no Msg at all.`,
    ],
    [
      "a phase with no row",
      { idle: { go: bump } },
      at("gone"),
      `The machine's update table has no "gone" row. This state accepts no Msg at all.`,
    ],
    [
      "no state",
      { idle: { go: bump } },
      null,
      "There was no state to handle it in. This state accepts no Msg at all.",
    ],
  ] as const)("%s", (_name, update, state, expected) => {
    expect(why(update, state, "toString")).toBe(expected);
  });

  it("an error built by hand from its three public arguments still reads whole", () => {
    expect(new NoCellError("edit", "closed", ["reopen"]).message).toBe(
      EDIT_WHEN_CLOSED.replace(
        `the "closed" row of the machine's`,
        "the machine's",
      ),
    );
  });
});
