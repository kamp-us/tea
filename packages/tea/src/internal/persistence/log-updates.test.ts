/**
 * The user's job: read a stored run's history and see, for every step, the Msg, the State after it
 * and the Cmds that step started, without waking the run and without matching Msgs by identity.
 * The run is 250 ticks and the answers to the work they asked for, over two boots and a checkpoint
 * every 100 steps; the same `tick` Msg, equal by content, starts a different Cmd each third time.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Cmd,
  defineMachine,
  logBirth,
  logStepCount,
  logSteps,
  logUpdates,
} from "../../index";
import { memoryJournal } from "../../mem";
import { eventSourcedStore, type LogGuard } from "../../persistence/index";
import { recover, run } from "../../promise";
import type { Journal } from "../journal";
import { durableWindow } from "./durable-log/format";
import { createLogStore } from "./log-store";

// `work` answers a constant.
const REPEAT = { _tag: "repeat" } as const;

const work = Cmd.define("work", {
  input: z.object({ n: z.number() }),
  ok: z.string(),
  err: [],
});
const logKey = JSON.stringify(["default", "log"]);
const workCmd = z.object({ _tag: z.literal(work.cmdType), n: z.number() });
const state = z.object({ count: z.number(), answered: z.number() });
type State = z.infer<typeof state>;
const options = {
  state,
  message: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("tick") }),
    z.object({
      _tag: z.literal(work.okType),
      cmd: workCmd,
      value: z.string(),
      at: z.number(),
    }),
    z.object({
      _tag: z.literal(work.errType),
      cmd: workCmd,
      error: z.object({
        _tag: z.literal("malformed_result"),
        issues: z.array(z.object({ path: z.string(), message: z.string() })),
      }),
      at: z.number(),
    }),
  ]),
  command: workCmd,
};

/** Every third `tick` asks for work numbered by its count; an answer asks for nothing. */
const machine = (asks: boolean) =>
  defineMachine({
    types: { model: {} as State, msg: {} as { readonly _tag: "tick" } },
    cmds: [work],
    init: (loaded) => [loaded ?? { count: 0, answered: 0 }, []],
    update: {
      tick: (s) => {
        const count = s.count + 1;
        return [
          { ...s, count },
          asks && count % 3 === 0 ? [work({ n: count })] : [],
        ];
      },
      work_ok: (s) => [{ ...s, answered: s.answered + 1 }, []],
      work_err: (s) => [s, []],
    },
  });

describe("logUpdates: each step's Cmds", () => {
  it("gives every step the Cmds the log recorded for it, across a restart and checkpoints", async () => {
    const journal = memoryJournal();
    const handed: number[] = [];
    const boot = () =>
      run(machine(true), {
        store: eventSourcedStore(journal, options),
        interpret: {
          work: recover(async (cmd, { ok }) => {
            handed.push(cmd.n);
            return ok("done");
          }, REPEAT),
        },
        onError: (error) => {
          throw error;
        },
      }).ready;

    const first = await boot();
    for (let at = 0; at < 120; at++) await first.dispatch({ _tag: "tick" });
    await first.stop();
    const second = await boot();
    for (let at = 120; at < 250; at++) await second.dispatch({ _tag: "tick" });
    await second.stop();

    const log = await eventSourcedStore(journal, options).readLog();
    // 250 ticks, and an answer to each of the 83 works they asked for.
    expect(log.snapshot).not.toBeNull();
    const rows = logUpdates(machine(true), log);
    expect(rows).toHaveLength(250 + 83);
    expect(rows.map(({ seq }) => seq)).toEqual(
      Array.from({ length: rows.length }, (_, i) => i + 1),
    );

    // A tick whose count is a multiple of three started exactly one work, numbered by it; every
    // other step, answers included, started nothing.
    for (const { event, state: after, cmds } of rows)
      expect(cmds).toEqual(
        event._tag === "tick" && after.count % 3 === 0
          ? [work({ n: after.count })]
          : [],
      );
    const started = rows.flatMap(({ cmds }) => cmds.map(({ n }) => n));
    expect(started).toHaveLength(83);
    expect(new Set(started).size).toBe(83);
    // They are the Cmds the run handed to its handler, in order, across the restart.
    expect(started).toEqual(handed);

    // A range keeps the Cmds of the rows it keeps.
    const middle = logUpdates(machine(true), log, { fromSeq: 100, toSeq: 140 });
    expect(middle).toEqual(rows.slice(99, 140));
    expect(middle.some(({ cmds }) => cmds.length > 0)).toBe(true);
  });

  it("shows what the run asked for, not what today's update asks for", async () => {
    const journal = memoryJournal();
    const rt = await run(machine(true), {
      store: eventSourcedStore(journal, options),
      interpret: { work: recover(async (_cmd, { ok }) => ok("done"), REPEAT) },
      onError: (error) => {
        throw error;
      },
    }).ready;
    for (let at = 0; at < 30; at++) await rt.dispatch({ _tag: "tick" });
    await rt.stop();

    // The machine deployed since no longer asks for work at all.
    const log = await eventSourcedStore(journal, options).readLog();
    const then = logUpdates(machine(true), log);
    const now = logUpdates(machine(false), log);
    expect(then.flatMap(({ cmds }) => cmds)).toHaveLength(10);
    expect(now.map(({ cmds }) => cmds)).toEqual(then.map(({ cmds }) => cmds));
    expect(now.map(({ state }) => state)).toEqual(
      then.map(({ state }) => state),
    );
  });
});

