# Ignore an answer that arrives too late

When a search box starts a new request before the previous one finishes, an
older answer can overwrite the newest results. Declare the machine's `identity`
so the engine drops answers addressed to an older request before `update` runs.

## 1. Reproduce the old answer winning

This search machine increments its request number when the query changes. The
handler carries that number back from the command. The controlled service
answers three requests in reverse order, so the oldest result wins:

```ts
import { type Cmd, defineMachine } from "@kampus/tea";
import { run } from "@kampus/tea/promise";

interface State {
  readonly query: string;
  readonly request: number;
  readonly results: readonly string[];
}
type Msg =
  | { readonly _tag: "search"; readonly query: string }
  | {
      readonly _tag: "answer";
      readonly request: number;
      readonly results: readonly string[];
    };
type Find = Cmd<"find"> & { readonly query: string; readonly request: number };

const unguardedSearch = defineMachine({
  types: { model: {} as State, msg: {} as Msg, cmd: {} as Find },
  init: (loaded) => [loaded ?? { query: "", request: 0, results: [] }, []],
  update: {
    search: (s, m) => {
      const request = s.request + 1;
      return [
        { query: m.query, request, results: [] },
        [{ _tag: "find", query: m.query, request }],
      ];
    },
    answer: (s, m) => [{ ...s, results: m.results }, []],
  },
});

// The service accepts requests now; the host delivers replies later.
async function answersOutOfOrder(machine: typeof unguardedSearch) {
  const requests: Find[] = [];
  const rt = await run(machine, {
    interpret: {
      find: async (cmd) => {
        requests.push(cmd);
      },
    },
  }).ready;
  try {
    for (const query of ["t", "te", "tea"]) {
      await rt.dispatch({ _tag: "search", query });
    }
    for (const { request } of [...requests].reverse()) {
      await rt.dispatch({
        _tag: "answer",
        request,
        results: [`result ${request}`],
      });
    }
    return rt.getState();
  } finally {
    await rt.stop();
  }
}

const broken = await answersOutOfOrder(unguardedSearch);
// broken: { query: "tea", request: 3, results: ["result 1"] }
```

## 2. Declare which request an answer belongs to

Keep the same update cells. `ofState` selects the current request; `ofMsg`
selects the request an answer addresses. Return `undefined` for a search input,
so the input that starts a new request always reaches `update`.

```ts
const search: typeof unguardedSearch = {
  ...unguardedSearch,
  identity: {
    ofState: (s) => s.request,
    ofMsg: (m) => (m._tag === "answer" ? m.request : undefined),
  },
};

const fixed = await answersOutOfOrder(search);
// fixed: { query: "tea", request: 3, results: ["result 3"] }
```

The request number changes even if the user types the same query again. Using
the query text alone as identity would admit an old answer for that same text.
The Promise and Effect engines both apply this filter. This ignores old answers;
it does not cancel the underlying search service's work.

## 3. Step the machine in your own host

`applyCell` applies the identity filter as the engine does. An answer to an
older request runs no cell and comes back as `[state, []]`: the State it arrived
in and no Cmds. A host that steps by hand needs no filter of its own:

```ts
import { applyCell } from "@kampus/tea";

let [manual] = search.init(null, undefined);
for (const query of ["t", "te", "tea"]) {
  [manual] = applyCell<State, Msg, Find>(search, manual, {
    _tag: "search",
    query,
  });
}
for (const request of [3, 2, 1]) {
  [manual] = applyCell<State, Msg, Find>(search, manual, {
    _tag: "answer",
    request,
    results: [`result ${request}`],
  });
}
// manual: { query: "tea", request: 3, results: ["result 3"] }
```

The engine and manual host both finish with request 3's results. `tryApplyCell`,
`foldMsgs`, `replay` and `drive` leave out the same answers, so a test that
folds Msgs offline sees what `run` does. The engine also reports each drop to
`onError` as an `IdentityDropNotice`; a fold has no sink and reports nothing.

To fold a mismatched answer on purpose, in a test that must reach a cell the
engine would skip, pass the machine without its identity:
`foldMsgs({ ...search, identity: undefined }, state, msgs)`.

## 4. When the effect is a `Cmd.define`d one

A `Cmd.define`d effect settles as `<name>_ok` or `<name>_err`, and that reply
carries the Cmd it answers as `cmd`. Put the request number in the Cmd's input
and read it back from `m.cmd`:

