// The page shows `document` from that file above `table`, imports included.
import { defineMachine, type Transitions } from "@kampus/tea";
import type { Doc, DocMsg } from "./find-a-lost-draft";

// #region table
const update: Transitions<Doc, DocMsg> = {
  viewing: {
    edit: (s, m) => [
      { _tag: "editing", id: s.id, draft: m.draft, decision: "undecided" },
      [],
    ],
    removed_remotely: () => [{ _tag: "closed" }, []],
  },
  editing: {
    // A second removal has nothing left to decide, so it returns the same State.
    removed_remotely: (s) =>
      s.decision === "keep_draft"
        ? [s, []]
        : [{ ...s, decision: "keep_draft" }, []],
  },
  closed: {},
};
const doc = defineMachine({
  init: () => ({ _tag: "viewing", id: "notes", text: "hello" }),
  update,
  // A removal names its document. One for another document is dropped.
  identity: {
    ofState: (s) => (s._tag === "closed" ? undefined : s.id),
    ofMsg: (m) => (m._tag === "removed_remotely" ? m.id : undefined),
  },
});
// #endregion table

// #region ask
import { acceptedTypes, acceptsOf, msgKeysOf } from "@kampus/tea";

const [opened] = doc.init(null, undefined);
console.log("this State:", acceptedTypes(doc, opened).join(", "));
console.log("editing:   ", acceptsOf(doc, "editing").join(", "));
console.log("document:  ", msgKeysOf(doc).join(", "));
// #endregion ask

// #region deliver
import { tryApplyCell } from "@kampus/tea";

/** The one decision. A preview and a delivery both ask it. */
const decide = (state: Doc, msg: DocMsg) => {
  const answer = tryApplyCell(doc, state, msg);
  return answer._tag === "Ok"
    ? { allowed: true as const, state: answer.value[0] }
    : { allowed: false as const, state, accepts: answer.error.acceptedTypes };
};

let current: Doc = opened;
const edit: DocMsg = { _tag: "edit", draft: "Dear all" };
console.log("preview:   ", JSON.stringify(decide(current, edit)));

// The document is removed before the edit is delivered.
current = decide(current, { _tag: "removed_remotely", id: "notes" }).state;
console.log("delivered: ", JSON.stringify(decide(current, edit)));
// #endregion deliver

// #region outcomes
import {
  applyCellChecked,
  matchesIdentity,
  NoCellError,
  replay,
} from "@kampus/tea";

const outcomeOf = (state: Doc, msg: DocMsg): string => {
  if (!matchesIdentity(doc.identity, state, msg)) return "dropped, no cell ran";
  try {
    const [next] = applyCellChecked(doc, state, msg);
    return next === state ? "unchanged, its cell chose that" : next._tag;
  } catch (error) {
    if (error instanceof NoCellError) return "refused, no such cell";
    throw error;
  }
};

const removal: DocMsg = { _tag: "removed_remotely", id: "notes" };
const stale: DocMsg = { _tag: "removed_remotely", id: "an older document" };
const { state: kept } = replay(doc, { msgs: [edit, removal], ctx: undefined });
console.log("edit:      ", outcomeOf(kept, edit));
console.log("removal:   ", outcomeOf(kept, removal));
console.log("stale:     ", outcomeOf(kept, stale));

const again = replay(doc, {
  msgs: [edit, removal, removal, stale],
  ctx: undefined,
});
console.log("replayed:  ", JSON.stringify(again.state));
// #endregion outcomes
