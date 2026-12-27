import { type Cmd, replay, type Transitions } from "@kampus/tea";
import { driveToDone, run } from "@kampus/tea/promise";
import {
  type Field,
  isCurrent,
  type LiveMsg,
  liveRunners,
  liveSearch,
  type Reply,
  type ReplyCheck,
  type Search,
  settle,
  submitHandlers,
  submitSearch,
  type Waiting,
  type WaitingRow,
  waitingRow,
} from "./live-search.ts";

const show = (field: Field) => {
  const outcome =
    field._tag === "found"
      ? field.results.join()
      : field._tag === "failed"
        ? field.reason
        : "no reply";
  return `${field._tag} (${outcome})`;
};

/** The live machine with another reply check, or another waiting row. */
const liveWith = (
  counts: ReplyCheck,
  row: WaitingRow = waitingRow,
): typeof liveSearch => {
  const onReply = (s: Search, m: Reply) =>
    [settle(s, m, counts, row), []] as const;
  return {
    ...liveSearch,
    update: { ...liveSearch.update, found: onReply, failed: onReply },
  };
};

// Wrong on purpose: this vouches for any field that shows the same text.
// #region same-text
const sameText: ReplyCheck = (field, ask): field is Waiting =>
  field.query === ask.query;
// #endregion same-text
export const byText = liveWith(sameText);

const edit = (query: string): LiveMsg => ({
  _tag: "user_edited",
  field: "title",
  query,
});
const edits = [edit("tea"), edit("team"), edit("tea")];
const lands = (attempt: number): Reply => ({
  _tag: "found",
  ask: { field: "title", query: "tea", attempt },
  results: [`tea from attempt ${attempt}`],
});
const fails = (attempt: number): Reply => ({
  _tag: "failed",
  ask: { field: "title", query: "tea", attempt },
  reason: "unavailable",
});

for (const [latest, first] of [
  [fails(3), lands(1)],
  [lands(3), fails(1)],
] as const) {
  console.log(`tea, team, tea, then 3 ${latest._tag} and 1 ${first._tag}`);
  for (const [name, machine] of [
    ["text alone       ", byText],
    ["field and attempt", liveSearch],
  ] as const) {
    const after = (...replies: Reply[]) =>
      show(
        replay(machine, { msgs: [...edits, ...replies], ctx: undefined }).state
          .title,
      );
    console.log(`  ${name}  ${after(latest)} -> ${after(latest, first)}`);
  }
}

// #region one-sided
// A field showing results keeps them when a background read fails.
export const background: Pick<
  Transitions<Field, Reply, Cmd<never>>,
  "found"
> = {
  found: {
    found: (s, m) => [{ ...s, results: m.results }, []],
  },
};
// #endregion one-sided

// #region stuck
// Both cells are there, so this compiles. `failed` never leaves `waiting`.
const stuckRow: WaitingRow = { ...waitingRow, failed: (s) => [s, []] };
export const stuck = replay(liveWith(isCurrent, stuckRow), {
  msgs: [...edits, fails(3)],
  ctx: undefined,
});
console.log(
  `stuck row: ${stuck.state.title._tag}, ${stuck.subs.length} read still on`,
);
// #endregion stuck

// Both versions against one service.
const find = async (query: string) => [`${query} from the service`];
const answered = ({ title }: Search) =>
  title._tag === "found" || title._tag === "failed";
export const submit = await driveToDone(
  run(submitSearch, { interpret: submitHandlers(find) }),
  { _tag: "user_submitted", field: "title", query: "tea" },
  answered,
);
export const live = await driveToDone(
  run(liveSearch, { subscribe: liveRunners(find) }),
  edit("tea"),
  answered,
);
console.log(`submit: ${show(submit.title)}`);
console.log(`live: ${show(live.title)}`);
