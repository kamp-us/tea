/**
 * `examples/live-search.ts` moves one search from Submit to live, and
 * `examples/live-search-walk.ts` shows what breaks without its two checks.
 *
 * They gate sections 5 to 7 of the ignore-a-late-answer how-to: the page shows
 * regions of both files (`docs/page-mirrors.ts` holds the row). Here they run against a
 * service the test answers by hand, and every step a run took is compared with
 * `replay` over the Msgs applied so far. What a component adds (redraw, hide,
 * unmount) is in `docs/how-to/live-search.test.tsx`, and the Effect engine in
 * `effect/live-search.test.ts`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type Ask,
  emptySearch,
  type Find,
  type FindCmd,
  type LiveMsg,
  liveRunners,
  liveSearch,
  lookUp,
  type Reply,
  type Search,
  type SearchServiceSub,
  type SubmitMsg,
  submitHandlers,
  submitSearch,
} from "../examples/live-search";
import {
  countDispatches,
  heldService,
  quiet,
} from "./__fixtures__/held-service";
import {
  cacheDir,
  PKG_ROOT,
  programDiagnostics,
} from "./docs/in-memory-program";
import {
  type Cmd,
  type Interpret,
  type Machine,
  type Runtime,
  replay,
  type Store,
  type Sub,
  type Subscribe,
} from "./index";
import { memoryJournal, memoryStore } from "./mem";
import { eventSourcedStore } from "./persistence";
import { recover, run } from "./promise";

// The walk is a script that prints when it is imported.
const log = vi.spyOn(console, "log").mockImplementation(() => {});
const walk = await import("../examples/live-search-walk");
log.mockRestore();

type FieldName = Ask["field"];
const edited = (query: string, field: FieldName = "title"): LiveMsg => ({
  _tag: "user_edited",
  field,
  query,
});
const submitted = (query: string, field: FieldName = "title"): SubmitMsg => ({
  _tag: "user_submitted",
  field,
  query,
});
const ask = (attempt: number, query: string): Ask => ({
  field: "title",
  query,
  attempt,
});

/**
 * Hold a run to `replay`: each applied step must equal the replay of the Msgs up
 * to it. The returned check also compares the State now with the last step.
 */
function followed<M extends { _tag: string }, C extends Cmd, U extends Sub>(
  machine: Machine<Search, M, C, U, unknown>,
  rt: Runtime<Search, M>,
) {
  const msgs: M[] = [];
  const states: Search[] = [];
  const boot = rt.getState();
  rt.observe((msg, state) => {
    msgs.push(msg);
    states.push(state);
  });
  const at = (steps: number) =>
    replay(machine, {
      msgs: msgs.slice(0, steps),
      ctx: undefined,
      loaded: boot,
    });
  return {
    tags: () => msgs.map((m) => m._tag),
    /** Compare every step so far, and return the replay of all of them. */
    check: () => {
      expect(states.map((_, i) => at(i + 1).state)).toEqual(states);
      const now = at(msgs.length);
      expect(now.state).toEqual(rt.getState());
      return now;
    },
  };
}

/** Handlers with no guard of their own, so only the reply rule stands. */
const unguardedHandlers = (
  find: Find,
): Interpret<SubmitMsg, FindCmd, unknown> => ({
  find: async (cmd, _ctx, dispatch) => {
    void lookUp(find, cmd.ask).then((reply) => dispatch?.(reply));
  },
});
const unguardedRunners = (
  find: Find,
): Subscribe<LiveMsg, SearchServiceSub, unknown> => ({
  search_service: (sub, _ctx, dispatch) => {
    void lookUp(find, sub.deps).then(dispatch);
    return () => {};
  },
});

const versions = [
  {
    name: "submit",
    boot: async (find: Find) => {
      const rt = await run(submitSearch, { interpret: unguardedHandlers(find) })
        .ready;
      const { check } = followed(submitSearch, rt);
      const enter = (q: string, f?: FieldName) => rt.dispatch(submitted(q, f));
      return { rt, check, enter };
    },
  },
  {
    name: "live",
    boot: async (find: Find) => {
      const rt = await run(liveSearch, { subscribe: unguardedRunners(find) })
        .ready;
      const { check } = followed(liveSearch, rt);
      const enter = (q: string, f?: FieldName) => rt.dispatch(edited(q, f));
      return { rt, check, enter };
    },
  },
];

