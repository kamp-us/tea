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
  | { readonly _tag: "user_typed"; readonly text: string }
  | { readonly _tag: "user_published" }
  | { readonly _tag: "user_retracted" };

// Every cell throws, so a question that ran one would fail here.
const ran = (_s: Draft): never => {
  throw new Error("asking a machine must not run its cells");
};
const draft = defineMachine({
  types: { model: {} as Draft, msg: {} as DraftMsg },
  init: (loaded) => [loaded ?? { _tag: "editing", text: "" }, []],
  update: {
    editing: { user_typed: ran, user_published: ran },
    published: { user_retracted: ran },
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
// this State: user_typed, user_published
// a phase: user_retracted
// the machine: user_typed, user_published, user_retracted
