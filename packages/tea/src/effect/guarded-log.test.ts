/**
 * `eventSourcedStore`'s `guard` (#1154): a host's own function runs once around each
 * operation, those the store or the engine answers from memory included, on both engines.
 * It lives under `src/effect/` because it imports `effect`, which only this entry may do.
 */

import { Effect, Exit, Scope } from "effect";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Cmd as CoreCmd,
  type DispatchOptions,
  defineMachine,
  type LoggedStore,
  logBirth,
  logLedger,
  logOwed,
  logState,
  logStepCount,
  logSteps,
  type Owed,
  owed,
  type Settled,
} from "../index";
import { withoutView } from "../internal/persistence/durable-store.fixture";
import { memoryJournal } from "../mem";
import {
  eventSourcedStore,
  type FencedJournal,
  type Journal,
  type JournalEntry,
  type LogGuard,
} from "../persistence";
import { recover as recoverPromise, run as runPromise } from "../promise";
import { Cmd, recover, run as runEffect } from "./index";

const work = CoreCmd.define("work", {
  input: z.object({ n: z.number() }),
  ok: z.number(),
  err: [],
});
type Work = ReturnType<typeof work>;
/** Every cell here only counts its calls and answers: calling it again does no harm. */
const REPEAT = { _tag: "repeat" } as const;
type Model = readonly number[];
type Msg =
  | { readonly _tag: "go"; readonly n: number }
  | { readonly _tag: "pair" }
  | { readonly _tag: "step"; readonly value: number }
  | Settled<typeof work>;
const go = (n: number): Msg => ({ _tag: "go", n });
const step = (value: number): Msg => ({ _tag: "step", value });

const machine = defineMachine({
  types: { model: {} as Model, msg: {} as Msg },
  cmds: [work],
  init: (loaded) => [loaded ?? [], []],
  update: {
    go: (s, m) => [s, [work({ n: m.n })]],
    pair: (s) => [s, [work({ n: 1 }), work({ n: 2 })]],
    step: (s, m) => [[...s, m.value], []],
    // 77 asks for one more.
    work_ok: (s, m) => [
      [...s, m.value],
      m.value === 77 ? [work({ n: 7 })] : [],
    ],
    work_err: (s) => [s, []],
  },
});
const tagged = <T>() =>
  z.looseObject({ _tag: z.string() }) as unknown as z.ZodType<T>;
const schemas = {
  state: z.array(z.number()) as z.ZodType<Model>,
  message: tagged<Msg>(),
  command: tagged<Work>(),
};
type Store = LoggedStore<Model, Msg, Work>;
const open = (
  journal: FencedJournal,
  guard?: LogGuard,
  snapshotEvery = 100,
): Store =>
  eventSourcedStore(journal, {
    ...schemas,
    snapshotEvery,
    fenced: true,
    guard,
  });

type Cell = (
  cmd: Work,
  answers: { save(msg: Msg, part: number): Promise<void> },
) => Promise<number | Owed>;
type Live = {
  dispatch(msg: Msg, opts?: DispatchOptions): Promise<void>;
  state(): Model;
  idle(): Promise<void>;
  stop(): Promise<void>;
};
type Boot = (
  store: Store,
  cell: Cell,
  onError?: (error: unknown) => void,
) => Promise<Live>;

const engines: Record<"promise" | "effect", Boot> = {
  promise: async (store, cell, onError = () => {}) => {
    const live = await runPromise(machine, {
      store,
      onError,
      interpret: {
        work: recoverPromise(async (cmd, { ok }, dispatch) => {
          const answer = await cell(cmd, {
            save: async (msg, part) => dispatch?.(msg, part),
          });
          return typeof answer === "number" ? ok(answer) : answer;
        }, REPEAT),
      },
    }).ready;
    return {
      dispatch: (msg, opts) => live.dispatch(msg, opts),
      state: () => live.getState(),
      idle: () => live.idle(),
      stop: () => live.stop(),
    };
  },
  effect: async (store, cell, onError = () => {}) => {
    const scope = Scope.makeUnsafe();
    const booting = await Effect.runPromise(
      runEffect(machine, {
        store,
        onError,
        interpret: {
          work: recover(
            (cmd: Work, ctx: unknown) =>
              Effect.promise(() =>
                cell(cmd, {
                  save: (msg, part) => {
                    const answers = Cmd.answers<Msg>(ctx);
                    if (answers === undefined) throw new Error("no log");
                    return Effect.runPromise(answers.save(msg, part));
                  },
                }),
              ),
            REPEAT,
          ),
        },
      }).pipe(Scope.provide(scope)),
    );
    const live = await Effect.runPromise(booting.ready);
    return {
      dispatch: (msg, opts) => Effect.runPromise(live.dispatch(msg, opts)),
      state: () => live.getState(),
      idle: () => Effect.runPromise(live.idle()),
      stop: async () => {
        await Effect.runPromise(live.stop());
        await Effect.runPromise(Scope.close(scope, Exit.void));
      },
    };
  },
};

class LeaseLost extends Error {}
/** What a journal answers when a write fails, `uncertain` when it may have landed. */
const writeLost = (uncertain: boolean) => ({
  _tag: "journal_io" as const,
  operation: "append" as const,
  message: "the disk is full",
  uncertain,
});
/** A host rule: refuse once `owner` is not `me`, and refuse being entered twice at once. */
function lease(me = "A") {
  const at = { owner: me, entered: 0, inside: false };
  const guard: LogGuard = async (operation) => {
    if (at.inside) throw new Error("the guard was entered twice");
    if (at.owner !== me) throw new LeaseLost(at.owner);
    at.inside = true;
    at.entered += 1;
    try {
      return await operation();
    } finally {
      at.inside = false;
    }
  };
  return { at, guard };
}
function counted(inner: FencedJournal) {
  const calls = { n: 0 };
  const journal: FencedJournal = {
    ...inner,
    read: (...args) => {
      calls.n += 1;
      return inner.read(...args);
    },
    appendFenced: (...args) => {
      calls.n += 1;
      return inner.appendFenced(...args);
    },
  };
  return { journal, calls };
}
const rootCause = (error: unknown): unknown => {
  let at = error;
  while (
    typeof at === "object" &&
    at !== null &&
    !(at instanceof LeaseLost) &&
    "cause" in at &&
    at.cause !== undefined
  )
    at = at.cause;
  return at;
};
const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error) => error,
  );
/** The log's messages by kind, without the times and generated ids. */
const messages = async (journal: FencedJournal): Promise<Msg[]> =>
  (await open(journal).readLog()).records.flatMap(({ record }) =>
    record._tag === "message" ? [record.msg] : [],
  );
const birth = {
  _tag: "birth" as const,
  at: 0,
  state: [],
  cmds: [work({ n: 1 })],
  timers: [],
};
const message = (id: string, value: number) => ({
  _tag: "message" as const,
  id,
  at: 0,
  msg: step(value),
});

