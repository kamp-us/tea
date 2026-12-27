// #region shared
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
// #endregion shared

// #region submit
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
// #endregion submit

// #region live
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
// #endregion live
