import {
  type Cmd,
  defineMachine,
  type ExhaustiveTransitions,
  type Interpret,
  type Sub,
  type Subscribe,
} from "@kampus/tea";
import { z } from "zod";

// One search over two fields, first with a Submit button, then live. Everything
// down to `onReply` is shared. `submitSearch` and `liveSearch` hold what differs.

export type FieldName = "title" | "author";
type Reason = "unavailable" | "malformed";

interface Asked {
  readonly query: string;
  readonly attempt: number;
}
export type Waiting = Asked & { readonly _tag: "waiting" };
export type Field =
  | (Asked & { readonly _tag: "idle" })
  | Waiting
  | (Asked & { readonly _tag: "found"; readonly results: readonly string[] })
  | (Asked & { readonly _tag: "failed"; readonly reason: Reason });
export type Search = { readonly [F in FieldName]: Field };

const idle: Field = { _tag: "idle", query: "", attempt: 0 };
export const emptySearch: Search = { title: idle, author: idle };

/** What one read answers: a field, its text, and which attempt this is. */
export interface Ask extends Asked {
  readonly field: FieldName;
}
export type Reply = { readonly ask: Ask } & (
  | { readonly _tag: "found"; readonly results: readonly string[] }
  | { readonly _tag: "failed"; readonly reason: Reason }
);

// #region request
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
// #endregion request

/** Your service. What it resolves with is unknown until the decoder reads it. */
export type Find = (query: string, signal?: AbortSignal) => Promise<unknown>;

// #region decoder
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
// #endregion decoder

export type ReplyCheck = (field: Field, ask: Ask) => field is Waiting;

// #region reply-check
export const isCurrent: ReplyCheck = (field, ask): field is Waiting =>
  field._tag === "waiting" && field.attempt === ask.attempt;
// #endregion reply-check

// #region waiting-row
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
// #endregion waiting-row

// #region settle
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
// #endregion settle
const onReply = (s: Search, m: Reply) => [settle(s, m), []] as const;

type Entered<T extends string> = {
  readonly _tag: T;
  readonly field: FieldName;
  readonly query: string;
};

export type SubmitMsg = Entered<"user_submitted"> | Reply;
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
    // #region submit
    user_submitted: (s, m) => {
      const next = start(s, m.field, m.query);
      return [next, findFor(next, m.field)];
    },
    // #endregion submit
    found: onReply,
    failed: onReply,
  },
});

export const submitHandlers = (
  find: Find,
): Interpret<SubmitMsg, FindCmd, unknown> => ({
  find: (cmd) => lookUp(find, cmd.ask),
});

export type LiveMsg =
  | Entered<"user_edited">
  | { readonly _tag: "user_refreshed"; readonly field: FieldName }
  | Reply;
export type SearchServiceSub = Sub<"search_service", Ask>;

export const liveSearch = defineMachine({
  types: {
    model: {} as Search,
    msg: {} as LiveMsg,
    sub: {} as SearchServiceSub,
  },
  // A restored wait turns its Sub on again. `init` starts nothing.
  init: (loaded) => [loaded ?? emptySearch, []],
  update: {
    // #region live
    user_edited: (s, m) => [start(s, m.field, m.query), []],
    // #endregion live
    user_refreshed: (s, { field }) => [
      s[field]._tag === "idle" ? s : start(s, field, s[field].query),
      [],
    ],
    found: onReply,
    failed: onReply,
  },
  // #region subs
  subs: [
    { _tag: "search_service", deps: (s) => pending(s, "title") },
    { _tag: "search_service", deps: (s) => pending(s, "author") },
  ],
  // #endregion subs
});

// #region runner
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
// #endregion runner