/** A journal that counts the entries each read hands back. */
function metered(inner: Journal) {
  const seen = { entries: 0, bytes: 0, reads: 0 };
  const journal: Journal = {
    ...(inner.ranged === undefined ? {} : { ranged: inner.ranged }),
    async read(stream, after, limit) {
      const result = await inner.read(stream, after, limit);
      if (result._tag === "read") {
        seen.reads += 1;
        seen.entries += result.entries.length;
        for (const { record } of result.entries)
          seen.bytes += new TextEncoder().encode(record).byteLength;
      }
      return result;
    },
    append: (stream, records) => inner.append(stream, records),
    close: () => inner.close(),
  };
  return { journal, seen };
}

async function written(ticks: number, snapshotEvery: number) {
  const inner = memoryJournal();
  const store = eventSourcedStore(inner, { ...options, snapshotEvery });
  const rt = await run(machine(true), {
    store,
    interpret: { work: recover(async (_cmd, { ok }) => ok("done"), REPEAT) },
    onError: (error) => {
      throw error;
    },
  }).ready;
  for (let at = 0; at < ticks; at++) await rt.dispatch({ _tag: "tick" });
  await rt.stop();
  return { inner, snapshotEvery };
}

const collected = async <T>(steps: AsyncIterable<T>) => {
  const all: T[] = [];
  for await (const step of steps) all.push(step);
  return all;
};

