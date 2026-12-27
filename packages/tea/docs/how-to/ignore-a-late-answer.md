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

Now search on every edit, over two fields, `title` and `author`. Someone types
`tea`, `team`, `tea` into `title` before any reply, so attempts 1 and 3 ask for
the same text. Say a reply counts when its text matches:

```ts
const sameText: ReplyCheck = (field, ask): field is Waiting =>
  field.query === ask.query;
```

Attempt 3 fails. Then attempt 1's old success arrives and replaces that failure.
With the outcomes reversed, an old failure replaces the newest results. Checking
that the field still waits fixes both of those orders:

```ts
const sameTextWaiting: ReplyCheck = (field, ask): field is Waiting =>
  field._tag === "waiting" && field.query === ask.query;
```

It fails when attempt 1 answers while attempt 3 is still waiting. The old reply
ends the newer wait, and attempt 3's own reply is then ignored. The text cannot
tell the two attempts apart, so check the attempt instead:

```ts
export const isCurrent: ReplyCheck = (field, ask): field is Waiting =>
  field._tag === "waiting" && field.attempt === ask.attempt;
```

`settle` picks the field to check. `reply.ask.field` names it, so a reply for
`title` never touches `author`:

```ts
/** Fold a reply into the field it names, or leave the State alone. */
export function settle(
  s: Search,
  reply: Reply,
  counts = isCurrent,
  row = waitingRow,
): Search {
  const field = s[reply.ask.field];
  if (!counts(field, reply.ask)) return s;
  const [next] =
    reply._tag === "found" ? row.found(field, reply) : row.failed(field, reply);
  return { ...s, [reply.ask.field]: next };
}
```

`identity` is enough when the machine has one current request, as in sections 2
to 4. Its `ofState` sees only the State, so it cannot know which field a reply is
for. These two fields wait independently and each has its own current attempt, so
one check inside `update` serves both.

### What both versions share

The reply check and `settle` above, the request and the decoder stay the same
when you move from Submit to live. The request is a numbered attempt in State, so
a replay makes the same numbers:

```ts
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

The decoder turns whatever the service sends into one of two replies:

```ts
const Results = z.array(z.string());

/** Ask the service, decode what came back, and answer the `Ask`. */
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
```

### What changes: who owns the read

A submitted search is work to do once, so it is a Cmd. Nothing stops that Cmd when
the wait changes, and a second submit waits in line behind it:

```ts
user_submitted: (s, m) => {
  const next = start(s, m.field, m.query);
  return [next, findFor(next, m.field)];
},
```

A live search must drop its read as soon as the field waits on something else. That
needs an owner that lasts as long as the wait, which is a Sub.
[Cmd or Sub](../explanation/cmd-or-sub.md) keeps a plain fetch as a Cmd, and this
is the difference: the fetch is the same, but here a changed wait must replace and
abort it. The live cell only records the wait:

```ts
user_edited: (s, m) => [start(s, m.field, m.query), []],
```

The Sub is on while its field waits. A new attempt changes `deps`, so the engine
cleans up the old read and starts one new one:

```ts
subs: [
  { _tag: "search_service", deps: (s) => pending(s, "title") },
  { _tag: "search_service", deps: (s) => pending(s, "author") },
],
```

The Cmd handler was `lookUp` alone. The Sub's runner adds the cleanup:

```ts
export const liveRunners = (
  find: Find,
): Subscribe<LiveMsg, SearchServiceSub, unknown> => ({
  search_service: (sub, _ctx, dispatch) => {
    const retired = new AbortController();
    void lookUp(find, sub.deps, retired.signal).then((reply) => {
      if (!retired.signal.aborted) dispatch(reply);
    });
    return () => retired.abort();
  },
});
```

Keep both checks. `retired` silences a read that was replaced before its reply
arrived. A reply that arrived first can already be queued behind an edit, and only
`isCurrent` ignores that one. On the Effect engine the runner is a `Stream`, and
interrupting it is the cleanup.

In React a redraw starts nothing. An `<Activity>` hide or an unmount cleans up
the read. A show, or a boot from a saved wait, starts the same attempt again.

## 6. Handle both endings of a wait

Declare the `waiting` row with `ExhaustiveTransitions`, so it needs a cell for
success and one for failure:

```ts
export type WaitingRow = ExhaustiveTransitions<
  Field,
  Reply,
  Cmd<never>
