// #region text-alone
import { type Cmd, replay, type Transitions } from "@kampus/tea";
import { driveToDone, run } from "@kampus/tea/promise";
import {
  type Ask,
  type Field,
  type Find,
  type LiveMsg,
  liveRunners,
  liveSearch,
  type Reply,
  type Search,
  settle,
  submitHandlers,
  submitSearch,
  type WaitingRow,
  waitingRow,
} from "./live-search";

// Wrong on purpose: a reply counts when its text is the field's text.
function settleByText(s: Search, m: Reply): Search {
  const { query, attempt } = s[m.ask.field];
  if (m.ask.query !== query) return s;
  const next: Field =
    m._tag === "found"
      ? { _tag: "found", query, attempt, results: m.results }
      : { _tag: "failed", query, attempt, reason: m.reason };
  return { ...s, [m.ask.field]: next };
}
export const byText: typeof liveSearch = {
  ...liveSearch,
  update: {
    ...liveSearch.update,
    found: (s, m) => [settleByText(s, m), []],
    failed: (s, m) => [settleByText(s, m), []],
  },
};

const edit = (query: string): LiveMsg => ({
  _tag: "edited",
  field: "title",
  query,
});
const edits = [edit("tea"), edit("team"), edit("tea")];
const first: Ask = { field: "title", query: "tea", attempt: 1 };
const latest: Ask = { field: "title", query: "tea", attempt: 3 };
const titleAfter = (machine: typeof liveSearch, ...replies: Reply[]) =>
  replay(machine, { msgs: [...edits, ...replies], ctx: undefined }).state.title;

// The latest attempt fails, then the first one's success arrives last.
const latestFails: Reply = {
  _tag: "failed",
  ask: latest,
  reason: "unavailable",
};
const firstLands: Reply = { _tag: "found", ask: first, results: ["old"] };
export const failedLatest = {
  agreed: titleAfter(byText, latestFails), // failed, attempt 3
  text: titleAfter(byText, latestFails, firstLands), // found ["old"]: wrong
  attempt: titleAfter(liveSearch, latestFails, firstLands), // failed, attempt 3
};

// The outcomes reversed: the latest attempt lands, then the first one fails.
const latestLands: Reply = { _tag: "found", ask: latest, results: ["new"] };
const firstFails: Reply = { _tag: "failed", ask: first, reason: "unavailable" };
export const foundLatest = {
  agreed: titleAfter(byText, latestLands), // found ["new"]
  text: titleAfter(byText, latestLands, firstFails), // failed: wrong
  attempt: titleAfter(liveSearch, latestLands, firstFails), // found ["new"]
};
// #endregion text-alone

// #region one-sided
// A field showing results keeps them when a background read fails. This row
// makes no `WaitingRow` promise, so leaving `failed` out is a legal refusal.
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
export const stuck: typeof liveSearch = {
  ...liveSearch,
  update: {
    ...liveSearch.update,
    failed: (s, m) => [settle(s, m, stuckRow), []],
  },
};

const oneFailure = { msgs: [...edits, latestFails], ctx: undefined };
const { state, subs } = replay(stuck, oneFailure);
export const stillWaiting = { tag: state.title._tag, reads: subs.length };
// stillWaiting: { tag: "waiting", reads: 1 }

const settled = replay(liveSearch, oneFailure);
export const ended = {
  tag: settled.state.title._tag,
  reads: settled.subs.length,
};
// ended: { tag: "failed", reads: 0 }
// #endregion stuck

// #region run
/** Search once with each version and return where each one ends. */
export function searchOnce(find: Find) {
  const answered = ({ title }: Search) =>
    title._tag === "found" || title._tag === "failed";
  return Promise.all([
    driveToDone(
      run(submitSearch, { interpret: submitHandlers(find) }),
      { _tag: "submitted", field: "title", query: "tea" },
      answered,
    ),
    driveToDone(
      run(liveSearch, { subscribe: liveRunners(find) }),
      edit("tea"),
      answered,
    ),
  ]);
}
// #endregion run
