// Type-level test for #568, #639 and #782: `SpawnSteps.notify` cannot fail,
// because `spawn` runs it on a fiber nothing reads, and `send` carries no failure,
// so it goes in bare. Only the handle `ready` gives has `send`, so a `notify`
// over a hand-built one does not compile. Compiled by `pnpm typecheck`;
// every `@ts-expect-error` must sit on a line that fails.

import { Effect } from "effect";
import { defineMachine } from "../index";
import {
  type EffectBootingRuntime,
  type EffectRun,
  type EffectRuntime,
  run,
  type SpawnSteps,
} from "./index";

type ParentState = { readonly stopped: readonly string[] };
type ParentMsg = { readonly _tag: "child_stopped"; readonly id: string };
const parent = defineMachine({
  types: { model: {} as ParentState, msg: {} as ParentMsg },
  init: (loaded) => [loaded ?? { stopped: [] }, []],
  update: {
    child_stopped: (s, m) => [{ stopped: [...s.stopped, m.id] }, []],
  },
});

declare const parentRun: EffectRun<ParentState, ParentMsg>;
declare const handBuilt: EffectRuntime<ParentState, ParentMsg>;
const msg = { _tag: "child_stopped", id: "a" } as const;

const rest = {
  start: () => Effect.void,
  enrol: () => Effect.void,
  remove: Effect.void,
};

const bare: SpawnSteps<void> = {
  ...rest,
  notify: parentRun.send(msg),
};

const failing: SpawnSteps<void> = {
  ...rest,
  // @ts-expect-error `notify` cannot fail
  notify: Effect.fail("no parent" as const),
};

// One parent, three spawned children, each stop told to the parent: the hand-built
// parent cannot be written, so no child's notice is lost to it.
const notices = (["a", "b", "c"] as const).map((id) => ({
  real: { ...rest, notify: parentRun.send({ ...msg, id }) },
  spread: { ...rest, notify: { ...parentRun }.send({ ...msg, id }) },
  // @ts-expect-error a parent handle built by hand has no `send`
  handBuilt: { ...rest, notify: handBuilt.send({ ...msg, id }) },
}));

// A real handle still fits where the plain types are asked for.
const fromProgram = Effect.gen(function* () {
  const booting = yield* run(parent, {});
  const plain: EffectRuntime<ParentState, ParentMsg> = yield* booting.ready;
  const plainBooting: EffectBootingRuntime<ParentState, ParentMsg> = booting;
  return [plain, plainBooting];
});

void [bare, failing, notices, fromProgram];