describe("one store operation runs its guard once", () => {
  /** Every public operation, the fresh inspection included. */
  const operations: Record<string, (store: Store) => Promise<unknown>> = {
    readLog: (store) => store.readLog(),
    logState: (store) => logState(machine, store),
    logOwed: (store) => logOwed(store),
    logStepCount: (store) => logStepCount(store),
    logBirth: (store) => logBirth(store),
    "a new message": (store) => store.appendMessage(message("new", 2)),
    "a kept message": (store) => store.appendMessage(message("kept", 1)),
    "a commit": (store) =>
      store.commitStep({
        _tag: "applied",
        sourceId: "kept",
        state: [1],
        cmds: [],
        timers: [],
      }),
    "a confirmation": (store) => store.confirmEffect(1),
    checkpoint: (store) => store.checkpoint(),
  };
  const seeded = async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    const { at, guard } = lease();
    const store = open(journal, guard);
    await store.commitStep(birth);
    await store.appendMessage(message("kept", 1));
    calls.n = 0;
    at.entered = 0;
    return { store, calls, at };
  };

  it.each(Object.keys(operations))("%s", async (name) => {
    const { store, at } = await seeded();
    await operations[name]?.(store);
    expect(at.entered).toBe(1);
  });

  it.each(
    Object.keys(operations),
  )("%s: refused with the guard's own error, before any journal call", async (name) => {
    const { store, calls, at } = await seeded();
    at.owner = "B";
    expect(await failure(operations[name]?.(store) as never)).toBeInstanceOf(
      LeaseLost,
    );
    expect(calls.n).toBe(0);
    at.owner = "A";
    expect((await store.appendMessage(message("after", 3))).appended).toBe(
      true,
    );
    expect(calls.n).toBe(1);
  });

  it("a non-reentrant guard takes writes and fresh reads started together, without nesting or waiting on itself", async () => {
    const { store, at } = await seeded();
    const started = Object.values(operations).flatMap((use) => [
      use(store),
      logState(machine, store),
      store.readLog(),
    ]);
    await Promise.all(started);
    expect(at.entered).toBe(started.length);
    expect(at.inside).toBe(false);
  });
});

describe("logSteps asks the guard for every step it gives", () => {
  /** A log of `count` applied steps, and a guarded store over it that has written nothing. */
  const history = async (count = 400) => {
    const inner = memoryJournal({ fenced: true });
    const writer = await engines.promise(open(inner, undefined, 10), async () =>
      owed(),
    );
    for (let n = 1; n <= count; n++) await writer.dispatch(step(n));
    await writer.stop();
    const { journal, calls } = counted(inner);
    const { at, guard } = lease();
    return { inner, calls, at, store: open(journal, guard, 10) };
  };
  const refused = async (reading: Promise<unknown>) => {
    const error = await failure(reading);
    expect(error).toBeInstanceOf(LeaseLost);
    expect((error as Error).message).toBe("B");
  };

  it("is refused before any journal call, and again once an earlier read has cached the way there", async () => {
    const { store, calls, at } = await history();
    const read = () => logSteps(machine, store, { fromSeq: 205, toSeq: 207 });
    at.owner = "B";
    await refused(read().next());
    expect(calls.n).toBe(0);
    at.owner = "A";
    const seen: number[] = [];
    for await (const { seq } of read()) seen.push(seq);
    expect(seen).toEqual([205, 206, 207]);
    const cold = calls.n;
    calls.n = 0;
    for await (const _ of read());
    expect(calls.n).toBeLessThan(cold);
    calls.n = 0;
    at.owner = "B";
    await refused(read().next());
    expect(calls.n).toBe(0);
  });

  it("refuses the next step wherever the lease moved, the steps already in memory included", async () => {
    const { store, calls, at } = await history();
    const reads: number[] = [];
    const steps = logSteps(machine, store, { fromSeq: 205, toSeq: 212 });
    for (let seq = 205; seq <= 212; seq++) {
      calls.n = 0;
      expect((await steps.next()).value?.seq).toBe(seq);
      if (seq > 205) reads.push(calls.n);
    }
    // A step is a message and its commit, so a page of four frames gives two.
    expect(reads.filter((n) => n === 0).length).toBeGreaterThan(0);
    expect(reads.filter((n) => n === 1).length).toBeGreaterThan(0);
    expect(Math.max(...reads)).toBe(1);

    for (let last = 205; last < 212; last++) {
      const read = logSteps(machine, store, { fromSeq: 205, toSeq: 212 });
      for (let seq = 205; seq <= last; seq++)
        expect((await read.next()).value?.seq).toBe(seq);
      calls.n = 0;
      at.owner = "B";
      await refused(read.next());
      expect(calls.n).toBe(0);
      at.owner = "A";
      // A generator that threw is over; a new one reads on under the lease.
      expect(await read.next()).toEqual({ value: undefined, done: true });
    }
  });

  it("does not say the log ended to a host that lost the lease after its last step", async () => {
    const { store, at } = await history(20);
    const read = logSteps(machine, store, { fromSeq: 20 });
    expect((await read.next()).value?.seq).toBe(20);
    at.owner = "B";
    await refused(read.next());
  });

  it("holds nothing while a step is in use: other operations finish, an early exit ends it, and a new read works", async () => {
    const { store, at } = await history();
    const steps = logSteps(machine, store, { fromSeq: 205, toSeq: 207 });
    expect((await steps.next()).value?.seq).toBe(205);
    expect(at.inside).toBe(false);
    // Each would wait forever on a slot the suspended read held.
    expect(await logStepCount(store)).toBe(400);
    expect((await store.appendMessage(message("beside", 1))).appended).toBe(
      true,
    );
    const other = logSteps(machine, store, { fromSeq: 300, toSeq: 300 });
    expect((await other.next()).value?.seq).toBe(300);
    expect((await steps.next()).value?.seq).toBe(206);
    at.entered = 0;
    expect((await steps.return(undefined)).done).toBe(true);
    expect((await steps.next()).done).toBe(true);
    expect(at.entered).toBe(0);
    for await (const { seq } of logSteps(machine, store, { fromSeq: 399 })) {
      expect(seq).toBe(399);
      break;
    }
    expect(await logState(machine, store)).toHaveLength(400);
  });

  it("asks the guard for each step, apart from what it reads of the journal", async () => {
    const { store, calls, at } = await history();
    for await (const _ of logSteps(machine, store, { toSeq: 40 }));
    // One read of the head, then a page of four frames for every two steps.
    expect(calls.n).toBeLessThanOrEqual(1 + 21);
    // The start and each page are asked for once, and each step that came from memory.
    expect(at.entered).toBeGreaterThanOrEqual(40);
    expect(at.entered).toBeLessThanOrEqual(calls.n + 40);
  });

  it("a refusal after the read keeps its steps, and a retried read gives each step once", async () => {
    const { inner } = await history(20);
    let owner = "A";
    const after = open(inner, async (operation) => {
      const result = await operation();
      if (owner !== "A") throw new LeaseLost(owner);
      return result;
    });
    owner = "B";
    await refused(logSteps(machine, after).next());

    let fail = true;
    const { journal } = counted(inner);
    const flaky: FencedJournal = {
      ...journal,
      read: async (...args) => {
        fail = !fail;
        if (fail) throw new Error("the disk is away");
        return journal.read(...args);
      },
    };
    const retrying = open(flaky, async (operation) => {
      for (let left = 5; ; left--)
        try {
          return await operation();
        } catch (error) {
          if (left === 0) throw error;
        }
    });
    const seen: number[] = [];
    for await (const { seq } of logSteps(machine, retrying)) seen.push(seq);
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });
});

