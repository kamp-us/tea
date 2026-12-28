/**
 * The user's job: ask a long log what it still owes without reading the log. `logOwed(store)` must
 * give what `logLedger(await store.readLog()).surviving()` gives, at every point of a run that
 * checkpoints, restarts and confirms some of what it owes.
 */
import { globSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Cmd,
  type Cmd as CmdShape,
  defineMachine,
  type LoggedStore,
  logLedger,
  logOwed,
  type OwedEffect,
  owed,
  type Schema,
  type Settled,
  StoreConflictError,
} from "../../index";
import { memoryJournal } from "../../mem";
import { fileJournal } from "../../node";
import {
  eventSourcedStore,
  type FencedJournal,
  type LogGuard,
} from "../../persistence/index";
import { recover, run } from "../../promise";
import type { Journal } from "../journal";
import { withoutView } from "./durable-store.fixture";

const work = Cmd.define("work", {
  input: z.object({ n: z.number() }),
  ok: z.string(),
  err: [],
});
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
  snapshotEvery: 7,
};

const machine = defineMachine({
  types: { model: {} as State, msg: {} as { readonly _tag: "tick" } },
  cmds: [work],
  init: (loaded) => [loaded ?? { count: 0, answered: 0 }, []],
  update: {
    tick: (s) => {
      const count = s.count + 1;
      return [{ ...s, count }, [work({ n: count })]];
    },
    work_ok: (s) => [{ ...s, answered: s.answered + 1 }, []],
    work_err: (s) => [s, []],
  },
});

// Every handler here only answers from its Cmd or notes it in memory.
const REPEAT = { _tag: "repeat" } as const;

/** Boots the machine over the journal; it answers the work numbered by a multiple of `every` and owes the rest. */
const boot = (journal: Journal, every: number) =>
  run(machine, {
    store: eventSourcedStore(journal, options),
    interpret: {
      work: recover(
        async (cmd, { ok }) => (cmd.n % every === 0 ? ok("done") : owed()),
        REPEAT,
      ),
    },
    onError: (error) => {
      throw error;
    },
  }).ready;

describe("logOwed: what the log still owes", () => {
  it("gives what the whole log's ledger gives, across checkpoints, a restart and confirmations", async () => {
    const journal = memoryJournal();
    const read = async () => {
      const store = eventSourcedStore(journal, options);
      return {
        windowed: await logOwed(store),
        whole: logLedger(await store.readLog()).surviving(),
      };
    };
    expect(await logOwed(eventSourcedStore(journal, options))).toEqual([]);

    const first = await boot(journal, 3);
    for (let at = 0; at < 40; at++) await first.dispatch({ _tag: "tick" });
    const during = await read();
    expect(during.whole.length).toBeGreaterThan(10);
    expect(during.windowed).toEqual(during.whole);
    await first.stop();

    const stopped = await read();
    expect(stopped.windowed).toEqual(stopped.whole);

    // A second boot hands every owed delivery to its handler again; it confirms those numbered by
    // a multiple of five and owes the rest again.
    const second = await boot(journal, 5);
    for (let at = 40; at < 80; at++) await second.dispatch({ _tag: "tick" });
    const after = await read();
    expect(after.whole.length).toBeGreaterThan(0);
    expect(after.windowed).toEqual(after.whole);
    await second.stop();

    // A last boot confirms everything it is handed.
    const third = await boot(journal, 1);
    await third.dispatch({ _tag: "tick" });
    const settled = await read();
    expect(settled.whole).toEqual([]);
    expect(settled.windowed).toEqual([]);
    await third.stop();
  });

  it("reads a window of the journal, not the log", async () => {
    const journal = memoryJournal();
    const rt = await boot(journal, 3);
    for (let at = 0; at < 400; at++) await rt.dispatch({ _tag: "tick" });
    await rt.stop();

    let entries = 0;
    const metered = {
      ...(journal.ranged === undefined ? {} : { ranged: journal.ranged }),
      read: async (stream: string, after: number, limit?: number) => {
        const result = await journal.read(stream, after, limit);
        if (result._tag === "read") entries += result.entries.length;
        return result;
      },
      append: journal.append.bind(journal),
      close: journal.close.bind(journal),
    };
    const store = eventSourcedStore(metered, options);
    const owes = await logOwed(store);
    const all = await journal.read(JSON.stringify(["default", "log"]), 0);
    const length = all._tag === "read" ? all.entries.length : 0;
    expect(owes.length).toBeGreaterThan(100);
    expect(length).toBeGreaterThan(1000);
    expect(entries).toBeLessThan(length / 4);
  });
});