describe("logSteps: the same steps, read from a window of the journal", () => {
  it("gives any range the steps logUpdates gives it, across checkpoints", async () => {
    const { inner, snapshotEvery } = await written(100, 7);
    const whole = await eventSourcedStore(inner, {
      ...options,
      snapshotEvery,
    }).readLog();
    expect(whole.checkpoints?.length).toBeGreaterThan(5);
    const updates = logUpdates(machine(true), whole);
    expect(updates).toHaveLength(100 + 33);
    const store = eventSourcedStore(inner, { ...options, snapshotEvery });
    for (const range of [
      undefined,
      { fromSeq: 1, toSeq: 1 },
      { fromSeq: 50 },
      { fromSeq: 52, toSeq: 52 },
      { fromSeq: 60, toSeq: 90 },
      { toSeq: 20 },
      { fromSeq: updates.length },
      { fromSeq: 40, toSeq: 39 },
    ]) {
      const read = await collected(logSteps(machine(true), store, range));
      expect(
        read.map(({ messageBytes: _message, bytes: _bytes, ...step }) => step),
      ).toEqual(logUpdates(machine(true), whole, range));
      for (const step of read)
        expect(step.bytes).toBeGreaterThan(step.messageBytes);
    }
  });

  it.each([
    [0, 0],
    [-3, -1],
    [-3, 2],
    [0, 3],
    [undefined, 0],
    [undefined, 0.5],
    [undefined, 22.5],
    [21.5, 22.5],
    [22.2, 22.5],
    [22.5, 24],
    [Number.NaN, 5],
    [5, Number.NaN],
    [Number.NaN, Number.NaN],
    [Number.NaN, undefined],
    [undefined, Number.NaN],
    [9, 4],
    [4, 9],
    [130, 900],
    [900, undefined],
    [Number.NEGATIVE_INFINITY, 3],
    [Number.POSITIVE_INFINITY, undefined],
  ])("bounds %s to %s as logUpdates does, and reads nothing past them", async (fromSeq, toSeq) => {
    const { inner, snapshotEvery } = await written(100, 7);
    const { journal, seen } = metered(inner);
    const store = eventSourcedStore(journal, { ...options, snapshotEvery });
    const range = {
      ...(fromSeq === undefined ? {} : { fromSeq }),
      ...(toSeq === undefined ? {} : { toSeq }),
    };
    const expected = logUpdates(machine(true), await store.readLog(), range);
    seen.reads = 0;
    const read = await collected(logSteps(machine(true), store, range));
    expect(
      read.map(({ messageBytes: _message, bytes: _bytes, ...step }) => step),
    ).toEqual(expected);
    // Nothing for an empty range; from the birth, the head and the pages up to the last step.
    if (toSeq !== undefined && !(toSeq >= 1)) expect(seen.reads).toBe(0);
    if (fromSeq === undefined && toSeq === 22.5) {
      const whole = seen.reads;
      seen.reads = 0;
      await collected(logSteps(machine(true), store, { toSeq: 22 }));
      expect(whole).toBe(seen.reads);
    }
  });

  it("counts the bytes the journal holds for a step: its message and the commit that applied it", async () => {
    const { inner, snapshotEvery } = await written(60, 7);
    const frames = new Map<string, { message: number; applied: number }>();
    const stored = await inner.read(logKey, 0);
    if (stored._tag !== "read") throw new Error("unreadable");
    const sizeOf = (record: string) =>
      new TextEncoder().encode(record).byteLength;
    for (const { record } of stored.entries) {
      const frame = JSON.parse(record) as {
        record: { _tag: string; id?: string; sourceId?: string };
      };
      const id = frame.record.id ?? frame.record.sourceId;
      if (id === undefined) continue;
      const entry = frames.get(id) ?? { message: 0, applied: 0 };
      if (frame.record._tag === "message") entry.message = sizeOf(record);
      if (frame.record._tag === "applied") entry.applied = sizeOf(record);
      frames.set(id, entry);
    }
    const store = eventSourcedStore(inner, { ...options, snapshotEvery });
    const read = await collected(logSteps(machine(true), store));
    const held = [...frames.values()].filter(({ applied }) => applied > 0);
    expect(
      read.map(({ messageBytes, bytes }) => [messageBytes, bytes]),
    ).toEqual(held.map(({ message, applied }) => [message, message + applied]));
    const checkpointed = read.filter(
      ({ bytes, messageBytes }) => bytes - messageBytes > 400,
    );
    expect(checkpointed.length).toBeGreaterThan(0);
  });

  it("reads the same entries from a log of any length", async () => {
    const cost = async (ticks: number) => {
      const { inner, snapshotEvery } = await written(ticks, 10);
      const { journal, seen } = metered(inner);
      const store = eventSourcedStore(journal, { ...options, snapshotEvery });
      const total = await logStepCount(store);
      seen.entries = 0;
      seen.bytes = 0;
      const tail = await collected(
        logSteps(machine(true), store, { fromSeq: total - 4, toSeq: total }),
      );
      expect(tail.map(({ seq }) => seq)).toEqual([
        total - 4,
        total - 3,
        total - 2,
        total - 1,
        total,
      ]);
      return { entries: seen.entries };
    };
    const short = await cost(100);
    const long = await cost(400);
    expect(long.entries).toBe(short.entries);
    expect(long.entries).toBeLessThan(60);
  });

  it("reads a step far from the head without reading the log", async () => {
    const { inner, snapshotEvery } = await written(400, 10);
    const { journal, seen } = metered(inner);
    const store = eventSourcedStore(journal, { ...options, snapshotEvery });
    const read = await collected(
      logSteps(machine(true), store, { fromSeq: 205, toSeq: 207 }),
    );
    expect(read.map(({ seq }) => seq)).toEqual([205, 206, 207]);
    const all = await inner.read(logKey, 0);
    const length = all._tag === "read" ? all.entries.length : 0;
    expect(length).toBeGreaterThan(900);
    expect(seen.entries).toBeLessThan(length / 4);
  });

  it("reads the first steps without walking the checkpoints that follow them", async () => {
    const cost = async (ticks: number) => {
      const { inner, snapshotEvery } = await written(ticks, 10);
      const { journal, seen } = metered(inner);
      const store = eventSourcedStore(journal, { ...options, snapshotEvery });
      const head = await collected(
        logSteps(machine(true), store, { fromSeq: 1, toSeq: 3 }),
      );
      expect(head.map(({ seq }) => seq)).toEqual([1, 2, 3]);
      return seen.entries;
    };
    expect(await cost(400)).toBe(await cost(100));
  });

  it("walks the checkpoints to a step once, however many reads start there", async () => {
    const { inner, snapshotEvery } = await written(400, 10);
    const { journal, seen } = metered(inner);
    const store = eventSourcedStore(journal, { ...options, snapshotEvery });
    const readAt = async () => {
      seen.entries = 0;
      const read = await collected(
        logSteps(machine(true), store, { fromSeq: 105, toSeq: 106 }),
      );
      expect(read.map(({ seq }) => seq)).toEqual([105, 106]);
      return seen.entries;
    };
    const first = await readAt();
    const second = await readAt();
    expect(second).toBeLessThan(first / 2);
  });

  it("counts steps without folding them, and reads nothing from an empty log", async () => {
    const { inner, snapshotEvery } = await written(100, 7);
    const store = eventSourcedStore(inner, { ...options, snapshotEvery });
    expect(await logStepCount(store)).toBe(133);
    const empty = eventSourcedStore(memoryJournal(), options);
    expect(await logStepCount(empty)).toBe(0);
    expect(await collected(logSteps(machine(true), empty))).toEqual([]);
  });

  it("reads the birth alone: its State, its provenance and the bytes its frame holds", async () => {
    const { inner, snapshotEvery } = await written(40, 7);
    const { journal, seen } = metered(inner);
    const store = eventSourcedStore(journal, { ...options, snapshotEvery });
    const born = await logBirth(store);
    expect(born?.state).toEqual({ count: 0, answered: 0 });
    expect(born?.provenance).toBeUndefined();
    const first = await inner.read(logKey, 0, 1);
    if (first._tag !== "read") throw new Error("unreadable");
    expect(born?.bytes).toBe(
      new TextEncoder().encode(first.entries[0]?.record ?? "").byteLength,
    );
    expect(seen.entries).toBe(1);
    expect(
      await logBirth(eventSourcedStore(memoryJournal(), options)),
    ).toBeNull();
  });

  it("refuses a store that does not read a window", async () => {
    const { inner, snapshotEvery } = await written(5, 7);
    const { [durableWindow]: _window, ...plain } = createLogStore(inner, {
      ...options,
      snapshotEvery,
    }).store;
    await expect(collected(logSteps(machine(true), plain))).rejects.toThrow(
      "eventSourcedStore",
    );
  });
});