describe("what a guard may do with its operation", () => {
  const plain = (journal: Journal, guard: LogGuard) =>
    eventSourcedStore(journal, { ...schemas, guard });

  it("a guard that undoes a write leaves the store reading the journal again", async () => {
    let rows: JournalEntry[] = [];
    let keep = true;
    const journal: Journal = {
      read: async (stream, after) => {
        const own = stream.includes('"log"') ? rows : [];
        return {
          _tag: "read",
          head: own.length,
          entries: own.filter(({ seq }) => seq > after),
        };
      },
      append: async (_stream, records) => {
        const entries = records.map((record, i) => ({
          seq: rows.length + i + 1,
          record,
        }));
        rows = [...rows, ...entries];
        return { _tag: "appended", head: rows.length, entries };
      },
      close: async () => {},
    };
    const rolledBack = new Error("rolled back");
    const store = plain(journal, async (operation) => {
      const before = rows;
      const result = await operation();
      if (keep) return result;
      rows = before;
      throw rolledBack;
    });
    await store.commitStep(birth);
    keep = false;
    expect(await failure(store.appendMessage(message("a", 1)))).toBe(
      rolledBack,
    );
    keep = true;
    expect(await store.appendMessage(message("a", 1))).toMatchObject({
      version: 2,
      appended: true,
    });
  });

  /** A journal a transaction can undo, and a guard that rolls it back before its second call. */
  const rollsBackThenRunsAgain = (swallow: boolean) => {
    const at = { armed: false, rows: [] as JournalEntry[], appends: 0 };
    const again: unknown[] = [];
    const journal: Journal = {
      read: async (stream, after) => {
        const own = stream.includes('"log"') ? at.rows : [];
        return {
          _tag: "read",
          head: own.length,
          entries: own.filter(({ seq }) => seq > after),
        };
      },
      append: async (_stream, records) => {
        at.appends += 1;
        const entries = records.map((record, i) => ({
          seq: at.rows.length + i + 1,
          record,
        }));
        at.rows = [...at.rows, ...entries];
        return { _tag: "appended", head: at.rows.length, entries };
      },
      close: async () => {},
    };
    const store = plain(journal, async (operation) => {
      if (!at.armed) return operation();
      const before = at.rows;
      const first = await operation();
      at.rows = before;
      try {
        return await operation();
      } catch (error) {
        again.push(error);
        if (swallow) return first;
        throw error;
      }
    });
    return { at, store, again };
  };

  it.each([
    false,
    true,
  ])("an operation that succeeded is not run again, so a rolled-back message is never called kept (guard swallows the refusal: %s)", async (swallow) => {
    const { at, store, again } = rollsBackThenRunsAgain(swallow);
    await store.commitStep(birth);
    at.armed = true;
    await expect(store.appendMessage(message("a", 1))).rejects.toThrow(
      "after it succeeded",
    );
    expect(again).toHaveLength(1);
    expect(at.appends).toBe(2);
    at.armed = false;
    // The rows are gone, and the store says so: the message is new.
    expect(at.rows).toHaveLength(1);
    expect(await store.appendMessage(message("a", 1))).toMatchObject({
      version: 2,
      appended: true,
    });
    expect((await store.readLog()).version).toBe(2);
  });

  it("a guard that gives up holds the slot until its operation ends, and cannot start one later", async () => {
    let release = () => {};
    const inner = memoryJournal();
    let slow = false;
    const journal: Journal = {
      ...inner,
      append: async (stream, records) => {
        if (slow)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return inner.append(stream, records);
      },
    };
    const gaveUp = new Error("gave up");
    let late: (() => Promise<unknown>) | undefined;
    const store = plain(journal, async (operation) => {
      if (!slow) return operation();
      late = operation;
      return Promise.race([
        operation(),
        new Promise<never>((_, reject) => setTimeout(reject, 5, gaveUp)),
      ]);
    });
    await store.commitStep(birth);
    slow = true;
    const refused = failure(store.appendMessage(message("a", 1)));
    const next = store.appendMessage(message("b", 2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    slow = false;
    release();
    expect(await refused).toBe(gaveUp);
    expect((await next).version).toBe(3);
    await expect(late?.()).rejects.toThrow("after it settled");
    expect((await store.readLog()).version).toBe(3);
  });
});

describe.each(["promise", "effect"] as const)("%s engine", (engine) => {
  const boot = engines[engine];

  /** Run one cell over a guarded store; `probe` is what it does with its answers. */
  const cell = async (
    journal: FencedJournal,
    held: ReturnType<typeof lease>,
    probe: Cell,
    first = true,
  ) => {
    const errors: unknown[] = [];
    const live = await failureOr(
      boot(open(journal, held.guard), probe, (e) => errors.push(e)),
    );
    if (first && live !== undefined)
      await failure(live.dispatch(go(1), { id: "one" })).then((e) => {
        if (e !== undefined) errors.push(e);
      });
    await (live && failure(live.idle()));
    await (live && failure(live.stop()));
    return errors.map(rootCause);
  };
  const failureOr = <T>(promise: Promise<T>) => promise.catch(() => undefined);

  it("sequential saves of one part before its fold share one admission, and do not wait for the fold", async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    const held = lease();
    let live: Live | undefined;
    const seen: { state: Model; calls: number; entered: number }[] = [];
    live = await boot(open(journal, held.guard), async (_cmd, { save }) => {
      for (const value of [1, 2, 3]) {
        await save(step(value), 1);
        seen.push({
          state: live?.state() ?? [],
          calls: calls.n,
          entered: held.at.entered,
        });
      }
      return 9;
    });
    await live.dispatch(go(1));
    await live.stop();
    expect(seen.map(({ state }) => state)).toEqual([[], [], []]);
    // The owner's repeats write and read nothing, and each still asked the guard.
    expect(new Set(seen.map((at) => at.calls)).size).toBe(1);
    const [a, b, c] = seen.map((at) => at.entered) as [number, number, number];
    expect([b - a, c - b]).toEqual([1, 1]);
    expect(
      (await messages(journal)).filter(({ _tag }) => _tag === "step"),
    ).toEqual([step(1)]);
    expect(await logState(machine, open(journal))).toEqual([1, 9]);
  });

  it("a stale owner's repeat before the fold is refused, with no journal call", async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    const held = lease();
    let after = Number.NaN;
    let passed = false;
    const errors = await cell(journal, held, async (_cmd, { save }) => {
      await save(step(1), 1);
      held.at.owner = "B";
      after = calls.n;
      await save(step(1), 1);
      passed = true;
      return 9;
    });
    expect(passed).toBe(false);
    expect(errors.some((error) => error instanceof LeaseLost)).toBe(true);
    expect(calls.n).toBe(after);
  });

  it("a repeat during the first append waits for it, and is refused when the lease moved meanwhile", async () => {
    for (const moves of [false, true]) {
      let release = () => {};
      let slow = false;
      const inner = memoryJournal({ fenced: true });
      const { journal, calls } = counted({
        ...inner,
        appendFenced: async (...args) => {
          if (slow)
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          return inner.appendFenced(...args);
        },
      });
      const held = lease();
      const live = await boot(open(journal, held.guard), async () => 9);
      slow = true;
      const first = live.dispatch(step(1), { id: "one" });
      const repeat = failure(live.dispatch(step(1), { id: "one" }));
      await vi.waitFor(() => expect(held.at.inside).toBe(true));
      const before = calls.n;
      if (moves) held.at.owner = "B";
      slow = false;
      release();
      if (moves) {
        // The first append was under way; its commit and the repeat come after the move.
        expect(rootCause(await failure(first))).toBeInstanceOf(LeaseLost);
        expect(rootCause(await repeat)).toBeInstanceOf(LeaseLost);
        expect(calls.n).toBe(before);
      } else {
        await first;
        expect(await repeat).toBeUndefined();
        expect(live.state()).toEqual([1]);
      }
      expect(await messages(inner)).toEqual([step(1)]);
      await failure(live.stop());
    }
  });

  it("a refused repeat wrote nothing, so it fails alone and later work of the owner goes on", async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    const held = lease();
    const live = await boot(open(journal, held.guard), async () => 9);
    await live.dispatch(step(1), { id: "one" });
    held.at.owner = "nobody";
    const before = calls.n;
    const refused = await failure(live.dispatch(step(1), { id: "one" }));
    expect(rootCause(refused)).toBeInstanceOf(LeaseLost);
    expect(calls.n).toBe(before);
    held.at.owner = "A";
    await live.dispatch(step(1), { id: "one" });
    await live.dispatch(step(2), { id: "two" });
    expect(live.state()).toEqual([1, 2]);
    // A refused save of something new is a failed write, and still ends the writes.
    held.at.owner = "nobody";
    await failure(live.dispatch(step(3), { id: "three" }));
    held.at.owner = "A";
    expect(
      rootCause(await failure(live.dispatch(step(4), { id: "four" }))),
    ).toBeInstanceOf(LeaseLost);
    expect(live.state()).toEqual([1, 2]);
    await failure(live.stop());
  });

  it("a cell that catches a refused repeat still finishes its delivery", async () => {
    const journal = memoryJournal({ fenced: true });
    const held = lease();
    const live = await boot(
      open(journal, held.guard),
      async (_cmd, answers) => {
        await answers.save(step(1), 1);
        held.at.owner = "nobody";
        expect(
          rootCause(await failure(answers.save(step(1), 1))),
        ).toBeInstanceOf(LeaseLost);
        held.at.owner = "A";
        await answers.save(step(1), 1);
        return 9;
      },
    );
    await live.dispatch(go(1));
    await live.stop();
    expect(live.state()).toEqual([1, 9]);
    expect(logLedger(await open(journal).readLog()).surviving()).toEqual([]);
  });

  it("a repeat of a folded id settles once, beside and inside another running command", async () => {
    const held = lease();
    let live: Live | undefined;
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settled: string[] = [];
    const repeat = async (from: string) => {
      await live?.dispatch(step(1), { id: "one", settle: "once" });
      settled.push(from);
    };
    live = await boot(
      open(memoryJournal({ fenced: true }), held.guard),
      async () => {
        await repeat("inside");
        await blocked;
        return 9;
      },
    );
    await live.dispatch(step(1), { id: "one" });
    const running = live.dispatch(go(1));
    await vi.waitFor(() => expect(settled).toEqual(["inside"]));
    await repeat("beside");
    expect(live.state()).toEqual([1]);
    release();
    await running;
    expect(live.state()).toEqual([1, 9]);
    await live.stop();
  });

  it("stop waits for a repeat's check, and the repeat settles", async () => {
    const held = lease();
    let slow = false;
    const live = await boot(
      open(memoryJournal({ fenced: true }), async (operation) => {
        if (slow) await new Promise((resolve) => setTimeout(resolve, 20));
        return held.guard(operation);
      }),
      async () => 9,
    );
    await live.dispatch(step(1), { id: "one" });
    slow = true;
    const repeat = failure(
      live.dispatch(step(1), { id: "one", settle: "once" }),
    );
    // One turn, so the Effect engine's dispatch fiber has started.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = held.at.entered;
    await live.stop();
    expect(held.at.entered).toBe(before + 1);
    expect(await repeat).toBeUndefined();
  });

  for (const stale of [false, true])
    it(`a repeat after reopening: ${stale ? "a stale owner is refused" : "the owner shares the kept answer"}`, async () => {
      const { journal, calls } = counted(memoryJournal({ fenced: true }));
      await cell(journal, lease(), async (_cmd, { save }) => {
        await save(step(1), 1);
        throw new Error("the activation ended here");
      });
      const kept = (await messages(journal)).length;
      const held = lease();
      let after = Number.NaN;
      let passed = false;
      const errors = await cell(
        journal,
        held,
        async (_cmd, { save }) => {
          if (stale) held.at.owner = "B";
          after = calls.n;
          await save(step(2), 1);
          passed = true;
          return 9;
        },
        false,
      );
      expect(passed).toBe(!stale);
      if (stale) {
        expect(errors.some((error) => error instanceof LeaseLost)).toBe(true);
        expect(calls.n).toBe(after);
        expect(await messages(journal)).toHaveLength(kept);
      } else {
        expect(errors).toEqual([]);
        expect(await logState(machine, open(journal))).toEqual([1, 9]);
      }
    });

  it("a repeat refused after a restart wrote nothing, so it fails alone; a refused new save still ends the writes", async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    // Its admission is dropped by a checkpoint, and its id kept in the window.
    const first = await boot(open(journal, undefined, 2), async () => 9);
    for (const n of [1, 2, 3]) await first.dispatch(step(n), { id: `m${n}` });
    await first.stop();
    const held = lease();
    const live = await boot(open(journal, held.guard, 2), async () => 9);
    for (const id of ["m1", "m3"]) {
      held.at.owner = "nobody";
      const before = calls.n;
      expect(
        rootCause(await failure(live.dispatch(step(0), { id }))),
      ).toMatchObject({ message: "nobody" });
      expect(calls.n).toBe(before);
    }
    held.at.owner = "A";
    // One id is known by its window alone, and one by the message the log still holds.
    for (const id of ["m1", "m3"]) await live.dispatch(step(0), { id });
    await live.dispatch(step(4), { id: "m4" });
    expect(live.state()).toEqual([1, 2, 3, 4]);
    held.at.owner = "nobody";
    await failure(live.dispatch(step(5), { id: "m5" }));
    held.at.owner = "A";
    for (const id of ["m1", "m6"])
      expect(
        rootCause(await failure(live.dispatch(step(6), { id }))),
      ).toBeInstanceOf(LeaseLost);
    expect(await messages(journal)).toEqual([1, 2, 3, 4].map(step));
    await failure(live.stop());
  });

  it("after a restart, a cell that catches a refused repeat finishes its delivery, and a refused new save leaves it owed", async () => {
    for (const refuseNew of [false, true]) {
      const journal = memoryJournal({ fenced: true });
      await cell(journal, lease(), async (_cmd, { save }) => {
        await save(step(1), 1);
        throw new Error("the activation ended here");
      });
      const held = lease();
      const live = await boot(
        open(journal, held.guard),
        async (_cmd, { save }) => {
          held.at.owner = "nobody";
          expect(rootCause(await failure(save(step(1), 1)))).toBeInstanceOf(
            LeaseLost,
          );
          if (refuseNew) await failure(save(step(2), 2));
          held.at.owner = "A";
          await failure(save(step(1), 1));
          return 9;
        },
      );
      await failure(live.idle());
      await failure(live.stop());
      const log = await open(journal).readLog();
      expect(logLedger(log).surviving()).toHaveLength(refuseNew ? 1 : 0);
      expect(await logState(machine, open(journal))).toEqual(
        refuseNew ? [1] : [1, 9],
      );
    }
  });

  for (const kind of ["the store's view", "a store with no view"] as const)
    it(`${kind}: a retried append whose reply was lost folds in order, whatever read is refused after it`, async () => {
      for (const lost of [1, 2, 3]) {
        const inner = memoryJournal({ fenced: true });
        const at = { appends: 0, armed: false, refused: 0 };
        const journal: FencedJournal = {
          ...inner,
          appendFenced: async (...args) => {
            const ack = await inner.appendFenced(...args);
            at.appends += 1;
            // The birth, then an admission and a commit for each input.
            if (at.appends !== 2 * lost) return ack;
            at.armed = true;
            return {
              _tag: "journal_io",
              operation: "append",
              message: "the acknowledgement was lost",
              uncertain: true,
            };
          },
        };
        // The lease is found gone after an operation that wrote nothing, once.
        const guard: LogGuard = async (operation) => {
          let before = at.appends;
          const result = await operation().catch(() => {
            before = Number.NaN;
            return operation();
          });
          if (at.armed && at.appends === before) {
            at.armed = false;
            at.refused += 1;
            throw new LeaseLost("a read");
          }
          return result;
        };
        const base = open(
          journal,
          kind === "the store's view" ? guard : undefined,
        );
        const store =
          kind === "the store's view"
            ? base
            : {
                ...withoutView(base),
                readLog: () => guard(() => base.readLog()),
                appendMessage: (m: Parameters<Store["appendMessage"]>[0]) =>
                  guard(() => base.appendMessage(m)),
              };
        const live = await boot(store, async () => 9);
        const failed: unknown[] = [];
        for (const n of [1, 2, 3])
          failed.push(
            rootCause(
              await failure(live.dispatch(step(n), { id: `input-${n}` })),
            ),
          );
        expect(failed).toEqual([undefined, undefined, undefined]);
        expect(live.state()).toEqual([1, 2, 3]);
        await live.stop();
        expect(await messages(inner)).toEqual([1, 2, 3].map(step));
        expect(await logState(machine, open(inner))).toEqual([1, 2, 3]);
      }
    });

  it("a refused commit after a retried append is a failed write: the writes end, and the next owner folds in order", async () => {
    const inner = memoryJournal({ fenced: true });
    const held = lease();
    let appends = 0;
    const journal: FencedJournal = {
      ...inner,
      appendFenced: async (...args) => {
        const ack = await inner.appendFenced(...args);
        appends += 1;
        if (appends !== 2) return ack;
        return {
          _tag: "journal_io",
          operation: "append",
          message: "the acknowledgement was lost",
          uncertain: true,
        };
      },
    };
    const live = await boot(
      open(journal, (operation) =>
        held.guard(async () => {
          const before = appends;
          const result = await operation().catch(operation);
          if (appends === 2 && before === 1) held.at.owner = "B";
          return result;
        }),
      ),
      async () => 9,
    );
    for (const n of [1, 2]) {
      expect(
        rootCause(await failure(live.dispatch(step(n), { id: `m${n}` }))),
      ).toBeInstanceOf(LeaseLost);
      held.at.owner = "A";
    }
    await failure(live.stop());
    expect(await messages(inner)).toEqual([step(1)]);
    const next = await boot(open(inner), async () => 9);
    await next.dispatch(step(2), { id: "m2" });
    await next.stop();
    expect(next.state()).toEqual([1, 2]);
  });

  /** Refuses the first guarded operation after the commit that follows `arm`. */
  const refusedDelivery = async (cell: Cell) => {
    const inner = memoryJournal({ fenced: true });
    const { journal, calls } = counted(inner);
    const held = lease();
    const at = { armed: false, next: false };
    const watched: FencedJournal = {
      ...journal,
      appendFenced: async (stream, records, expected) => {
        const ack = await journal.appendFenced(stream, records, expected);
        if (at.armed && records[0].includes('"_tag":"applied"')) {
          at.armed = false;
          at.next = true;
        }
        return ack;
      },
    };
    const guard: LogGuard = async (operation) => {
      if (at.next) held.at.owner = "nobody";
      at.next = false;
      return held.guard(operation);
    };
    const live = await boot(open(watched, guard), cell);
    return { inner, calls, held, at, live };
  };

  it("work refused after its commit stays owed; a repeat runs it once, and a stale owner's does not", async () => {
    const ran: number[] = [];
    const { inner, calls, held, at, live } = await refusedDelivery(
      async (cmd) => {
        ran.push(cmd.n);
        return cmd.n * 10;
      },
    );
    at.armed = true;
    const once = { id: "one" };
    expect(rootCause(await failure(live.dispatch(go(1), once)))).toEqual(
      new LeaseLost("nobody"),
    );
    const owing = async () =>
      logLedger(await open(inner).readLog()).surviving().length;
    expect([ran, await owing()]).toEqual([[], 1]);

    const before = calls.n;
    held.at.owner = "B";
    expect(rootCause(await failure(live.dispatch(go(1), once)))).toEqual(
      new LeaseLost("B"),
    );
    expect([ran, calls.n]).toEqual([[], before]);

    held.at.owner = "A";
    await live.dispatch(step(5), { id: "two" });
    expect(live.state()).toEqual([5]);
    // Two repeats together share one delivery.
    await Promise.all([live.dispatch(go(1), once), live.dispatch(go(1), once)]);
    await live.dispatch(go(1), once);
    expect(ran).toEqual([1]);
    expect(live.state()).toEqual([5, 10]);
    expect(await owing()).toBe(0);
    await live.stop();
    expect(await logState(machine, open(inner))).toEqual([5, 10]);
  });

  it("an answer from outside, repeated, runs the work its refused read left owed", async () => {
    const ran: number[] = [];
    const { inner, held, at, live } = await refusedDelivery(async (cmd) => {
      ran.push(cmd.n);
      return cmd.n === 1 ? owed() : cmd.n * 10;
    });
    await live.dispatch(go(1));
    const [left] = logLedger(await open(inner).readLog()).surviving();
    if (left === undefined) throw new Error("nothing is owed");
    const answer = () =>
      live.dispatch(work.ok(left.effect, 77, 0), { answerTo: left.id });
    at.armed = true;
    expect(rootCause(await failure(answer()))).toBeInstanceOf(LeaseLost);
    expect(ran).toEqual([1]);
    held.at.owner = "A";
    await answer();
    await answer();
    expect(ran).toEqual([1, 7]);
    expect(live.state()).toEqual([77, 70]);
    expect(logLedger(await open(inner).readLog()).surviving()).toEqual([]);
    await live.stop();
  });

  it("a repeat hands out only the work that never started, and a wake does when nobody repeats", async () => {
    for (const repeats of [true, false]) {
      const inner = memoryJournal({ fenced: true });
      const ran: number[] = [];
      let appends = 0;
      let armed = true;
      const cell: Cell = async (cmd) => {
        ran.push(cmd.n);
        return cmd.n * 10;
      };
      const live = await boot(
        open(
          {
            ...inner,
            appendFenced: (...args) => {
              appends += 1;
              return inner.appendFenced(...args);
            },
          },
          // Once the first Cmd has run, the next read, the second Cmd's, finds the lease gone.
          async (operation) => {
            const before = appends;
            const result = await operation();
            if (armed && ran.length === 1 && appends === before) {
              armed = false;
              throw new LeaseLost("nobody");
            }
            return result;
          },
        ),
        cell,
      );
      const pair: Msg = { _tag: "pair" };
      const first = await failure(live.dispatch(pair, { id: "p" }));
      expect(rootCause(first)).toBeInstanceOf(LeaseLost);
      await live.idle();
      expect(ran).toEqual([1]);
      expect(live.state()).toEqual([10]);
      if (repeats) {
        await live.dispatch(pair, { id: "p" });
        await live.stop();
      } else {
        await live.stop();
        const next = await boot(open(inner), cell);
        await next.idle();
        await next.stop();
      }
      expect(ran).toEqual([1, 2]);
      expect(await logState(machine, open(inner))).toEqual([10, 20]);
      expect(logLedger(await open(inner).readLog()).surviving()).toEqual([]);
    }
  });

  it("a Cmd a cell was already handed is not handed out again, whether it left it owed or failed", async () => {
    const ran: number[] = [];
    let armed = true;
    let appends = 0;
    const inner = memoryJournal({ fenced: true });
    const live = await boot(
      open(
        {
          ...inner,
          appendFenced: (...args) => {
            appends += 1;
            return inner.appendFenced(...args);
          },
        },
        async (operation) => {
          const before = appends;
          const result = await operation();
          if (armed && ran.length === 1 && appends === before) {
            armed = false;
            throw new LeaseLost("nobody");
          }
          return result;
        },
      ),
      async (cmd) => {
        ran.push(cmd.n);
        if (cmd.n === 1) return owed();
        throw new Error("the cell failed");
      },
    );
    const again = () => failure(live.dispatch({ _tag: "pair" }, { id: "p" }));
    expect(rootCause(await again())).toBeInstanceOf(LeaseLost);
    for (let i = 0; i < 2; i++) expect(await again()).toBeUndefined();
    expect(ran).toEqual([1, 2]);
    expect(logLedger(await open(inner).readLog()).surviving()).toHaveLength(2);
    await live.stop();
  });

  it("a caller's repeated id is shared by the owner and refused to a stale one", async () => {
    const { journal, calls } = counted(memoryJournal({ fenced: true }));
    const held = lease();
    const live = await boot(open(journal, held.guard), async () => 9);
    await live.dispatch(step(1), { id: "one" });
    const after = calls.n;
    await live.dispatch(step(1), { id: "one" });
    expect(live.state()).toEqual([1]);
    held.at.owner = "B";
    expect(
      rootCause(await failure(live.dispatch(step(1), { id: "one" }))),
    ).toBeInstanceOf(LeaseLost);
    expect(calls.n).toBe(after);
    await failure(live.stop());
  });

  it("fresh reads beside a running machine never enter a non-reentrant guard twice", async () => {
    const journal = memoryJournal({ fenced: true });
    const store = open(journal, lease().guard);
    const errors: unknown[] = [];
    const live = await boot(
      store,
      async (cmd, { save }) => {
        // From inside a cell, while its own dispatch is still open.
        const reading = [logState(machine, store), store.readLog()];
        await save(step(cmd.n), 1);
        await Promise.all([...reading, logState(machine, store)]);
        return cmd.n * 10;
      },
      (error) => errors.push(error),
    );
    await Promise.all(
      [1, 2, 3].flatMap((n) => [
        live.dispatch(go(n), { id: String(n) }),
        logState(machine, store),
      ]),
    );
    await live.stop();
    expect(errors).toEqual([]);
    expect([...live.state()].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 10, 20, 30,
    ]);
  });

  it("owed work, answers and confirmations match the unguarded store across a checkpoint and a restart", async () => {
    const story = async (guard?: LogGuard) => {
      const journal = memoryJournal({ fenced: true });
      const handed: (readonly [string, number])[] = [];
      const start = (name: string) =>
        boot(open(journal, guard, 2), async (cmd) => {
          handed.push([name, cmd.n]);
          return cmd.n === 2 ? owed() : cmd.n * 10;
        });
      const outstanding = async () =>
        logLedger(await open(journal).readLog()).surviving();
      const first = await start("first");
      for (const n of [1, 2, 3]) await first.dispatch(go(n), { id: String(n) });
      await first.stop();
      const between = await outstanding();
      const second = await start("second");
      const [left] = await outstanding();
      if (left === undefined) throw new Error("nothing is owed");
      await second.dispatch(work.ok(left.effect, 20, 0), {
        answerTo: left.id,
      });
      await second.dispatch(go(4), { id: "4" });
      await second.stop();
      const log = await open(journal).readLog();
      return {
        handed,
        between,
        after: await outstanding(),
        state: second.state(),
        checkpoints: log.checkpoints,
        records: JSON.parse(
          JSON.stringify(log.records, (key, value) =>
            key === "at" ? 0 : value,
          ),
        ) as { record: { _tag: string } }[],
      };
    };
    const direct = await story();
    expect(direct.between).toHaveLength(1);
    expect(direct.after).toEqual([]);
    expect(direct.state).toEqual([10, 30, 20, 40]);
    expect(direct.checkpoints?.length).toBeGreaterThan(0);
    expect(
      direct.records.some(({ record }) => record._tag === "confirmed"),
    ).toBe(true);
    expect(await story(lease().guard)).toEqual(direct);
  });

  /** The reply to input `lost`'s own append is lost after the append landed. */
  const losing = (inner: FencedJournal, lost: number): FencedJournal => ({
    ...inner,
    appendFenced: async (stream, records, expected) => {
      const answer = await inner.appendFenced(stream, records, expected);
      return records.some((record) =>
        record.includes(`"id":"[\\"caller\\",\\"input-${lost}\\"]"`),
      )
        ? {
            _tag: "journal_io",
            operation: "append",
            message: "reply lost",
            uncertain: true,
          }
        : answer;
    },
  });
  const retry: LogGuard = (operation) => operation().catch(operation);
  const stores: Record<string, (journal: FencedJournal) => Store> = {
    "a guard that retries": (journal) => open(journal, retry),
    "a custom store with no view": (journal) => {
      const base = open(journal);
      return {
        ...withoutView(base),
        appendMessage: (m) => retry(() => base.appendMessage(m)),
      };
    },
  };
  for (const [kind, make] of Object.entries(stores))
    it.each([
      1, 2, 3,
    ])(`${kind}: input %i's lost reply applies it once, and the inputs after it succeed`, async (lost) => {
      const journal = memoryJournal({ fenced: true });
      const ran: number[] = [];
      const errors: unknown[] = [];
      const live = await boot(
        make(losing(journal, lost)),
        async (cmd) => {
          ran.push(cmd.n);
          return cmd.n * 10;
        },
        (error) => errors.push(error),
      );
      for (const n of [1, 2, 3, 4])
        await live.dispatch(go(n), { id: `input-${n}` });
      await live.stop();
      expect(errors).toEqual([]);
      expect(ran).toEqual([1, 2, 3, 4]);
      expect(live.state()).toEqual([10, 20, 30, 40]);
      expect(
        (await messages(journal)).filter(({ _tag }) => _tag === "go"),
      ).toEqual([1, 2, 3, 4].map(go));
    });
});

