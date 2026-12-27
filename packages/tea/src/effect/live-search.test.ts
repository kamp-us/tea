/**
 * `examples/live-search.ts` on the Effect engine (`docs/how-to/ignore-a-late-answer.md`):
 * the same machines, with the lookup as an Effect handler and as a Stream runner whose
 * interruption is the cleanup. The Promise engine's side is `../examples-live-search.test.ts`.
 */
import { run } from "@kampus/tea/effect";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  emptySearch,
  type Find,
  type LiveMsg,
  liveSearch,
  lookUp,
  type Search,
  type SearchServiceSub,
  submitSearch,
} from "../../examples/live-search";
import { heldService, quiet } from "../docs/how-to/live-search-service";
import { replay, type Store } from "../index";
import { memoryStore } from "../mem";

const edited = (query: string): LiveMsg => ({
  _tag: "user_edited",
  field: "title",
  query,
});
const settled = Effect.promise(quiet);

/** Run the live search, and compare every applied step with its replay. */
const live = <A>(
  store: Store<Search>,
  find: Find,
  body: (search: {
    readonly send: (msg: LiveMsg) => Effect.Effect<void, unknown>;
    readonly state: () => Search;
    readonly tags: () => string[];
  }) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* () {
    const handle = yield* run(liveSearch, {
      store,
      onError: () => {},
      subscribe: {
        search_service: (sub: SearchServiceSub) =>
          Stream.fromEffect(
            Effect.promise((signal) => lookUp(find, sub.deps, signal)),
          ),
      },
    });
    const rt = yield* handle.ready;
    const loaded = rt.getState();
    const msgs: LiveMsg[] = [];
    const states: Search[] = [];
    rt.observe((msg, state) => {
      msgs.push(msg);
      states.push(state);
    });
    const result = yield* body({
      send: (msg) => rt.dispatch(msg),
      state: () => rt.getState(),
      tags: () => msgs.map((m) => m._tag),
    });
    const replayed = msgs.map(
      (_, i) =>
        replay(liveSearch, {
          msgs: msgs.slice(0, i + 1),
          ctx: undefined,
          loaded,
        }).state,
    );
    expect(replayed).toEqual(states);
    return result;
  }).pipe(Effect.scoped, Effect.runPromise);

describe("examples/live-search.ts on the Effect engine", () => {
  it.each([
    { order: "3 fails, 1 lands", latest: "failed" },
    { order: "3 lands, 1 fails", latest: "found" },
  ])("keeps attempt 3's outcome: $order", async ({ latest }) => {
    const service = heldService();
    await live(memoryStore<Search>(), service.find, ({ send, state, tags }) =>
      Effect.gen(function* () {
        for (const query of ["tea", "team", "tea"]) yield* send(edited(query));
        yield* settled;
        expect(service.queries()).toEqual(["tea", "team", "tea"]);
        expect(service.cleanups()).toBe(2);
        const end = (nth: number, lands: boolean) =>
          Effect.promise(() =>
            lands
              ? service.read(nth).answer([`${nth}`])
              : service.read(nth).refuse(),
          );
        yield* end(3, latest === "found");
        expect(state().title).toMatchObject({ _tag: latest, attempt: 3 });
        yield* end(1, latest === "failed");
        expect(state().title).toMatchObject({ _tag: latest, attempt: 3 });
        expect(state().author).toBe(emptySearch.author);
        // Attempt 1's read was interrupted, so its reply never became a Msg.
        expect(tags().filter((tag) => tag !== "user_edited")).toEqual([latest]);
      }),
    );
  });

  it("ignores a reply already queued behind edits", async () => {
    const service = heldService();
    const inner = memoryStore<Search>();
    let gate: Promise<void> | undefined;
    let release = () => {};
    const store: Store<Search> = {
      load: () => inner.load(),
      migrate: (raw) => inner.migrate(raw),
      save: async (s) => {
        const held = gate;
        gate = undefined;
        await held;
        await inner.save(s);
      },
    };
    await live(store, service.find, ({ send, state, tags }) =>
      Effect.gen(function* () {
        yield* send(edited("tea"));
        yield* settled;
        gate = new Promise((resolve) => {
          release = resolve;
        });
        const rest = yield* Effect.forkChild(
          Effect.all([send(edited("team")), send(edited("tea"))], {
            concurrency: "unbounded",
          }),
        );
        yield* settled;
        expect(service.cleanups()).toBe(0);
        yield* Effect.promise(() => service.read(1).answer(["old"]));
        release();
        yield* settled;
        yield* settled;
        expect(rest.pollUnsafe()?._tag).toBe("Success");
        expect(tags()).toEqual([
          "user_edited",
          "user_edited",
          "user_edited",
          "found",
        ]);
        expect(state().title).toMatchObject({ _tag: "waiting", attempt: 3 });
      }),
    );
  });

  it("restores a wait with one read, and cleans it up when the run closes", async () => {
    const service = heldService();
    const waiting: Search = {
      ...emptySearch,
      title: { _tag: "waiting", query: "tea", attempt: 4 },
    };
    const store = memoryStore<Search>(waiting);
    await live(store, service.find, () => settled);
    expect([service.reads.length, service.cleanups()]).toEqual([1, 1]);

    await live(store, service.find, ({ state }) =>
      Effect.gen(function* () {
        yield* settled;
        yield* Effect.promise(() => service.read(1).answer(["retired"]));
        expect(state()).toEqual(waiting);
        yield* Effect.promise(() => service.read(2).answer({ bad: true }));
        expect(state().title).toEqual({
          _tag: "failed",
          query: "tea",
          attempt: 4,
          reason: "malformed",
        });
      }),
    );
    expect(service.reads).toHaveLength(2);
  });

  it("runs Submit's Cmds in order through the same lookup and decoder", async () => {
    const queries: string[] = [];
    const find: Find = async (query) => {
      queries.push(query);
      return query === "kay" ? "malformed" : [query];
    };
    const state = await Effect.gen(function* () {
      const handle = yield* run(submitSearch, {
        interpret: {
          find: (cmd) => Effect.promise(() => lookUp(find, cmd.ask)),
        },
      });
      const rt = yield* handle.ready;
      yield* rt.dispatch({
        _tag: "user_submitted",
        field: "title",
        query: "tea",
      });
      yield* rt.dispatch({
        _tag: "user_submitted",
        field: "author",
        query: "kay",
      });
      return rt.getState();
    }).pipe(Effect.scoped, Effect.runPromise);
    expect(queries).toEqual(["tea", "kay"]);
    expect(state).toMatchObject({
      title: { _tag: "found", results: ["tea"] },
      author: { _tag: "failed", reason: "malformed" },
    });
  });
});