/**
 * The user's job: keep reading a trace after a release changed what a State may be. The full
 * fold skips a checkpoint whose State today's schema rejects and replays across it (ADR 0049),
 * so `logSteps` must give the same steps, and still refuse a log that is damaged.
 */
describe("logSteps: a checkpoint whose State the schema no longer accepts", () => {
  type Counted = { readonly n: number; readonly version: string };
  const counting = (versionAt: (n: number) => string) =>
    defineMachine({
      types: {
        model: {} as Counted,
        msg: {} as { readonly _tag: "increment" },
      },
      init: (loaded) => [loaded ?? { n: 0, version: "new" }, []],
      update: {
        increment: (s) => [{ n: s.n + 1, version: versionAt(s.n + 1) }, []],
      },
    });
  const today = counting(() => "new");
  const anyVersion = z.object({ n: z.number(), version: z.string() });
  const newOnly = z.object({ n: z.number(), version: z.literal("new") });
  const open = (
    journal: Journal,
    state: z.ZodType<Counted> = newOnly,
    guard?: LogGuard,
  ) =>
    eventSourcedStore(journal, {
      state,
      message: z.object({ _tag: z.literal("increment") }),
      command: z.never(),
      snapshotEvery: 100,
      ...(guard === undefined ? {} : { guard }),
    });
  /** 400 steps, whose checkpoint at step 200 holds the version only the older release wrote. */
  const older = async () => {
    const journal = memoryJournal();
    const rt = await run(
      counting((n) => (n === 200 ? "old" : "new")),
      { store: open(journal, anyVersion) },
    ).ready;
    for (let n = 0; n < 400; n++) await rt.dispatch({ _tag: "increment" });
    await rt.stop();
    return journal;
  };
  /** Frame 401 is the commit of step 200, which carries the checkpoint. */
  const damaged = (
    inner: Journal,
    damage: (frame: Record<string, unknown>) => unknown,
  ): Journal => ({
    ...inner,
    read: async (...args) => {
      const result = await inner.read(...args);
      return result._tag !== "read"
        ? result
        : {
            ...result,
            entries: result.entries.map(({ seq, record }) => ({
              seq,
              record:
                seq === 401
                  ? JSON.stringify(damage(JSON.parse(record)))
                  : record,
            })),
          };
    },
  });
  const bare = (
    steps: readonly { readonly messageBytes: number; readonly bytes: number }[],
  ) => steps.map(({ messageBytes: _message, bytes: _bytes, ...step }) => step);
  const ranges = [
    { fromSeq: 190, toSeq: 210 },
    { fromSeq: 205, toSeq: 225 },
    { fromSeq: 200, toSeq: 200 },
    { fromSeq: 201, toSeq: 201 },
    { fromSeq: 301, toSeq: 321 },
    { fromSeq: 1, toSeq: 400 },
  ];

  it.each(
    ranges,
  )("gives $fromSeq to $toSeq as the full fold does", async (range) => {
    const { journal, seen } = metered(await older());
    const store = open(journal);
    const whole = await store.readLog();
    expect(logUpdates(today, whole).map(({ state }) => state)).toEqual(
      Array.from({ length: 400 }, (_, i) => ({ n: i + 1, version: "new" })),
    );
    seen.reads = 0;
    seen.entries = 0;
    const steps = await collected(logSteps(today, store, range));
    expect(steps).toHaveLength(range.toSeq - range.fromSeq + 1);
    expect(bare(steps)).toEqual(logUpdates(today, whole, range));
    // Never more than a page of four frames at once, wherever the read had to start.
    expect(seen.entries).toBeLessThanOrEqual(4 * seen.reads);
    // From step 100's checkpoint at the earliest, never from the birth.
    if (range.fromSeq === 205) expect(seen.entries).toBeLessThan(270);
  });

  it("starts at the birth when no checkpoint can be used", async () => {
    const noCheckpoint = newOnly.refine(({ n }) => n === 0);
    const store = open(await older(), noCheckpoint);
    const range = { fromSeq: 205, toSeq: 225 };
    expect(bare(await collected(logSteps(today, store, range)))).toEqual(
      logUpdates(today, await store.readLog(), range),
    );
  });

  it.each([
    [
      "checkpoint metadata",
      (f: object) => ({ ...f, snapshot: { protocol: 9 } }),
    ],
    ["record", (f: object) => ({ ...f, record: { _tag: "applied" } })],
    ["position", (f: object) => ({ ...f, seq: 7 })],
  ])("still refuses a damaged %s, as the full read does", async (_name, damage) => {
    const store = open(damaged(await older(), damage));
    await expect(store.readLog()).rejects.toThrow();
    for (const range of ranges.slice(0, 2))
      await expect(collected(logSteps(today, store, range))).rejects.toThrow(
        "frame 401",
      );
  });

  /** An older release decorated some States, and today's strict schema knows no decoration. */
  type Decorated = Counted & { readonly decoration?: string };
  const strict = z.strictObject({ n: z.number(), version: z.string() });
  const decoratedAt = async (steps: readonly number[]) => {
    const journal = memoryJournal();
    const rt = await run(
      defineMachine({
        types: {
          model: {} as Decorated,
          msg: {} as { readonly _tag: "increment" },
        },
        init: (loaded) => [loaded ?? { n: 0, version: "new" }, []],
        update: {
          increment: (s) => {
            const n = s.n + 1;
            const decoration = steps.includes(n) ? { decoration: "old" } : {};
            return [{ n, version: "new", ...decoration }, []];
          },
        },
      }),
      {
        store: open(
          journal,
          strict.extend({ decoration: z.string().optional() }),
        ),
      },
    ).ready;
    for (let n = 0; n < 400; n++) await rt.dispatch({ _tag: "increment" });
    await rt.stop();
    return journal;
  };

  describe.each([
    { obsolete: [], from205: 201 },
    { obsolete: [200], from205: 101 },
    { obsolete: [100, 200], from205: 1 },
    { obsolete: [100, 200, 300, 400], from205: 1 },
  ])("obsolete checkpoints at steps $obsolete", ({ obsolete, from205 }) => {
    it.each([
      { fromSeq: 95, toSeq: 115 },
      { fromSeq: 190, toSeq: 210 },
      { fromSeq: 205, toSeq: 225 },
      { fromSeq: 301, toSeq: 321 },
      { fromSeq: 395, toSeq: 400 },
    ])("gives $fromSeq to $toSeq as the full fold does", async (range) => {
      const { journal, seen } = metered(await decoratedAt(obsolete));
      const store = open(journal, strict);
      const whole = await store.readLog();
      expect(whole.checkpoints).toHaveLength(4 - obsolete.length);
      const expected = logUpdates(today, whole, range);
      expect(expected).toHaveLength(range.toSeq - range.fromSeq + 1);
      seen.entries = 0;
      expect(bare(await collected(logSteps(today, store, range)))).toEqual(
        expected,
      );
      // It starts at the newest usable checkpoint: two frames for each step it folds, the
      // page it stops in, and the few it read to find the way.
      if (range.fromSeq === 205)
        expect(seen.entries).toBeLessThanOrEqual(2 * (226 - from205) + 20);
    });

    it("is not how a damaged checkpoint reads", async () => {
      const store = open(
        damaged(await decoratedAt(obsolete), (frame) => ({
          ...frame,
          snapshot: { protocol: 9 },
        })),
        strict,
      );
      await expect(store.readLog()).rejects.toThrow();
      await expect(
        collected(logSteps(today, store, { fromSeq: 190, toSeq: 210 })),
      ).rejects.toThrow("checkpoint at frame 401");
    });
  });

  /** The log with some of its frames gone, and its head as it was. */
  const without = (inner: Journal, gone: readonly number[]): Journal => ({
    ...inner,
    read: async (stream, after, limit) => {
      const result = await inner.read(stream, after);
      return result._tag !== "read"
        ? result
        : {
            ...result,
            entries: result.entries
              .filter(({ seq }) => !gone.includes(seq))
              .slice(0, limit),
          };
    },
  });

  // Step n is the message at frame 2n and its commit at 2n + 1.
  it.each([
    { gone: [12, 13], range: { fromSeq: 4, toSeq: 8 } },
    { gone: [12], range: { fromSeq: 4, toSeq: 8 } },
    { gone: [1], range: { fromSeq: 1, toSeq: 3 } },
    // The message a checkpoint's own step applies: the read starts just after it.
    { gone: [400], range: { fromSeq: 205, toSeq: 225 } },
    { gone: [402, 403], range: { fromSeq: 205, toSeq: 225 } },
  ])("refuses missing frames $gone inside $range.fromSeq to $range.toSeq", async ({
    gone,
    range,
  }) => {
    const store = open(without(await decoratedAt([]), gone), strict);
    await expect(store.readLog()).rejects.toThrow();
    await expect(collected(logSteps(today, store, range))).rejects.toThrow(
      `frame ${gone[0]} is missing`,
    );
  });

  it("refuses a log cut short of its head, and says nothing of frames it did not read", async () => {
    const tail = Array.from({ length: 40 }, (_, i) => 762 + i);
    const cut = open(without(await decoratedAt([]), tail), strict);
    await expect(
      collected(logSteps(today, cut, { fromSeq: 375 })),
    ).rejects.toThrow("frame 762 is missing");
    const early = await collected(
      logSteps(today, cut, { fromSeq: 1, toSeq: 3 }),
    );
    expect(early.map(({ seq }) => seq)).toEqual([1, 2, 3]);
  });

  it.each([
    9999, 402, 399, 3,
  ])("refuses a checkpoint that says it holds the State through %i, wherever it is read", async (through) => {
    const store = open(
      damaged(await decoratedAt([]), (frame) => ({
        ...frame,
        snapshot: { ...(frame.snapshot as object), through },
      })),
      strict,
    );
    await expect(store.readLog()).rejects.toThrow(
      "Invalid checkpoint boundary",
    );
    for (const range of [
      { fromSeq: 198, toSeq: 202 },
      { fromSeq: 205, toSeq: 225 },
    ])
      await expect(collected(logSteps(today, store, range))).rejects.toThrow(
        "checkpoint at frame 401 cannot be read: Invalid checkpoint boundary",
      );
    // A window that never reads it is not refused for it.
    const range = { fromSeq: 301, toSeq: 321 };
    expect(await collected(logSteps(today, store, range))).toHaveLength(21);
  });

  it.each([
    { applied: 0, baseline: 101 },
    { applied: 199, baseline: 200 },
    { through: 9999 },
    { pending: [] },
    { owed: [{ _tag: "effect_owed", id: 1, effect: {} }] },
  ])("never starts at a checkpoint whose anchor is incoherent: %o", async (broken) => {
    const store = open(
      damaged(await decoratedAt([]), (frame) => ({
        ...frame,
        anchor: { ...(frame.anchor as object), ...broken },
      })),
      strict,
    );
    const whole = await store.readLog();
    for (const range of [
      { fromSeq: 150, toSeq: 152 },
      { fromSeq: 198, toSeq: 202 },
      { fromSeq: 205, toSeq: 225 },
    ])
      expect(bare(await collected(logSteps(today, store, range)))).toEqual(
        logUpdates(today, whole, range),
      );
  });

  it("reports a journal that cannot be read there, and does not start earlier instead", async () => {
    const inner = await older();
    const store = open({
      ...inner,
      read: async (stream, after, limit) =>
        after === 400
          ? {
              _tag: "journal_io",
              operation: "read",
              message: "the disk is away",
              uncertain: false,
            }
          : inner.read(stream, after, limit),
    });
    await expect(
      collected(logSteps(today, store, { fromSeq: 205, toSeq: 225 })),
    ).rejects.toThrow("the disk is away");
  });

  it("asks the guard for every step on both sides of it", async () => {
    const { journal, seen } = metered(await older());
    const lost = new Error("lease refused");
    let held = true;
    const store = open(journal, newOnly, (operation) => {
      if (!held) throw lost;
      return operation();
    });
    for (let last = 197; last <= 206; last++) {
      const steps = logSteps(today, store, { fromSeq: 197, toSeq: 210 });
      for (let seq = 197; seq <= last; seq++)
        expect((await steps.next()).value?.seq).toBe(seq);
      held = false;
      seen.reads = 0;
      await expect(steps.next()).rejects.toBe(lost);
      expect(seen.reads).toBe(0);
      held = true;
    }
  });
});
