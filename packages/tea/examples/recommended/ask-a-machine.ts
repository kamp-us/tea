import {
  acceptedTypes,
  acceptsOf,
  defineMachine,
  msgKeysOf,
} from "@kampus/tea";

type Draft =
  | { readonly _tag: "editing"; readonly text: string }
  | { readonly _tag: "published" };
type DraftMsg =
  | { readonly _tag: "type"; readonly text: string }
  | { readonly _tag: "publish" }
  | { readonly _tag: "retract" };

// Every cell throws, so a question that ran one would fail here.
const ran = (_s: Draft): never => {
  throw new Error("asking a machine must not run its cells");
};
const draft = defineMachine({
  types: { model: {} as Draft, msg: {} as DraftMsg },
  init: (loaded) => [loaded ?? { _tag: "editing", text: "" }, []],
  update: {
    editing: { type: ran, publish: ran },
    published: { retract: ran },
  },
});

// You hold the full current State.
const current: Draft = { _tag: "editing", text: "tea" };
console.log("this State:", acceptedTypes(draft, current).join(", "));

// You hold only a phase's name, as a tool or a diagram does.
console.log("a phase:", acceptsOf(draft, "published").join(", "));

// You want every Msg the machine handles, whatever its State.
console.log("the machine:", msgKeysOf(draft).join(", "));

// Prints:
// this State: type, publish
// a phase: retract
// the machine: type, publish, retract