describe.each(versions)("$name: the shared reply rule", ({ boot }) => {
  /** Author is found, then title is asked tea, team, tea with no reply yet. */
  async function threeAttempts() {
    const service = heldService();
    const search = await boot(service.find);
    await search.enter("kay", "author");
    await service.read(1).answer(["Alan Kay"]);
    search.check();
    const author = search.rt.getState().author;
    expect(author).toMatchObject({ _tag: "found", results: ["Alan Kay"] });
    for (const [i, query] of ["tea", "team", "tea"].entries()) {
      await search.enter(query);
      search.check();
      expect(search.rt.getState().title).toEqual({
        _tag: "waiting",
        query,
        attempt: i + 1,
      });
    }
    expect(service.queries()).toEqual(["kay", "tea", "team", "tea"]);
    const title = () => {
      search.check();
      expect(search.rt.getState().author).toBe(author);
      return search.rt.getState().title;
    };
    return { service, search, title };
  }

  it("keeps the latest failure when the first attempt's success lands last", async () => {
    const { service, search, title } = await threeAttempts();
    const failed = {
      _tag: "failed",
      query: "tea",
      attempt: 3,
      reason: "unavailable",
    };
    await service.read(4).refuse();
    expect(title()).toEqual(failed);
    await service.read(3).answer(["team"]);
    expect(title()).toEqual(failed);
    await service.read(2).answer(["old"]);
    expect(title()).toEqual(failed);
    await search.rt.stop();
  });

  it("keeps the latest success when the first attempt's failure lands last", async () => {
    const { service, search, title } = await threeAttempts();
    const found = {
      _tag: "found",
      query: "tea",
      attempt: 3,
      results: ["new"],
    };
    await service.read(4).answer(["new"]);
    expect(title()).toEqual(found);
    await service.read(2).refuse();
    expect(title()).toEqual(found);
    await search.rt.stop();
  });

  it("goes on waiting when an older attempt answers the same text first", async () => {
    const { service, search, title } = await threeAttempts();
    await service.read(2).answer(["old"]);
    expect(title()).toMatchObject({ _tag: "waiting", attempt: 3 });
    await service.read(4).answer(["new"]);
    expect(title()).toMatchObject({ _tag: "found", results: ["new"] });
    await search.rt.stop();
  });

  it("matches the field as well as the attempt when both ask the same text", async () => {
    const service = heldService();
    const search = await boot(service.find);
    await search.enter("tea", "title");
    await search.enter("tea", "author");
    await service.read(2).answer(["by author"]);
    search.check();
    expect(search.rt.getState()).toEqual({
      title: { _tag: "waiting", query: "tea", attempt: 1 },
      author: {
        _tag: "found",
        query: "tea",
        attempt: 1,
        results: ["by author"],
      },
    });
    await search.rt.stop();
  });

  it.each([
    { raw: { results: "tea" } },
    { raw: ["tea", 7] },
    { raw: null },
  ])("ends a reply the decoder refuses as malformed: $raw", async ({ raw }) => {
    const service = heldService();
    const search = await boot(service.find);
    await search.enter("tea");
    await service.read(1).answer(raw);
    search.check();
    expect(search.rt.getState()).toEqual({
      ...emptySearch,
      title: {
        _tag: "failed",
        query: "tea",
        attempt: 1,
        reason: "malformed",
      },
    });
    await search.rt.stop();
  });
});