```ts
import { Cmd as Command, matchesIdentity } from "@kampus/tea";
import { z } from "zod";

const find = Command.define("find", {
  input: z.object({ query: z.string(), request: z.number() }),
  ok: z.array(z.string()),
  err: ["unavailable"],
});

const definedSearch = defineMachine({
  types: {
    model: {} as State,
    msg: {} as { readonly _tag: "search"; readonly query: string },
  },
  cmds: [find],
  init: (loaded) => [loaded ?? { query: "", request: 0, results: [] }, []],
  update: {
    search: (s, m) => {
      const request = s.request + 1;
      return [
        { query: m.query, request, results: [] },
        [find({ query: m.query, request })],
      ];
    },
    find_ok: (s, m) => [{ ...s, results: m.value }, []],
    find_err: (s) => [{ ...s, results: [] }, []],
  },
  // A settled reply carries the Cmd it answers: read the request from `m.cmd`.
  identity: {
    ofState: (s) => s.request,
    ofMsg: (m) => (m._tag === "search" ? undefined : m.cmd.request),
  },
});

const latestState = { query: "tea", request: 3, results: [] };
const oldReply = find.ok(find({ query: "t", request: 1 }), ["result 1"], 0);
const newReply = find.ok(find({ query: "tea", request: 3 }), ["result 3"], 0);
matchesIdentity(definedSearch.identity, latestState, oldReply); // false: dropped
matchesIdentity(definedSearch.identity, latestState, newReply); // true: folded
```

