# Find a lost draft

Someone was editing a shared document when it was removed elsewhere. The screen
closed and their draft was gone. Record the run, find the message that lost the
draft, and change only the decision that lost it.

In an empty directory, with Node 22.6.0 or newer:

```sh
npm init -y
npm pkg set type=module
npm install @kampus/tea
npm install --save-dev typescript
```

The `ts` blocks below are one file, `draft.ts`, in order. Check and run it with:

```sh
npx tsc --noEmit --strict --target es2023 --module nodenext draft.ts
node --experimental-strip-types draft.ts
```

## 1. Record the loss

The document has three phases. This table is the one the user ran:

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
```

A [`recorder`](../reference/persistence.md#recorder) keeps the
[messages](../glossary.md#msg) and the State they start from, called the anchor. It
decides nothing. `last` keeps one step only, for step 4:

```ts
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
```

## 2. Find the first message that lost it

[`replayTrace`](../reference/persistence.md#replayTrace) runs the recorded messages
through the table again, with no engine. The first State without the draft names the
message, and the State before it names the row:

```ts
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
```

```text
recorded: step 2, editing.removed_remotely lost "Dear all"
```

The `editing` row treats a removal as the `viewing` row does.

## 3. Change that one decision

Every other row stays the same. Replay the same recording through the new table:

```ts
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
```

```text
fixed:    no draft lost
editor:   {"_tag":"editing","id":"notes","draft":"Dear all","decision":"keep_draft"}
changed:  {"index":1,"msg":{"_tag":"removed_remotely","id":"notes"}}
viewer:   {"_tag":"closed"}
```

The exact draft survives, `changed` is the first step whose result differs from the
recording, and someone who was only viewing still sees the document close.

## 4. Keep the anchor with a short history

A bounded recording drops the first edit. It still shows the loss, because `recorder`
moves the anchor to the State before the oldest message it kept. A display that keeps
only the last messages has no such State, so its messages start from the wrong one:

```ts
console.log("windowed:", firstLoss(recorded, windowed));

// A display that keeps the last message has no State from before it.
const shown = whole.msgs.slice(-1);
const guessed = { ...whole, msgs: shown, steps: undefined };
console.log("guessed: ", firstLoss(recorded, guessed));
console.log("matches: ", replayTrace(recorded, guessed).matches);
```

```text
windowed: step 2, editing.removed_remotely lost "Dear all"
guessed:  no draft lost
matches:  true
```

From the first State, the removal closes a viewer. The final State is the same, so
even `matches` is `true`, and the loss is hidden. Show a short list if you like, but
debug from a recording with its own anchor.

## Further reading

- [Preview an edit](./preview-an-edit.md): build on this decision, and
  ask again when the edit is delivered.
- [Replay a recorded run in a test](./replay-in-a-test.md): keep this recording as a test.