it("an answer sent by position is never sent again at the next position", async () => {
  const journal = memoryJournal({ fenced: true });
  const held = lease();
  let restarted = false;
  const start = () =>
    runPromise(machine, {
      store: open(journal, held.guard),
      onError: () => {},
      interpret: {
        work: recoverPromise(async (_cmd, { ok }, dispatch) => {
          if (restarted) held.at.owner = "nobody";
          const first = await failure(Promise.resolve(dispatch?.(step(1))));
          held.at.owner = "A";
          if (first !== undefined)
            await failure(Promise.resolve(dispatch?.(step(1))));
          await dispatch?.(step(2));
          if (!restarted) throw new Error("the activation ended here");
          return ok(9);
        }, REPEAT),
      },
    }).ready;
  const before = await start();
  await failure(before.dispatch(go(1)));
  await failure(before.stop());
  const kept = await messages(journal);
  restarted = true;
  const after = await start();
  await failure(after.idle());
  // The refusal ended this delivery, not the run.
  await after.dispatch(step(3));
  await failure(after.stop());
  expect(await messages(journal)).toEqual([...kept, step(3)]);
  expect(logLedger(await open(journal).readLog()).surviving()).toHaveLength(1);
});

/**
 * Work whose refused read left it owed, over a def that says when the State still asks for it.
 * A repeat offers it as a wake does: from what the log keeps, and the State the run holds now.
 */