describe("submit: the Cmd's order", () => {
  it("runs one read at a time, in the order they were submitted", async () => {
    const service = heldService();
    const rt = await run(submitSearch, {
      interpret: submitHandlers(service.find),
    }).ready;
    const { check, tags } = followed(submitSearch, rt);
    // `observe` hears a Msg after its Cmds end, so while a read is held the
    // State is compared with the replay of the Msgs named here.
    const folded = (...msgs: SubmitMsg[]) =>
      expect(rt.getState()).toEqual(
        replay(submitSearch, { msgs, ctx: undefined }).state,
      );
    const [one, two, three] = [
      submitted("tea"),
      submitted("kay", "author"),
      submitted("tea"),
    ] as const;

    const all = [one, two, three].map((msg) => rt.dispatch(msg));
    await quiet();
    expect(service.queries()).toEqual(["tea"]);
    folded(one);

    // The first reply queues behind the submits already in line.
    await service.read(1).answer(["old"]);
    expect(service.queries()).toEqual(["tea", "kay"]);
    folded(one, two);

    await service.read(2).answer(["Alan Kay"]);
    expect(service.queries()).toEqual(["tea", "kay", "tea"]);
    folded(one, two, three);
    await service.read(3).answer(["new"]);
    await Promise.all(all);
    await rt.idle();

    expect(tags()).toEqual([
      "user_submitted",
      "user_submitted",
      "user_submitted",
      "found",
      "found",
      "found",
    ]);
    expect(check().state).toEqual({
      title: { _tag: "found", query: "tea", attempt: 2, results: ["new"] },
      author: {
        _tag: "found",
        query: "kay",
        attempt: 1,
        results: ["Alan Kay"],
      },
    });
    expect(service.reads).toHaveLength(3);
    await rt.stop();
  });
});

