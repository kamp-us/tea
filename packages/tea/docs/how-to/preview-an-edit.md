# Preview an edit

A screen shows that an edit is allowed. Before the edit arrives, someone removes the
document. Ask the [machine](../glossary.md#machine) both times: the preview is a
picture, and the answer on delivery decides.

In an empty directory, with Node 22.6.0 or newer:

```sh
npm init -y
npm pkg set type=module
npm install @kampus/tea
npm install --save-dev typescript
```

The `ts` blocks below are one file, `preview.ts`, in order. Check and run it with:

```sh
npx tsc --noEmit --strict --target es2023 --module nodenext preview.ts
node --experimental-strip-types preview.ts
```

## 1. Keep every decision in one table

This builds on the corrected `editing` decision in
[Find a lost draft](./find-a-lost-draft.md). It adds an `identity`, and a branch for a
repeated removal so that step 4 can show an unchanged result:

```ts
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
```

```ts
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
```

## 2. Ask the question you have

| You hold | Call | It answers |
| --- | --- | --- |
| The current State | `acceptedTypes(doc, state)` | What this State accepts |
| Only a phase name | `acceptsOf(doc, "editing")` | What that phase accepts |
| Neither | `msgKeysOf(doc)` | What any phase accepts |

```ts
import { acceptedTypes, acceptsOf, msgKeysOf } from "@kampus/tea";

const [opened] = doc.init(null, undefined);
console.log("this State:", acceptedTypes(doc, opened).join(", "));
console.log("editing:   ", acceptsOf(doc, "editing").join(", "));
console.log("document:  ", msgKeysOf(doc).join(", "));
```

```text
this State: edit, removed_remotely
editing:    removed_remotely
document:   edit, removed_remotely
```

Hover a call in your editor to see what it takes: `state: Doc` for `acceptedTypes`,
`stateType: string` for `acceptsOf`. A phase name is not a State, so this mistake does not compile:

```diff
-console.log("this State:", acceptedTypes(doc, opened).join(", "));
+console.log("this State:", acceptedTypes(doc, "viewing").join(", "));
```

```text
preview.ts(47,47): error TS2345: Argument of type '"viewing"' is not assignable to parameter of type '{ readonly _tag: string; } | { readonly "acceptedTypes takes a State value. To ask by phase name, call acceptsOf(machine, stateType)": never; } | null | undefined'.
```

Pass the State, or call `acceptsOf(doc, "viewing")`, which answers
`edit, removed_remotely`. `acceptsOf` takes any string, so a misspelled phase compiles
and answers `[]`.

## 3. Preview, then decide again on delivery

`tryApplyCell` runs one update cell and changes nothing you hold, so a preview and a
delivery can ask the same question. Only the State differs:

```ts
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
```

```text
preview:    {"allowed":true,"state":{"_tag":"editing","id":"notes","draft":"Dear all","decision":"undecided"}}
delivered:  {"allowed":false,"state":{"_tag":"closed"},"accepts":[]}
```

Do not store `allowed`, or a list from step 2, as permission to deliver. The screen
and the store carry the message; the table decides. A
[running](../glossary.md#run) machine checks each message as it is delivered too: its
`dispatch` rejects with the same `NoCellError`.

## 4. Tell three quiet answers apart

After the draft is kept, three messages leave the State as it was, for three reasons.
`applyCellChecked` throws for a missing cell. For the other two it returns the same
State, so ask `matchesIdentity` whether the message was for this document:

```ts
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
```

```text
edit:       refused, no such cell
removal:    unchanged, its cell chose that
stale:      dropped, no cell ran
replayed:   {"_tag":"editing","id":"notes","draft":"Dear all","decision":"keep_draft"}
```

`replay` treats them the same way: the repeated and the stale removal leave the draft
alone, and a message with no cell throws `NoCellError`. `tryApplyCell` returns `Ok`
for a dropped message, because it is not a refusal.

## Further reading

- [Which update form, and what a missing cell means](../explanation/pick-an-update-form.md)
- [Ignore an answer that arrives too late](./ignore-a-late-answer.md): `identity` for replies.