describe.each(
  (["promise", "effect"] as const).flatMap((engine) =>
    (["whole", "compact"] as const).flatMap((form) =>
      [1, 100].map((every) => ({ engine, form, every })),
    ),
  ),
)("$engine engine, a loggedCmd kept $form, a checkpoint every $every", ({
  engine,
  form,
  every,
}) => {
  type Held = { readonly current: number; readonly text: string };
  const job = CoreCmd.define("job", {
    input: z.object({ n: z.number(), text: z.string().nullable() }),
    ok: z.number(),
    err: [],
    loggedCmd: {
      keep: (cmd) => (form === "whole" ? cmd : { ...cmd, text: null }),
      restore: (kept, state) => {
        const { current, text } = state as Held;
        // Job 10 n + 1 is the second one an input asks for.
        if (Math.floor(kept.n / 10) !== current) return null;
        return form === "whole" ? kept : { ...kept, text };
      },
    },
  });
  type Job = ReturnType<typeof job>;
  type In =
    | { readonly _tag: "ask"; readonly n: number; readonly jobs?: number }
    | { readonly _tag: "edit"; readonly text: string }
    | { readonly _tag: "cancel" };
  const jobs = defineMachine({
    types: { model: {} as Held, msg: {} as In },
    cmds: [job],
    init: (loaded) => [loaded ?? { current: 0, text: "" }, []],
    update: {
      ask: (_s, m) => {
        const next = { current: m.n, text: `ask ${m.n}` };
        return [
          next,
          Array.from({ length: m.jobs ?? 1 }, (_, i) =>
            job({ n: m.n * 10 + i, text: next.text }),
          ),
        ];
      },
      edit: (s, m) => [{ ...s, text: m.text }, []],
      cancel: (s) => [{ ...s, current: 0 }, []],
      job_ok: (s) => [s, []],
      job_err: (s) => [s, []],
    },
  });
  const ask = (n: number, count = 1): In => ({ _tag: "ask", n, jobs: count });
  const cancel: In = { _tag: "cancel" };

  /**
   * `custom` is a store without a guard or a view, as a host writes one: the engine reads the
   * whole log to learn what is owed, and the read that fails is the journal's.
   */
  const story = (custom = false) => {
    const journal = memoryJournal({ fenced: true });
    const ran: (readonly [number, string | null])[] = [];
    // Refuse a read once: how many jobs have run by then, and how many reads to let by first.
    const refuse: { ran: number; skip: number }[] = [];
    let appends = 0;
    let committed = false;
    const refusesNow = () => {
      const next = refuse[0];
      if (!committed || next?.ran !== ran.length) return false;
      if (next.skip-- > 0) return false;
      refuse.shift();
      return true;
    };
    // Fail the next append that carries this kind of record: written with its reply lost, or not.
    const lose: { kind: "applied" | "message"; uncertain: boolean }[] = [];
    const watched: FencedJournal = {
      ...journal,
      read: async (...args) => {
        if (custom && refusesNow()) throw new LeaseLost("nobody");
        return journal.read(...args);
      },
      appendFenced: async (stream, records, expected) => {
        appends += 1;
        committed ||= records[0].includes('"_tag":"applied"');
        const lost = lose[0];
        if (lost && records[0].includes(`"_tag":"${lost.kind}"`)) {
          lose.shift();
          if (lost.uncertain)
            await journal.appendFenced(stream, records, expected);
          return writeLost(lost.uncertain);
        }
        return journal.appendFenced(stream, records, expected);
      },
    };
    const guard: LogGuard = async (operation) => {
      const before = appends;
      const result = await operation();
      if (appends === before && refusesNow()) throw new LeaseLost("nobody");
      return result;
    };
    const options = {
      state: z.object({ current: z.number(), text: z.string() }),
      message: tagged<In | Settled<typeof job>>(),
      command: tagged<Job>(),
      snapshotEvery: every,
      fenced: true as const,
    };
    /** What job 11 waits for before it answers, if anything. */
    let held: Promise<void> | undefined;
    const hold = (until: Promise<void>) => {
      held = until;
    };
    /** The jobs whose cell saves an answer of its own, which fails. */
    const saves = new Set<number>();
    const start = async () => {
      const store = custom
        ? (withoutView(eventSourcedStore(watched, options)) as LoggedStore<
            Held,
            In | Settled<typeof job>,
            Job
          >)
        : eventSourcedStore(watched, { ...options, guard });
      const cell = async (cmd: Job, save: () => Promise<void>) => {
        ran.push([cmd.n, cmd.text]);
        // A cell that carries on when a message append fails under its own save.
        if (saves.has(cmd.n)) {
          lose.push({ kind: "message", uncertain: false });
          await save().catch(() => {});
        }
        if (cmd.n === 11) await held;
        return cmd.n;
      };
      const part: In = { _tag: "edit", text: "saved" };
      if (engine === "promise") {
        const live = await runPromise(jobs, {
          store,
          onError: () => {},
          disposeTimeoutMs: 20,
          interpret: {
            job: recoverPromise(
              async (cmd, { ok }, dispatch) =>
                ok(await cell(cmd, async () => dispatch?.(part, 1))),
              REPEAT,
            ),
          },
        }).ready;
        return {
          dispatch: (msg: In, id: string) => live.dispatch(msg, { id }),
          idle: () => live.idle(),
          stop: () => live.stop(),
        };
      }
      const scope = Scope.makeUnsafe();
      const booting = await Effect.runPromise(
        runEffect(jobs, {
          store,
          onError: () => {},
          disposeTimeoutMs: 20,
          interpret: {
            job: recover(
              (cmd: Job, ctx: unknown) =>
                Effect.promise(() =>
                  cell(cmd, async () => {
                    const answers = Cmd.answers<In>(ctx);
                    if (answers) await Effect.runPromise(answers.save(part, 1));
                  }),
                ),
              REPEAT,
            ),
          },
        }).pipe(Scope.provide(scope)),
      );
      const live = await Effect.runPromise(booting.ready);
      return {
        dispatch: (msg: In, id: string) =>
          Effect.runPromise(live.dispatch(msg, { id })),
        idle: () => Effect.runPromise(live.idle()),
        stop: async () => {
          await Effect.runPromise(live.stop());
          await Effect.runPromise(Scope.close(scope, Exit.void));
        },
      };
    };
    const owing = async () =>
      logLedger(await eventSourcedStore(journal, options).readLog())
        .surviving()
        .map(({ effect }) => effect.n);
    const refused = async (promise: Promise<unknown>) =>
      expect(rootCause(await failure(promise))).toBeInstanceOf(LeaseLost);
    return { ran, refuse, lose, saves, hold, start, owing, refused };
  };

  for (const cancelled of [false, true])
    for (const by of ["a repeat", "a wake"] as const)
      it(`${cancelled ? "cancelled" : "active"} work is ${cancelled ? "confirmed and never run" : "run once"} by ${by}`, async () => {
        const { ran, refuse, start, owing, refused } = story();
        let live = await start();
        refuse.push({ ran: 0, skip: 0 });
        await refused(live.dispatch(ask(1), "one"));
        expect([ran, await owing()]).toEqual([[], [10]]);
        if (cancelled) await live.dispatch(cancel, "two");
        if (by === "a wake") {
          await live.stop();
          live = await start();
          await live.idle();
          // The repeat's own Msg is never what runs: the log's is.
        } else await live.dispatch(ask(5), "one");
        expect(ran).toEqual(cancelled ? [] : [[10, "ask 1"]]);
        expect(await owing()).toEqual([]);
        await live.dispatch(ask(1), "one");
        expect(ran).toHaveLength(cancelled ? 0 : 1);
        await live.stop();
      });

  it("a second refusal keeps what is left, and never what has started", async () => {
    for (const cancelled of [false, true]) {
      const { ran, refuse, start, owing, refused } = story();
      const live = await start();
      refuse.push({ ran: 1, skip: 0 });
      await refused(live.dispatch(ask(1, 3), "one"));
      await live.idle();
      expect([ran, await owing()]).toEqual([[[10, "ask 1"]], [11, 12]]);
      // The repeat's own check passes, and the read before its handout is refused again.
      refuse.push({ ran: 1, skip: 1 });
      await refused(live.dispatch(ask(1, 3), "one"));
      expect([ran.length, await owing(), refuse]).toEqual([1, [11, 12], []]);
      if (cancelled) await live.dispatch(cancel, "two");
      await live.dispatch(ask(1, 3), "one");
      expect(ran.map(([n]) => n)).toEqual(cancelled ? [10] : [10, 11, 12]);
      expect(await owing()).toEqual([]);
      await live.stop();
    }
  });

  it("work a later input asks for runs beside it, and the older work is offered from the State now", async () => {
    const { ran, refuse, start, owing, refused } = story();
    const live = await start();
    refuse.push({ ran: 0, skip: 0 });
    await refused(live.dispatch(ask(1), "one"));
    await live.dispatch(ask(2), "two");
    expect([ran, await owing()]).toEqual([[[20, "ask 2"]], [10]]);
    await live.dispatch(ask(1), "one");
    expect([ran, await owing()]).toEqual([[[20, "ask 2"]], []]);

    refuse.push({ ran: 1, skip: 0 });
    await refused(live.dispatch(ask(3), "three"));
    await live.dispatch({ _tag: "edit", text: "edited" }, "four");
    await live.dispatch(ask(3), "three");
    expect(ran.slice(1)).toEqual([[30, form === "whole" ? "ask 3" : "edited"]]);
    expect(await owing()).toEqual([]);
    await live.stop();
  });

  describe.each([
    { store: "a guarded store", custom: false },
    { store: "a custom store with no view", custom: true },
  ])("a repeat queued before a write fails, on $store", ({ custom }) => {
    const edit: In = { _tag: "edit", text: "edited" };
    const lost = [
      { reply: "never landed", uncertain: false },
      { reply: "landed and its reply was lost", uncertain: true },
    ];
    for (const { reply, uncertain } of lost)
      for (const cancelled of [true, false])
        it(`fails with that write's error when the ${cancelled ? "cancel" : "edit"} ${reply}, and the next wake settles the work`, async () => {
          const { ran, refuse, lose, start, owing, refused } = story(custom);
          let live = await start();
          refuse.push({ ran: 0, skip: 0 });
          await refused(live.dispatch(ask(1), "one"));
          lose.push({ kind: "applied", uncertain });
          const ends = await Promise.allSettled([
            live.dispatch(cancelled ? cancel : edit, "two"),
            live.dispatch(ask(1), "one"),
          ]);
          for (const end of ends)
            expect(end.status === "rejected" && rootCause(end.reason)).toEqual(
              writeLost(uncertain),
            );
          expect([ran, await owing(), lose]).toEqual([[], [10], []]);

          await live.stop().catch(() => {});
          live = await start();
          await live.idle();
          expect(ran).toHaveLength(cancelled ? 0 : 1);
          expect(await owing()).toEqual([]);
          // At a checkpoint every step, "one" has left the log's repeat window by now.
          if (every > 1) await live.dispatch(ask(1), "one");
          expect(ran).toHaveLength(cancelled ? 0 : 1);
          await live.stop();
        });

    for (const cancelled of [true, false])
      it(`${cancelled ? "confirms cancelled" : "runs active"} work when nothing fails`, async () => {
        const { ran, refuse, start, owing, refused } = story(custom);
        const live = await start();
        refuse.push({ ran: 0, skip: 0 });
        await refused(live.dispatch(ask(1), "one"));
        await Promise.all([
          live.dispatch(cancelled ? cancel : edit, "two"),
          live.dispatch(ask(1), "one"),
          live.dispatch(ask(1), "one"),
        ]);
        expect(ran).toHaveLength(cancelled ? 0 : 1);
        expect(await owing()).toEqual([]);
        await live.stop();
      });

    it("fails when a write is lost partway through, before a job it still had to start", async () => {
      const { ran, refuse, lose, saves, start, owing, refused } = story(custom);
      let live = await start();
      refuse.push({ ran: 0, skip: 0 });
      await refused(live.dispatch(ask(1, 3), "one"));
      saves.add(11);
      const repeat = await failure(live.dispatch(ask(1, 3), "one"));
      expect(rootCause(repeat)).toEqual(writeLost(false));
      expect([ran.map(([n]) => n), lose]).toEqual([[10, 11], []]);
      await live.stop().catch(() => {});
      saves.clear();
      live = await start();
      await live.idle();
      expect(ran.map(([n]) => n).filter((n) => n === 12)).toEqual([12]);
      expect(await owing()).toEqual([]);
      await live.stop();
    });

    for (const failed of [false, true])
      it(`cut short by stop(), ${failed ? "fails with the write that failed before" : "ends as before when no write failed"}`, async () => {
        const { ran, refuse, saves, hold, start, owing, refused } =
          story(custom);
        const live = await start();
        refuse.push({ ran: 0, skip: 0 });
        await refused(live.dispatch(ask(1, 3), "one"));
        if (failed) saves.add(11);
        let release = () => {};
        hold(
          new Promise((resolve) => {
            release = resolve;
          }),
        );
        const repeat = failure(live.dispatch(ask(1, 3), "one"));
        await vi.waitFor(() => expect(ran).toHaveLength(2));
        await live.stop().catch(() => {});
        release();
        expect(rootCause(await repeat)).toEqual(
          failed ? writeLost(false) : undefined,
        );
        // Effect interrupts the stuck cell and drains the rest; Promise gives up on the step.
        expect(ran).toHaveLength(!failed && engine === "effect" ? 3 : 2);
        expect(await owing()).toContain(failed ? 12 : 11);
      });
  });
});