const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});
const logKey = JSON.stringify(["default", "log"]);

/** A job whose log form leaves its text out: the State holds it already. */
const print = Cmd.define("print", {
  input: z.object({ page: z.number(), text: z.string().nullable() }),
  ok: z.string(),
  err: [],
  loggedCmd: {
    keep: (cmd) => ({ ...cmd, text: null }),
    restore: (cmd, at) => ({
      ...cmd,
      text: (at as Pages).texts[cmd.page] ?? null,
    }),
  },
});
const notify = Cmd.define("notify", {
  input: z.object({ page: z.number() }),
  ok: z.string(),
  err: [],
});
type Pages = { readonly texts: readonly string[] };
type Job = ReturnType<typeof print> | ReturnType<typeof notify>;
type PrintMsg = { readonly _tag: "add"; readonly text: string };
const printer = defineMachine({
  types: { model: {} as Pages, msg: {} as PrintMsg },
  cmds: [print, notify],
  init: (loaded) => [loaded ?? { texts: [] }, []],
  update: {
    add: (s, m) => {
      const page = s.texts.length;
      return [
        { texts: [...s.texts, m.text] },
        [print({ page, text: m.text }), notify({ page })],
      ];
    },
    print_ok: (s) => [s, []],
    print_err: (s) => [s, []],
    notify_ok: (s) => [s, []],
    notify_err: (s) => [s, []],
  },
});
type Printed = PrintMsg | Settled<typeof print> | Settled<typeof notify>;
type PrintStore = LoggedStore<Pages, Printed, Job>;
/** The caller's one rule for what it lists, whichever read gave the deliveries. */
const prints = (deliveries: readonly OwedEffect<Job>[]) =>
  deliveries.filter(({ effect }) => effect._tag === "print");

/** A printer log, and what every handler of every boot over it was handed. */
function printing(snapshotEvery = 3) {
  const journal = memoryJournal({ fenced: true });
  const handed: Job[] = [];
  const open = (over: FencedJournal = journal, guard?: LogGuard): PrintStore =>
    eventSourcedStore(over, {
      state: anything<Pages>(),
      message: anything<Printed>(),
      command: anything<Job>(),
      snapshotEvery,
      fenced: true,
      ...(guard === undefined ? {} : { guard }),
    });
  /** `prints` says which pages this boot's printer finishes; every notice stays owed. */
  const start = (
    store: PrintStore,
    finishes: (page: number) => boolean = () => false,
  ) =>
    run(printer, {
      store,
      interpret: {
        print: recover(async (cmd, { ok }) => {
          handed.push(cmd);
          return finishes(cmd.page) ? ok("printed") : owed();
        }, REPEAT),
        notify: recover(async (cmd) => {
          handed.push(cmd);
          return owed();
        }, REPEAT),
      },
      onError: () => {},
    }).ready;
  return { journal, handed, open, start };
}

/** Both reads through the one filter, from a store that holds nothing yet. */
async function bothReads(store: PrintStore) {
  const windowed = prints(await logOwed(store));
  const whole = prints(logLedger(await store.readLog()).surviving());
  return { windowed, whole };
}