>["waiting"];

export const waitingRow: WaitingRow = {
  found: ({ query, attempt }, { results }) => [
    { _tag: "found", query, attempt, results },
    [],
  ],
  failed: ({ query, attempt }, { reason }) => [
    { _tag: "failed", query, attempt, reason },
    [],
  ],
};
```

Leave one out and TypeScript names it. Section 7 shows the errors. A row that
means to handle one ending uses plain `Transitions`, where a missing cell is a
refusal:

```ts
// A field showing results keeps them when a background read fails.
export const background: Pick<
  Transitions<Field, Reply, Cmd<never>>,
  "found"
> = {
  found: {
    found: (s, m) => [{ ...s, results: m.results }, []],
  },
};
```

The types cannot tell whether a cell ends the wait. Replay can. This is from
[`live-search-walk.ts`](../../examples/live-search-walk.ts), where `liveWith`
builds `liveSearch` with another check or row, `edits` is the `tea`, `team`, `tea`
above, and `fails(3)` is attempt 3's failure:

```ts
// Both cells are there, so this compiles. `failed` never leaves `waiting`.
const stuckRow: WaitingRow = { ...waitingRow, failed: (s) => [s, []] };
export const stuck = replay(liveWith(isCurrent, stuckRow), {
  msgs: [...edits, fails(3)],
  ctx: undefined,
});
console.log(
  `stuck row: ${stuck.state.title._tag}, ${stuck.subs.length} read still on`,
);
```

The failure arrived, but the field is still `waiting` and its read is still on.

## 7. Run it and check its types

The package ships both files:
[`live-search.ts`](../../examples/live-search.ts) holds the two machines, and
[`live-search-walk.ts`](../../examples/live-search-walk.ts) runs the cases above
against a service in memory. You need Node 22.6.0 or newer. In an empty directory:

```sh
pnpm init
npm pkg set type=module
pnpm add @kampus/tea zod
pnpm add -D typescript
cp node_modules/@kampus/tea/examples/live-search*.ts .
node --experimental-strip-types live-search-walk.ts
```

Copy the files first, because Node does not strip types under `node_modules`.
Each arrow goes from the State after the first reply to the State after the
second:

```text
tea, team, tea, then 3 failed and 1 found
  text alone         failed (unavailable) -> found (tea from attempt 1)
  text and waiting   failed (unavailable) -> failed (unavailable)
  field and attempt  failed (unavailable) -> failed (unavailable)
tea, team, tea, then 3 found and 1 failed
  text alone         found (tea from attempt 3) -> failed (unavailable)
  text and waiting   found (tea from attempt 3) -> found (tea from attempt 3)
  field and attempt  found (tea from attempt 3) -> found (tea from attempt 3)
tea, team, tea, then 1 found and 3 found
  text alone         found (tea from attempt 1) -> found (tea from attempt 3)
  text and waiting   found (tea from attempt 1) -> found (tea from attempt 1)
  field and attempt  waiting (no reply) -> found (tea from attempt 3)
stuck row: waiting, 1 read still on
submit: found (tea from the service)
live: found (tea from the service)
```

Node strips the types without checking them, so run `tsc` as well. The walk
imports `./live-search.ts` by its real name, which `tsc` accepts only with
`--allowImportingTsExtensions`. It prints nothing when the types are right:

```sh
pnpm exec tsc --noEmit --strict --target es2023 --module nodenext --allowImportingTsExtensions live-search-walk.ts
```

To see what it refuses, leave out each part once:

```sh
cat > wrong.ts <<'EOF'
import { type Ask, type WaitingRow, waitingRow } from "./live-search.ts";
const { found, failed } = waitingRow;
export const noField: Ask = { query: "tea", attempt: 1 };
export const noAttempt: Ask = { field: "title", query: "tea" };
export const noFailed: WaitingRow = { found };
export const noFound: WaitingRow = { failed };
export const neither: WaitingRow = {};
EOF
pnpm exec tsc --noEmit --strict --target es2023 --module nodenext --allowImportingTsExtensions wrong.ts
```

`tsc` exits with one error per line, and each names what is missing. Shortened:

```text
Property 'field' is missing in type …
Property 'attempt' is missing in type …
Property 'failed' is missing in type …
Property 'found' is missing in type …
Type '{}' is missing the following properties from type …: failed, found
```