describe("live: the Sub's life", () => {
  /** A live run on the example's own runners, checked against `replay`. */
  async function live(store?: Store<Search>) {
    const service = heldService();
    const { subscribe, dispatched } = countDispatches(
      "search_service",
      liveRunners(service.find),
    );
    const rt = await run(liveSearch, {
      subscribe,
      ...(store === undefined ? {} : { store }),
    }).ready;
    const { check, tags } = followed(liveSearch, rt);
    return { service, dispatched, rt, check, tags };
  }

  it("starts one read per attempt and retires the one it replaces", async () => {
    const { service, dispatched, rt, check } = await live();
    for (const [i, query] of ["tea", "team", "tea"].entries()) {
      await rt.dispatch(edited(query));
      expect(check().subs.map((sub) => sub.deps)).toEqual([ask(i + 1, query)]);
      expect(service.reads).toHaveLength(i + 1);
      expect(service.cleanups()).toBe(i);
    }
    // Retired before their replies arrive, so their runners dispatch nothing.
    await service.read(1).answer(["old"]);
    await service.read(2).refuse();
    expect(dispatched).toEqual([]);
    expect(check().state.title).toMatchObject({ _tag: "waiting", attempt: 3 });

    await service.read(3).answer(["new"]);
    expect(dispatched).toHaveLength(1);
    expect(check().subs).toEqual([]);
    expect(rt.getState().title).toMatchObject({ results: ["new"] });
    expect([service.reads.length, service.cleanups()]).toEqual([3, 3]);
    await rt.stop();
    expect([service.reads.length, service.cleanups()]).toEqual([3, 3]);
  });

  it("ignores a reply that was already queued behind edits", async () => {
    // Hold one save, so the run is mid-step while the reply and an edit queue.
    const inner = memoryStore<Search>();
    let release = () => {};
    let hold = false;
    const { service, dispatched, rt, check, tags } = await live({
      load: () => inner.load(),
      migrate: (raw) => inner.migrate(raw),
      save: async (s) => {
        if (hold) {
          hold = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        await inner.save(s);
      },
    });
    await rt.dispatch(edited("tea"));
    hold = true;
    const team = rt.dispatch(edited("team"));
    const tea = rt.dispatch(edited("tea"));
    await quiet();

    // Attempt 1 is not retired yet, so its runner hands the reply over.
    expect(service.cleanups()).toBe(0);
    await service.read(1).answer(["old"]);
    expect(dispatched).toEqual([
      { _tag: "found", ask: ask(1, "tea"), results: ["old"] },
    ]);
    release();
    await Promise.all([team, tea]);
    await rt.idle();

    expect(tags()).toEqual([
      "user_edited",
      "user_edited",
      "user_edited",
      "found",
    ]);
    expect(check().state.title).toEqual({
      _tag: "waiting",
      query: "tea",
      attempt: 3,
    });
    await rt.stop();
  });

  it("refreshes the same text once, for one field", async () => {
    const { service, rt, check } = await live();
    await rt.dispatch(edited("tea"));
    await service.read(1).answer(["one"]);
    await rt.dispatch(edited("kay", "author"));
    const author = rt.getState().author;

    await rt.dispatch({ _tag: "user_refreshed", field: "title" });
    expect(service.queries()).toEqual(["tea", "kay", "tea"]);
    expect(check().state).toEqual({
      title: { _tag: "waiting", query: "tea", attempt: 2 },
      author,
    });
    expect(service.read(2).signal?.aborted).toBe(false);
    await rt.stop();
  });

  it("starts nothing for a refresh of a field nobody searched", async () => {
    const { service, rt } = await live();
    await rt.dispatch({ _tag: "user_refreshed", field: "title" });
    expect(rt.getState()).toBe(emptySearch);
    expect(service.reads).toHaveLength(0);
    await rt.stop();
  });

  it("does not hold the queue: both fields read at once", async () => {
    const { service, rt, check } = await live();
    await rt.dispatch(edited("tea"));
    await rt.dispatch(edited("kay", "author"));
    expect(service.queries()).toEqual(["tea", "kay"]);
    expect(service.cleanups()).toBe(0);
    await service.read(2).answer(["Alan Kay"]);
    await service.read(1).answer(["tea"]);
    expect(check().state).toMatchObject({
      title: { _tag: "found", results: ["tea"] },
      author: { _tag: "found", results: ["Alan Kay"] },
    });
    await rt.stop();
  });
});

describe("a wait that is restored", () => {
  const author: Search["author"] = {
    _tag: "found",
    query: "kay",
    attempt: 1,
    results: ["Alan Kay"],
  };
  const waiting: Search = {
    author,
    title: { _tag: "waiting", query: "tea", attempt: 4 },
  };
  const versionsWithStore = [
    {
      name: "submit",
      boot: (find: Find, store: Store<Search>) =>
        run(submitSearch, { interpret: submitHandlers(find), store }),
    },
    {
      name: "live",
      boot: (find: Find, store: Store<Search>) =>
        run(liveSearch, { subscribe: liveRunners(find), store }),
    },
  ];

  it.each(
    versionsWithStore,
  )("$name: asks again exactly once, as the same attempt", async ({ boot }) => {
    const service = heldService();
    const handle = boot(service.find, memoryStore<Search>(waiting));
    await quiet();
    expect(service.queries()).toEqual(["tea"]);
    await service.read(1).answer(["tea"]);
    const rt = await handle.ready;
    await rt.idle();
    expect(rt.getState()).toEqual({
      author,
      title: { _tag: "found", query: "tea", attempt: 4, results: ["tea"] },
    });
    expect(service.reads).toHaveLength(1);
    await rt.stop();
  });

  it.each(
    versionsWithStore,
  )("$name: starts nothing when the saved search had ended", async ({
    boot,
  }) => {
    const service = heldService();
    const done: Search = {
      ...emptySearch,
      title: { _tag: "found", query: "tea", attempt: 4, results: ["tea"] },
    };
    const rt = await boot(service.find, memoryStore<Search>(done)).ready;
    await quiet();
    expect(service.reads).toHaveLength(0);
    expect(rt.getState()).toEqual(done);
    await rt.stop();
  });

  it("live: the stopped run's read cannot answer the restored one", async () => {
    const store = memoryStore<Search>();
    const before = heldService();
    const old = await run(liveSearch, {
      subscribe: liveRunners(before.find),
      store,
    }).ready;
    await old.dispatch(edited("tea"));
    await old.stop();
    expect([before.reads.length, before.cleanups()]).toEqual([1, 1]);

    const after = heldService();
    const rt = await run(liveSearch, {
      subscribe: liveRunners(after.find),
      store,
    }).ready;
    expect([after.reads.length, after.cleanups()]).toEqual([1, 0]);
    await before.read(1).answer(["retired"]);
    expect(rt.getState().title).toMatchObject({ _tag: "waiting", attempt: 1 });
    await after.read(1).answer(["restored"]);
    expect(rt.getState().title).toMatchObject({ results: ["restored"] });
    await rt.stop();
  });

  it("wakes from a log with each version asking exactly once", async () => {
    const field = z.enum(["title", "author"]);
    const asked = z.object({ field, query: z.string(), attempt: z.number() });
    const reason = z.enum(["unavailable", "malformed"]);
    const reply = [
      z.object({
        _tag: z.literal("found"),
        ask: asked,
        results: z.array(z.string()),
      }),
      z.object({ _tag: z.literal("failed"), ask: asked, reason }),
    ] as const;
    const base = { query: z.string(), attempt: z.number() };
    const saved = z.discriminatedUnion("_tag", [
      z.object({ _tag: z.literal("idle"), ...base }),
      z.object({ _tag: z.literal("waiting"), ...base }),
      z.object({
        _tag: z.literal("found"),
        ...base,
        results: z.array(z.string()),
      }),
      z.object({ _tag: z.literal("failed"), ...base, reason }),
    ]);
    const state = z.object({ title: saved, author: saved });

    const submitJournal = memoryJournal();
    const submitStore = () =>
      eventSourcedStore(submitJournal, {
        state,
        message: z.discriminatedUnion("_tag", [
          z.object({
            _tag: z.literal("user_submitted"),
            field,
            query: z.string(),
          }),
          ...reply,
        ]),
        command: z.object({ _tag: z.literal("find"), ask: asked }),
      });
    const liveJournal = memoryJournal();
    const liveStore = () =>
      eventSourcedStore(liveJournal, {
        state,
        message: z.discriminatedUnion("_tag", [
          z.object({
            _tag: z.literal("user_edited"),
            field,
            query: z.string(),
          }),
          z.object({ _tag: z.literal("user_refreshed"), field }),
          ...reply,
        ]),
        command: z.never(),
      });

    // A search only reads, so a wake may ask it again.
    const again = (find: Parameters<typeof submitHandlers>[0]) => ({
      find: recover(submitHandlers(find).find, { _tag: "repeat" }),
    });

    const before = heldService();
    const submit = await run(submitSearch, {
      interpret: again(before.find),
      store: submitStore(),
      disposeTimeoutMs: 1,
    }).ready;
    void submit.dispatch(submitted("tea")).catch(() => {});
    const live = await run(liveSearch, {
      subscribe: liveRunners(before.find),
      store: liveStore(),
    }).ready;
    await live.dispatch(edited("tea"));
    await quiet();
    expect(before.queries()).toEqual(["tea", "tea"]);
    await Promise.all([submit.stop(), live.stop()]);

    const wokenSubmit = heldService();
    const submitRun = run(submitSearch, {
      interpret: again(wokenSubmit.find),
      store: submitStore(),
    });
    const wokenLive = heldService();
    const liveRun = run(liveSearch, {
      subscribe: liveRunners(wokenLive.find),
      store: liveStore(),
    });
    await quiet();
    await quiet();
    for (const [service, handle] of [
      [wokenSubmit, submitRun],
      [wokenLive, liveRun],
    ] as const) {
      expect(service.queries()).toEqual(["tea"]);
      await service.read(1).answer(["woken"]);
      const rt = await handle.ready;
      await rt.idle();
      expect(rt.getState().title).toEqual({
        _tag: "found",
        query: "tea",
        attempt: 1,
        results: ["woken"],
      });
      await rt.stop();
      expect(service.reads).toHaveLength(1);
    }
  });
});

describe("examples/live-search-walk.ts", () => {
  it("ends both versions on the answer, and the stuck row still waiting", () => {
    const title = {
      _tag: "found",
      query: "tea",
      attempt: 1,
      results: ["tea from the service"],
    };
    expect(walk.submit).toEqual({ ...emptySearch, title });
    expect(walk.live).toEqual({ ...emptySearch, title });

    expect(walk.stuck.state.title._tag).toBe("waiting");
    expect(walk.stuck.subs).toHaveLength(1);
  });

  it.each([
    { order: "fail 3, land 2, land 1", replies: ["failed", "found"] as const },
    { order: "land 3, land 2, fail 1", replies: ["found", "failed"] as const },
  ])("agrees with the text rule on every step before that one: $order", ({
    replies: [latest, first],
  }) => {
    const reply = (tag: "found" | "failed", a: Ask): Reply =>
      tag === "found"
        ? { _tag: "found", ask: a, results: [`attempt ${a.attempt}`] }
        : { _tag: "failed", ask: a, reason: "unavailable" };
    const msgs: LiveMsg[] = [
      edited("tea"),
      edited("team"),
      edited("tea"),
      reply(latest, ask(3, "tea")),
      reply("found", ask(2, "team")),
      reply(first, ask(1, "tea")),
    ];
    const after = (machine: typeof liveSearch, steps: number) =>
      replay(machine, { msgs: msgs.slice(0, steps), ctx: undefined }).state;
    const differs = msgs
      .map((_, i) => i + 1)
      .filter((n) => {
        const right = JSON.stringify(after(liveSearch, n));
        return JSON.stringify(after(walk.byText, n)) !== right;
      });
    expect(differs).toEqual([6]);
    expect(after(liveSearch, 6).title).toMatchObject({
      _tag: latest,
      attempt: 3,
    });
    expect(after(walk.byText, 6).title._tag).toBe(first);
  });

  it("needs the attempt, not just the wait, when attempt 1 answers first", () => {
    const reply = (attempt: number): Reply => ({
      _tag: "found",
      ask: ask(attempt, "tea"),
      results: [`attempt ${attempt}`],
    });
    const ends = (machine: typeof liveSearch, ...replies: Reply[]) =>
      replay(machine, {
        msgs: [edited("tea"), edited("team"), edited("tea"), ...replies],
        ctx: undefined,
      }).state.title;

    // Once attempt 3 has answered, the wait is over and both rules agree.
    expect(ends(walk.byTextWaiting, reply(3), reply(1))).toEqual(
      ends(liveSearch, reply(3), reply(1)),
    );
    // While attempt 3 waits, attempt 1 ends its wait and its reply is lost.
    expect(ends(walk.byTextWaiting, reply(1), reply(3))).toMatchObject({
      results: ["attempt 1"],
    });
    expect(ends(liveSearch, reply(1))).toMatchObject({
      _tag: "waiting",
      attempt: 3,
    });
    expect(ends(liveSearch, reply(1), reply(3))).toMatchObject({
      results: ["attempt 3"],
    });
  });

  it("keeps a one-sided row outside the promise", () => {
    expect(Object.keys(walk.background.found)).toEqual(["found"]);
  });
});

describe("what the compiler says", { timeout: 120_000 }, () => {
  const example = readFileSync(
    join(PKG_ROOT, "examples/live-search.ts"),
    "utf8",
  );
  const compile = (files: Record<string, string>) =>
    programDiagnostics(
      cacheDir("tea-live-search"),
      new Map(Object.entries({ "live-search.ts": example, ...files })),
      { noUnusedLocals: false },
    );
  const compiled = (file: string) =>
    compile({ "wrong.ts": file }).map((line) => line.split("\n")[0]);

  it("names each part the how-to's wrong.ts leaves out", () => {
    const page = readFileSync(
      join(PKG_ROOT, "docs/how-to/ignore-a-late-answer.md"),
      "utf8",
    );
    const file = /cat > wrong\.ts <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(page)?.[1];
    if (file === undefined) throw new Error("the page has no wrong.ts");
    expect(compiled(file)).toEqual([
      expect.stringContaining("Property 'field' is missing"),
      expect.stringContaining("Property 'attempt' is missing"),
      expect.stringContaining("Property 'failed' is missing"),
      expect.stringContaining("Property 'found' is missing"),
      // Compilers differ on which of the two they list first.
      expect.stringMatching(/properties.*: (found, failed|failed, found)$/),
    ]);
  });

  it("refuses a misspelled field and an attempt that is not a number", () => {
    expect(
      compiled(`import type { Ask } from "./live-search.ts";
export const field: Ask = { field: "titel", query: "tea", attempt: 1 };
export const attempt: Ask = { field: "title", query: "tea", attempt: "1" };`),
    ).toEqual([
      expect.stringContaining(`'"titel"' is not assignable`),
      expect.stringContaining("'string' is not assignable to type 'number'"),
    ]);
  });
});
