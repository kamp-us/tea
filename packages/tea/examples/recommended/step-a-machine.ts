import {
  applyCellChecked,
  defineMachine,
  replay,
  tryApplyCell,
} from "@kampus/tea";

type Door =
  | { readonly _tag: "closed"; readonly opened: number }
  | { readonly _tag: "open"; readonly opened: number };
type DoorMsg =
  | { readonly _tag: "user_opened" }
  | { readonly _tag: "user_closed" };

const door = defineMachine({
  types: { model: {} as Door, msg: {} as DoorMsg },
  init: (loaded) => [loaded ?? { _tag: "closed", opened: 0 }, []],
  update: {
    closed: {
      user_opened: (s) => [{ _tag: "open", opened: s.opened + 1 }, []],
    },
    open: { user_closed: (s) => [{ _tag: "closed", opened: s.opened }, []] },
  },
});
const closed: Door = { _tag: "closed", opened: 0 };

// A refusal is a value: read it, no try/catch.
const refused = tryApplyCell(door, closed, { _tag: "user_closed" });
if (refused._tag === "Err")
  console.log("refused; closed accepts:", refused.error.acceptedTypes.join());

// One step, with development checks that the cell is pure. A refusal throws.
const [next] = applyCellChecked(door, closed, { _tag: "user_opened" });
console.log("one step:", JSON.stringify(next));

// A whole sequence, from `init`.
const msgs: DoorMsg[] = [
  { _tag: "user_opened" },
  { _tag: "user_closed" },
  { _tag: "user_opened" },
];
const { state } = replay(door, { msgs, ctx: undefined });
console.log("sequence:", JSON.stringify(state));

// Prints:
// refused; closed accepts: user_opened
// one step: {"_tag":"open","opened":1}
// sequence: {"_tag":"open","opened":2}