describe("logOwed answers what the whole ledger answers, and runs nothing", () => {
  it("lists a shortened Cmd as the log stores it, and a later wake hands its handler the whole one", async () => {
    const { handed, open, start } = printing();
    const texts = ["one", "two", "three", "four"];
    const rt = await start(open());
    for (const text of texts) await rt.dispatch({ _tag: "add", text });
    await rt.stop();
    const asked = [...handed];
    handed.length = 0;

    const { windowed, whole } = await bothReads(open());
    expect(windowed).toEqual(whole);
    expect(windowed.map(({ effect }) => effect)).toEqual(
      texts.map((_, page) => ({ _tag: "print", page, text: null })),
    );
    expect((await open().readLog()).snapshot).not.toBeNull();
    // Reading woke nothing.
    expect(handed).toEqual([]);

    const woken = await start(open());
    await woken.stop();
    expect(handed).toEqual(asked);
    expect(handed.filter(({ _tag }) => _tag === "print")).toEqual(
      texts.map((text, page) => print({ page, text })),
    );
  });

  it("agrees on an empty log, each time it is asked", async () => {
    const { journal, handed, open } = printing();
    const store = open();
    for (let i = 0; i < 2; i++)
      expect(await bothReads(store)).toEqual({ windowed: [], whole: [] });
    const read = await journal.read(logKey, 0);
    expect(read).toMatchObject({ head: 0, entries: [] });
    expect(handed).toEqual([]);
  });

  it("agrees at every step of a run that confirms some of its work, across checkpoints and a restart", async () => {
    const { handed, open, start } = printing();
    let sawGap = false;
    for (const every of [2, 3]) {
      const rt = await start(open(), (page) => page % every === 1);
      for (let n = 0; n < 8; n++) {
        await rt.dispatch({ _tag: "add", text: `page ${n}` });
        const before = handed.length;
        const store = open();
        const { windowed, whole } = await bothReads(store);
        expect(windowed).toEqual(whole);
        expect(await bothReads(store)).toEqual({ windowed, whole });
        expect(handed.length).toBe(before);
        const ids = windowed.map(({ id }) => id);
        expect(ids).toEqual([...ids].sort((a, b) => a - b));
        sawGap ||= windowed.some(
          ({ effect }, i) => effect._tag === "print" && effect.page !== i,
        );
      }
      await rt.stop();
    }
    expect(sawGap).toBe(true);
  });

  it("a store whose own run was overtaken reads what the second writer added and confirmed", async () => {
    const { handed, open, start } = printing();
    const old = open();
    const first = await start(old);
    await first.dispatch({ _tag: "add", text: "one" });
    expect(prints(await logOwed(old))).toHaveLength(1);

    const second = await start(open(), (page) => page === 0);
    await second.dispatch({ _tag: "add", text: "two" });
    const before = handed.length;
    const { windowed, whole } = await bothReads(old);
    expect(windowed).toEqual(whole);
    expect(
      windowed.map(({ effect }) => effect._tag === "print" && effect.page),
    ).toEqual([1]);
    expect(handed.length).toBe(before);
    // The read did not hand the overtaken run the second writer's position.
    await expect(
      first.dispatch({ _tag: "add", text: "late" }),
    ).rejects.toMatchObject({ cause: expect.any(StoreConflictError) });
    await second.stop();
    await first.stop();
  });

  it("agrees on every log a released build wrote, those a wake refuses included", async () => {
    const root = fileURLToPath(
      new URL("../../agent/fixtures/written-by-old-writers/", import.meta.url),
    );
    const logs = globSync("**/*.jsonl", { cwd: root }).map((file) =>
      join(root, dirname(file)),
    );
    expect(logs.length).toBeGreaterThan(20);
    for (const dir of logs) {
      const store = eventSourcedStore(fileJournal(dir), {
        state: anything<unknown>(),
        message: anything<{ _tag: string }>(),
        command: anything<CmdShape>(),
      });
      const whole = logLedger(await store.readLog()).surviving();
      expect(whole.length, dir).toBeGreaterThan(0);
      expect(await logOwed(store), dir).toEqual(whole);
    }
  });
});

