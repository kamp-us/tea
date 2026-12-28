// #region document
import { defineMachine, type Transitions } from "@kampus/tea";

/** One shared document on screen. `id` says which one. */
export type Doc =
  | { readonly _tag: "viewing"; readonly id: string; readonly text: string }
  | {
      readonly _tag: "editing";
      readonly id: string;
      readonly draft: string;
      readonly decision: "undecided" | "keep_draft";
    }
  | { readonly _tag: "closed" };
export type DocMsg =
  | { readonly _tag: "edit"; readonly draft: string }
  | { readonly _tag: "removed_remotely"; readonly id: string };
// #endregion document

// #region recorded
const recordedTable: Transitions<Doc, DocMsg> = {
  viewing: {
    edit: (s, m) => [
      { _tag: "editing", id: s.id, draft: m.draft, decision: "undecided" },
      [],
    ],
    removed_remotely: () => [{ _tag: "closed" }, []],
  },
  editing: { removed_remotely: () => [{ _tag: "closed" }, []] },
  closed: {},
};
const init = (): Doc => ({ _tag: "viewing", id: "notes", text: "hello" });
const recorded = defineMachine({ init, update: recordedTable });
// #endregion recorded

// #region record
import { recorder } from "@kampus/tea/persistence";
import { run } from "@kampus/tea/promise";

/** Run the messages, and keep the whole recording and its last step. */
async function record(msgs: readonly DocMsg[]) {
  const live = run(recorded, {});
  const all = recorder(live, { captureSteps: true });
  const last = recorder(live, { captureSteps: true, window: 1 });
  const rt = await live.ready;
  for (const msg of msgs) await rt.dispatch(msg);
  await rt.stop();
  return { whole: all.dump(), windowed: last.dump() };
}
const removed: DocMsg = { _tag: "removed_remotely", id: "notes" };
const { whole, windowed } = await record([
  { _tag: "edit", draft: "Dear all" },
  removed,
]);
// #endregion record

// #region find
import { replayTrace, type Trace } from "@kampus/tea/persistence";

const draftOf = (s: Doc) => (s._tag === "editing" ? s.draft : undefined);

/** Replay a recording, and name the first message a draft did not survive. */
function firstLoss(machine: typeof recorded, trace: Trace<Doc, DocMsg>) {
  let before = trace.loaded;
  for (const [i, after] of replayTrace(machine, trace).states.entries()) {
    const msg = trace.msgs[i];
    const draft = before && draftOf(before);
    if (before && msg && draft !== undefined && draftOf(after) !== draft)
      return `step ${(trace.skipped ?? 0) + i + 1}, ${before._tag}.${msg._tag} lost "${draft}"`;
    before = after;
  }
  return "no draft lost";
}
console.log("recorded:", firstLoss(recorded, whole));
// #endregion find

// #region fix
const fixedTable: Transitions<Doc, DocMsg> = {
  ...recordedTable,
  editing: {
    removed_remotely: (s) => [{ ...s, decision: "keep_draft" }, []],
  },
};
const fixed = defineMachine({ init, update: fixedTable });

const editor = replayTrace(fixed, whole);
console.log("fixed:   ", firstLoss(fixed, whole));
console.log("editor:  ", JSON.stringify(editor.actual));
console.log("changed: ", JSON.stringify(editor.divergence?.at));

const viewer = replayTrace(fixed, (await record([removed])).whole);
console.log("viewer:  ", JSON.stringify(viewer.actual));
// #endregion fix

// #region window
console.log("windowed:", firstLoss(recorded, windowed));

// A display that keeps the last message has no State from before it.
const shown = whole.msgs.slice(-1);
const guessed = { ...whole, msgs: shown, steps: undefined };
console.log("guessed: ", firstLoss(recorded, guessed));
console.log("matches: ", replayTrace(recorded, guessed).matches);
// #endregion window