`matchesIdentity` is the engine's own question, answered without stepping. Use it
when a host must know before it steps whether a Msg will count, for example to
write only the Msgs that transitioned to a log. See the
[`matchesIdentity` reference](../reference/tea.md#matchesIdentity).

## 5. Move from Submit to live search

A form with a Submit button asks once per press. A live search asks on every
edit and drops the read it no longer needs. Both can share the lookup, the
decoder and the reply rule. The three blocks here are one file, `live-search.ts`.

This State has two fields, `title` and `author`, and each waits on its own
request. One `identity` names one current request, so here the reply rule is
`settle`, a pure function that both machines call. An attempt is a number in
State, so a replay makes the same ones:

```ts
import {
  type Cmd,
  defineMachine,
  type ExhaustiveTransitions,
  type Interpret,
  type Sub,
  type Subscribe,
} from "@kampus/tea";
import { z } from "zod";

export type FieldName = "title" | "author";

/** One read: which field asked, for what text, and which attempt this is. */
export interface Ask {
  readonly field: FieldName;
  readonly query: string;
  readonly attempt: number;
}

/** Every read ends in one of these. Both carry the whole `Ask` they answer. */
export type Reply =
  | {
      readonly _tag: "found";
      readonly ask: Ask;
      readonly results: readonly string[];
    }
  | {
      readonly _tag: "failed";
      readonly ask: Ask;
      readonly reason: "unavailable" | "malformed";
    };

interface Asked {
  readonly query: string;
  readonly attempt: number;
}
export type Field =
  | (Asked & { readonly _tag: "idle" })
  | (Asked & { readonly _tag: "waiting" })
  | (Asked & { readonly _tag: "found"; readonly results: readonly string[] })
  | (Asked & {
      readonly _tag: "failed";
      readonly reason: "unavailable" | "malformed";
    });

export type Search = { readonly [F in FieldName]: Field };

const idle: Field = { _tag: "idle", query: "", attempt: 0 };
export const emptySearch: Search = { title: idle, author: idle };

/** Your service. What it resolves with is unknown until the decoder reads it. */
export type Find = (query: string, signal?: AbortSignal) => Promise<unknown>;

const Results = z.array(z.string());

/** The one lookup: ask the service, decode what came back, answer the `Ask`. */
export async function lookUp(
  find: Find,
  ask: Ask,
  signal?: AbortSignal,
): Promise<Reply> {
  let raw: unknown;
  try {
    raw = await find(ask.query, signal);
  } catch {
    return { _tag: "failed", ask, reason: "unavailable" };
  }
  const decoded = Results.safeParse(raw);
  return decoded.success
    ? { _tag: "found", ask, results: decoded.data }
    : { _tag: "failed", ask, reason: "malformed" };
}

/** The declared promise: a waiting field handles success and failure. */
export type WaitingRow = ExhaustiveTransitions<
  Field,
  Reply,
  Cmd<never>
>["waiting"];

export const waitingRow: WaitingRow = {
  found: ({ query, attempt }, m) => [
    { _tag: "found", query, attempt, results: m.results },
    [],
  ],
  failed: ({ query, attempt }, m) => [
    { _tag: "failed", query, attempt, reason: m.reason },
    [],
  ],
};

/** The reply rule: it counts only for the attempt its own field waits on. */
export function settle(s: Search, reply: Reply, row = waitingRow): Search {
  const { field, attempt } = reply.ask;
  const current = s[field];
  if (current._tag !== "waiting" || current.attempt !== attempt) return s;
  const [next] =
    reply._tag === "found"
      ? row.found(current, reply)
      : row.failed(current, reply);
  return { ...s, [field]: next };
}

/** Wait on a new attempt. The same text asked twice is two attempts. */
const start = (s: Search, field: FieldName, query: string): Search => ({
  ...s,
  [field]: { _tag: "waiting", query, attempt: s[field].attempt + 1 },
});

/** The read a field waits on, or `null` when it waits on none. */
const pending = (s: Search, field: FieldName): Ask | null => {
  const { _tag, query, attempt } = s[field];
  return _tag === "waiting" ? { field, query, attempt } : null;
};
```

With Submit, the read is a Cmd. The engine runs Cmds one at a time in the order
they were sent, so a second submit waits for the first read to end:

```ts
// One submit asks once, so the read is a Cmd.
export type SubmitMsg =
  | {
      readonly _tag: "submitted";
      readonly field: FieldName;
      readonly query: string;
    }
  | Reply;
export type FindCmd = Cmd<"find"> & { readonly ask: Ask };

const findFor = (s: Search, field: FieldName): readonly FindCmd[] => {
  const ask = pending(s, field);
  return ask === null ? [] : [{ _tag: "find", ask }];
};

export const submitSearch = defineMachine({
  types: { model: {} as Search, msg: {} as SubmitMsg, cmd: {} as FindCmd },
  // A restored wait has no Cmd in flight, so `init` asks again.
  init: (loaded) => {
    const s = loaded ?? emptySearch;
    return [s, [...findFor(s, "title"), ...findFor(s, "author")]];
  },
  update: {
    submitted: (s, m) => {
      const next = start(s, m.field, m.query);
      return [next, findFor(next, m.field)];
    },
    found: (s, m) => [settle(s, m), []],
    failed: (s, m) => [settle(s, m), []],
  },
});

export const submitHandlers = (
  find: Find,
): Interpret<SubmitMsg, FindCmd, unknown> => ({
  find: (cmd) => lookUp(find, cmd.ask),
});
```

Live, the read is a Sub that is on while its field is `waiting`. An edit makes a
new attempt, so the engine cleans up the old read and starts one new read. The
update cells start and stop nothing. When to search (a delay, a shortest text)
is the host's choice, made before it sends `edited`:

```ts
// The read lasts as long as the wait, so it is a Sub.
export type LiveMsg =
  | {
      readonly _tag: "edited";
      readonly field: FieldName;
      readonly query: string;
    }
  | { readonly _tag: "refreshed"; readonly field: FieldName }
  | Reply;
export type FindSub = Sub<"find", Ask>;

export const liveSearch = defineMachine({
  types: { model: {} as Search, msg: {} as LiveMsg, sub: {} as FindSub },
  // A restored wait turns its Sub on again. `init` starts nothing.
  init: (loaded) => [loaded ?? emptySearch, []],
  update: {
    edited: (s, m) => [start(s, m.field, m.query), []],
    refreshed: (s, { field }) => [
      s[field]._tag === "idle" ? s : start(s, field, s[field].query),
      [],
    ],
    found: (s, m) => [settle(s, m), []],
    failed: (s, m) => [settle(s, m), []],
  },
  // Only a waiting field has a read. A new attempt retires the old one.
  subs: [
    { _tag: "find", deps: (s) => pending(s, "title") },
    { _tag: "find", deps: (s) => pending(s, "author") },
  ],
});

export const liveRunners = (
  find: Find,
): Subscribe<LiveMsg, FindSub, unknown> => ({
  find: (sub, _ctx, dispatch) => {
    const retired = new AbortController();
    void lookUp(find, sub.deps, retired.signal).then((reply) => {
      if (!retired.signal.aborted) dispatch(reply);
    });
    return () => retired.abort();
  },
});
```

The runner's `retired` check stops a replaced read from sending its reply. It
cannot take back a reply that was already queued behind an edit. `settle` ignores
that one, so keep both. Under React, a redraw starts nothing, and an `<Activity>`
hide or an unmount cleans the read up. A show, or a boot from a saved `waiting`
State, starts the same attempt again.

## 6. See where the text alone fails

Enter `tea`, `team`, `tea` before any reply. Attempts 1 and 3 have the same text.
This file, `live-search-walk.ts`, replays the replies in both orders. The two
rules agree until attempt 1's reply arrives last:

```ts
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
```

`settle` asks for the field and the attempt, so the newest outcome stays and the
other field is never touched.

## 7. Handle both endings of a wait

`WaitingRow` is the `waiting` row of `ExhaustiveTransitions`, so it needs a cell
for each `Reply`. Leave one out, or both, and TypeScript names what is missing:

```text
Property 'failed' is missing in type '{ found: … }' but required in type …
Property 'found' is missing in type '{ failed: … }' but required in type …
Type '{}' is missing the following properties from type …: found, failed
```

A row that means to handle one ending makes no such promise. Give it a plain
`Transitions` type, where a missing cell is a refusal:

```ts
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
```

The types ask for a cell. They cannot tell that the cell ends the wait. Replay
can: after the reply, the field must not be `waiting` and no read may be on.

```ts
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
```

## 8. Run both versions

Hand each machine the same `find`:

```ts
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
```