describe("what one logOwed reads of the journal", () => {
  /** Counts the reads and the entries they give, which `alter` may damage. */
  function metered(inner: FencedJournal, alter = (record: string) => record) {
    const seen = { reads: 0, entries: 0 };
    const journal: FencedJournal = {
      ...inner,
      read: async (...args) => {
        const result = await inner.read(...args);
        if (result._tag !== "read") return result;
        seen.reads += 1;
        seen.entries += result.entries.length;
        return {
          ...result,
          entries: result.entries.map(({ seq, record }) => ({
            seq,
            record: alter(record),
          })),
        };
      },
    };
    const during = async (use: () => Promise<unknown>) => {
      seen.reads = 0;
      seen.entries = 0;
      await use();
      return { ...seen };
    };
    return { journal, during };
  }
  const longRun = async (steps: number, snapshotEvery = 10) => {
    const log = printing(snapshotEvery);
    const rt = await log.start(log.open(), () => true);
    for (let n = 0; n < steps; n++)
      await rt.dispatch({ _tag: "add", text: `${n}` });
    await rt.stop();
    const all = await log.journal.read(logKey, 0);
    return { ...log, frames: all._tag === "read" ? all.entries.length : 0 };
  };

  it("is the checkpoint and its tail, the same for a log four times as long", async () => {
    const cost = async (steps: number) => {
      const { journal, open, frames } = await longRun(steps);
      const meter = metered(journal);
      const store = open(meter.journal);
      const owes = await meter.during(() => logOwed(store));
      // Asked again it reads the journal again: the answer is never from memory.
      expect(await meter.during(() => logOwed(store))).toEqual(owes);
      const whole = await meter.during(() => store.readLog());
      expect(whole.entries).toBe(frames);
      return { owes, frames };
    };
    const short = await cost(50);
    const long = await cost(200);
    expect(long.frames).toBeGreaterThan(3.9 * short.frames);
    // The head, the newest frame, and the window from the newest checkpoint.
    for (const { owes } of [short, long]) {
      expect(owes.reads).toBeLessThanOrEqual(3);
      // Ten applied steps, five of them inputs, each of at most four frames.
      expect(owes.entries).toBeLessThanOrEqual(1 + 40);
    }
  });

  it("asks a guard once however much it reads, and leaves the run's warm reads at none", async () => {
    const { journal, open, start } = await longRun(50);
    const meter = metered(journal);
    let asked = 0;
    const store = open(meter.journal, (operation) => {
      asked += 1;
      return operation();
    });
    const plain = await meter.during(() => logOwed(open(meter.journal)));
    expect(asked).toBe(0);
    expect(await meter.during(() => logOwed(store))).toEqual(plain);
    expect(asked).toBe(1);

    const rt = await start(store);
    const warm = () => rt.dispatch({ _tag: "add", text: "warm" });
    expect(await meter.during(warm)).toEqual({ reads: 0, entries: 0 });
    const live = await meter.during(() => logOwed(store));
    expect(live.reads).toBeGreaterThan(0);
    // Nor did the inspection cost the run its own view.
    expect(await meter.during(warm)).toEqual({ reads: 0, entries: 0 });
    await rt.stop();
  });

  it("is the whole log for a store of your own, a log with no checkpoint, or one whose checkpoint cannot be read", async () => {
    const { journal, open, frames } = await longRun(50);
    const expected = await logOwed(open());

    const own = metered(journal);
    const custom = withoutView(open(own.journal)) as PrintStore;
    let answer: unknown;
    const read = async (store: PrintStore) => {
      answer = await logOwed(store);
    };
    expect((await own.during(() => read(custom))).entries).toBe(frames);
    expect(answer).toEqual(expected);

    // Every frame still names its checkpoint, and no checkpoint can be decoded.
    const broken = metered(journal, (record) => {
      const frame = JSON.parse(record);
      return "anchor" in frame
        ? JSON.stringify({ ...frame, anchor: { broken: true } })
        : record;
    });
    const fallback = await broken.during(() => read(open(broken.journal)));
    expect(fallback.entries).toBeGreaterThanOrEqual(frames);
    // The try at the checkpoint comes first, and is no more than a bounded read.
    expect(fallback.entries).toBeLessThanOrEqual(frames + 1 + 40);
    expect(answer).toEqual(expected);

    const bare = await longRun(50, 10_000);
    const whole = metered(bare.journal);
    const none = await whole.during(() => read(bare.open(whole.journal)));
    expect(none.entries).toBe(bare.frames + 1);
    expect(answer).toEqual(await logOwed(bare.open()));
  });
});
