/**
 * An agent over a guarded log, on both engines. An owed model call reaches the model only while
 * the run awaits it, whether a repeat or a wake offers it after the guard refused the read before
 * its handout, and a log that owes an unidentified call is refused with nothing written.
 *
 * The brain call is the kept form (the log holds no prompt) and the summary is the full one.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Effect, Exit, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  releasedLogs,
  unidentifiedLogs,
} from "../agent/fixtures/released-writer-wake";
import {
  type AgentTurn,
  agentCancelMsg,
  defineAgent,
  tool,
} from "../agent/index";
import {
  type Cmd,
  logLedger,
  type Owed,
  owed,
  type Schema,
  StoreConflictError,
} from "../index";
import { memoryJournal } from "../mem";
import {
  eventSourcedStore,
  type FencedJournal,
  type LogGuard,
} from "../persistence";
import { recover as recoverPromise, run as runPromise } from "../promise";
import { recover, run as runEffect } from "./index";

const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});
const LOG = JSON.stringify(["default", "log"]);
type Lost = "turn" | "summary";
const CALL = { turn: "resilient_run", summary: "compact_run" } as const;
type Call = {
  readonly _tag: string;
  readonly key: string;
  readonly id?: string;
};
type Msg = { readonly _tag: string };

/** The fakes only answer: asking the model or reading a document again does no harm. */
const REPEAT = { _tag: "repeat" } as const;

const wiredFor = (lost: Lost) =>
  defineAgent({
    model: async (): Promise<AgentTurn> => {
      throw new Error("the handlers below answer");
    },
    modelRecovery: REPEAT,
    tools: [
      tool(
        "read",
        {
          description: "Read one document.",
          input: z.object({ n: z.number() }),
          ok: z.string(),
          err: [],
          recovery: REPEAT,
        },
        async (_args, _ctx, { ok }) => ok("unused"),
      ),
    ],
    instructions: "Read two documents, then answer.",
    ...(lost === "summary"
      ? { compaction: { compactWhen: ({ turns }) => turns >= 2 } }
      : {}),
  }).machine("Summarize the documents");

class LeaseLost extends Error {}
/** Set for what a guard's operation calls, and for nothing that merely overlaps it. */
const underGuard = new AsyncLocalStorage<true>();

/** A journal, the guard over it, and everything the model was asked. */
function host(snapshotEvery: number) {
  const journal = memoryJournal({ fenced: true });
  const asked: Call[] = [];
  const reads: Call[] = [];
  const seen = {
    inside: false,
    appends: 0,
    applied: false,
    /** The host no longer holds the lease: refuse before the operation runs. */
    denied: false,
    /** Documents the model asks for before anything else. */
    documents: 2,
  };
  // Refuse one operation that writes nothing, after `skip` others, once a step commits if `hot`.
  let refusal: { skip: number; hot: boolean } | undefined;
  const watched: FencedJournal = {
    ...journal,
    read: (...args) => {
      expect(underGuard.getStore()).toBe(true);
      return journal.read(...args);
    },
    appendFenced: (stream, records, expected) => {
      expect(underGuard.getStore()).toBe(true);
      seen.appends += 1;
      seen.applied ||= records.some((r) => r.includes('"_tag":"applied"'));
      return journal.appendFenced(stream, records, expected);
    },
  };
  const guard: LogGuard = async (operation) => {
    if (seen.inside || underGuard.getStore())
      throw new Error("the guard was entered twice");
    if (seen.denied) throw new LeaseLost();
    seen.inside = true;
    try {
      const { appends } = seen;
      const result = await underGuard.run(true, operation);
      if (
        refusal !== undefined &&
        seen.appends === appends &&
        (seen.applied || !refusal.hot)
      ) {
        if (refusal.skip === 0) {
          refusal = undefined;
          throw new LeaseLost();
        }
        refusal.skip -= 1;
      }
      return result;
    } finally {
      seen.inside = false;
    }
  };
  const options = {
    state: anything<unknown>(),
    message: anything<Msg>(),
    command: anything<Cmd>(),
    snapshotEvery,
    fenced: true as const,
  };
  return {
    journal,
    asked,
    reads,
    seen,
    refuse: (when: { skip: number; hot: boolean }) => {
      seen.applied = false;
      refusal = when;
    },
    refused: () => refusal === undefined,
    guarded: () => eventSourcedStore(watched, { ...options, guard }),
    /** Another writer, or an inspection, that never asks the guard. */
    plain: () => eventSourcedStore(journal, options),
    owing: async () =>
      logLedger(await eventSourcedStore(journal, options).readLog())
        .surviving()
        .map(({ effect }) => (effect as unknown as Call)._tag),
    bytes: async () => {
      const read = await journal.read(LOG, 0);
      if (read._tag !== "read") throw new Error("the log is unreadable");
      return read.entries;
    },
  };
}
type Host = ReturnType<typeof host>;

type Live = {
  dispatch(msg: Msg, id: string): Promise<void>;
  phase(): string;
  idle(): Promise<void>;
  stop(): Promise<void>;
};
const phaseOf = (state: unknown) =>
  (state as { run: { phase: string } }).run.phase;

/** Boot the agent over `at`'s guarded store, with handlers that answer from memory. */
async function boot(
  engine: "promise" | "effect",
  at: Host,
  lost: Lost,
): Promise<Live> {
  const wired = wiredFor(lost);
  const handed = (cmd: Call) => {
    // No operation of the store calls a handler, so a handler may use the store itself. The last
    // delivery's confirmation may still be under way beside it.
    expect(underGuard.getStore()).toBeUndefined();
    at.asked.push(cmd);
  };
  const turn = (cmd: Call) => {
    handed(cmd);
    // A run that will summarize reads its documents first.
    const next = at.reads.length + 1;
    const more = lost === "summary" && next <= at.seen.documents;
    return {
      key: cmd.key,
      purpose: "act",
      output: {
        content: "",
        toolCalls: more
          ? [{ callId: `c${next}`, name: "read", args: { n: next } }]
          : [],
      },
    };
  };
  const summary = (cmd: Call) => {
    handed(cmd);
    const output = { summary: "all read" };
    const result = { key: cmd.key, purpose: cmd.key, output };
    return { _tag: "compact_ok", key: cmd.key, id: cmd.id, result, at: 3 };
  };
  // The host answers a read itself, later, with a message it can repeat.
  const read = (cmd: Call): Owed => {
    at.reads.push(cmd);
    return owed();
  };
  const common = { store: at.guarded(), onError: () => {}, ctx: {} };
  if (engine === "promise") {
    const live = await runPromise(
      wired.machine as never,
      {
        ...wired,
        ...common,
        interpret: {
          ...wired.interpret,
          resilient_run: recoverPromise(
            async (cmd: Call, { ok }: { ok(v: unknown): Msg }) => ok(turn(cmd)),
            REPEAT,
          ),
          compact_run: recoverPromise(
            async (cmd: Call) => summary(cmd),
            REPEAT,
          ),
          read: recoverPromise(async (cmd: Call) => read(cmd), REPEAT),
        },
      } as never,
    ).ready;
    return {
      dispatch: (msg, id) => live.dispatch(msg as never, { id }),
      phase: () => phaseOf(live.getState()),
      idle: () => live.idle(),
      stop: () => live.stop(),
    };
  }
  const scope = Scope.makeUnsafe();
  const booting = await Effect.runPromise(
    runEffect(
      wired.machine as never,
      {
        ...common,
        interpret: {
          resilient_run: recover(
            (cmd: Call) => Effect.sync(() => turn(cmd)),
            REPEAT,
          ),
          compact_run: recover(
            (cmd: Call) => Effect.sync(() => summary(cmd)),
            REPEAT,
          ),
          read: recover((cmd: Call) => Effect.sync(() => read(cmd)), REPEAT),
          tool_rejected: recover(
            () => Effect.die("no refusal is owed"),
            REPEAT,
          ),
        },
        subscribe: wired.subscribe,
      } as never,
    ).pipe(Scope.provide(scope)) as Effect.Effect<never>,
  );
  const live = (await Effect.runPromise(
    (booting as { ready: Effect.Effect<unknown> }).ready,
  )) as {
    dispatch(msg: Msg, opts: { id: string }): Effect.Effect<void>;
    getState(): unknown;
    idle(): Effect.Effect<void>;
    stop(): Effect.Effect<void>;
  };
  return {
    dispatch: (msg, id) => Effect.runPromise(live.dispatch(msg, { id })),
    phase: () => phaseOf(live.getState()),
    idle: () => Effect.runPromise(live.idle()),
    stop: async () => {
      await Effect.runPromise(live.stop());
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error) => error,
  );
/** Whether `error`, or an error it was caused by, passes `test`. */
const causedBy = (error: unknown, test: (e: unknown) => boolean): boolean =>
  test(error) ||
  (typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    causedBy(error.cause, test));
const leaseLost = async (promise: Promise<unknown>) =>
  expect(causedBy(await failure(promise), (e) => e instanceof LeaseLost)).toBe(
    true,
  );

const start = (runId: string): Msg =>
  ({ _tag: "agent_start", runId, at: 1 }) as Msg;

describe.each(
  (["promise", "effect"] as const).flatMap((engine) =>
    (["turn", "summary"] as const).flatMap((lost) =>
      [1, 1_000].map((every) => ({ engine, lost, every })),
    ),
  ),
)("$engine engine, an owed $lost, a checkpoint every $every", ({
  engine,
  lost,
  every,
}) => {
  /** A run whose read before the model call was refused, and the input that asked for the call. */
  const refusedCall = async () => {
    const at = host(every);
    const live = await boot(engine, at, lost);
    let input = { msg: start("run-1"), id: "one" };
    if (lost === "summary") {
      await live.dispatch(input.msg, input.id);
      await live.idle();
      const answer = (n: number) => {
        const cmd = at.reads[n];
        if (cmd === undefined) throw new Error("no document was asked for");
        const msg = { _tag: "read_ok", cmd, value: `document ${n}`, at: 2 };
        return { msg, id: `read ${n}` };
      };
      const first = answer(0);
      await live.dispatch(first.msg, first.id);
      await live.idle();
      input = answer(1);
    }
    at.asked.length = 0;
    at.refuse({ skip: 0, hot: true });
    await leaseLost(live.dispatch(input.msg, input.id));
    expect(at.refused()).toBe(true);
    expect(at.asked).toEqual([]);
    expect(await at.owing()).toContain(CALL[lost]);
    return { at, live, repeat: () => live.dispatch(input.msg, input.id) };
  };
  const tags = (at: Host) => at.asked.map(({ _tag }) => _tag);

  for (const by of ["a repeat", "a wake"] as const) {
    it(`an awaited call is made once by ${by}`, async () => {
      const { at, live, repeat } = await refusedCall();
      let now = live;
      if (by === "a wake") {
        await live.stop();
        now = await boot(engine, at, lost);
      } else await repeat();
      await now.idle();
      expect(tags(at).filter((tag) => tag === CALL[lost])).toHaveLength(1);
      expect(now.phase()).toBe("done");
      expect(await at.owing()).not.toContain(CALL[lost]);
      await now.stop();
    });

    it(`a cancelled call is confirmed and never made by ${by}`, async () => {
      const { at, live, repeat } = await refusedCall();
      const cancel = () => live.dispatch(agentCancelMsg(2) as Msg, "two");
      await cancel();
      // The gate refuses the cancel's repeat, which wrote nothing, so the run goes on.
      at.refuse({ skip: 0, hot: false });
      await leaseLost(cancel());
      await cancel();
      expect(live.phase()).toBe("cancelled");
      let now = live;
      if (by === "a wake") {
        await live.stop();
        now = await boot(engine, at, lost);
      } else await repeat();
      await now.idle();
      expect(at.asked).toEqual([]);
      expect(await at.owing()).not.toContain(CALL[lost]);
      await now.stop();
    });
  }

  it("a cancel the gate refused was never logged: the activation ends, and the next wake makes the call", async () => {
    const { at, live, repeat } = await refusedCall();
    const before = await at.bytes();
    at.seen.denied = true;
    await leaseLost(live.dispatch(agentCancelMsg(2) as Msg, "two"));
    at.seen.denied = false;
    // A new input the log did not take ends this activation's writes (ADR 0038).
    await leaseLost(repeat());
    expect(at.asked).toEqual([]);
    expect(await at.bytes()).toEqual(before);
    await failure(live.stop());
    const woken = await boot(engine, at, lost);
    await woken.idle();
    expect(tags(at).filter((tag) => tag === CALL[lost])).toHaveLength(1);
    expect(woken.phase()).toBe("done");
    await woken.stop();
  });

  it("a new run's call is made beside a cancelled one, which is confirmed", async () => {
    const { at, live, repeat } = await refusedCall();
    await live.dispatch(agentCancelMsg(2) as Msg, "two");
    await live.dispatch(start("run-2"), "three");
    await live.idle();
    expect(at.asked.length).toBeGreaterThan(0);
    const before = at.asked.length;
    for (const { id } of at.asked) expect(id).toMatch(/^run-2:/);
    await repeat();
    await live.idle();
    expect(at.asked).toHaveLength(before);
    expect(
      logLedger(await at.plain().readLog())
        .surviving()
        .map(({ effect }) => (effect as unknown as Call).id)
        .filter((id) => id?.startsWith("run-1:") && id.includes(":act:")),
    ).toEqual([]);
    await live.stop();
  });

  it("a confirmation another writer beat is a conflict, and the next wake confirms", async () => {
    const { at, live, repeat } = await refusedCall();
    await live.dispatch(agentCancelMsg(2) as Msg, "two");
    const rival = at.plain();
    await rival.readLog();
    await rival.appendMessage({
      _tag: "message",
      id: "rival",
      at: 3,
      msg: agentCancelMsg(3) as Msg,
    });
    expect(
      causedBy(await failure(repeat()), (e) => e instanceof StoreConflictError),
    ).toBe(true);
    expect(at.asked).toEqual([]);
    expect(await at.owing()).toContain(CALL[lost]);
    await failure(live.stop());
    const woken = await boot(engine, at, lost);
    await woken.idle();
    expect(at.asked).toEqual([]);
    expect(await at.owing()).not.toContain(CALL[lost]);
    await woken.stop();
  });
});

/** A host holding a released writer's log, record for record. */
async function holding(path: string, snapshotEvery: number): Promise<Host> {
  const at = host(snapshotEvery);
  at.seen.documents = 0;
  const dir = fileURLToPath(
    new URL(
      `../agent/fixtures/written-by-old-writers/${path}/`,
      import.meta.url,
    ),
  );
  const [file] = readdirSync(dir);
  const records = readFileSync(`${dir}${file}`, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => JSON.parse(line) as string[]);
  const [first, ...rest] = records;
  if (first === undefined) throw new Error("the log is empty");
  const written = await at.journal.appendFenced(LOG, [first, ...rest], 0);
  expect(written._tag).toBe("appended");
  return at;
}

describe.each([
  "promise",
  "effect",
] as const)("a released writer's log behind a guard, on the %s engine", (engine) => {
  it.each(
    releasedLogs,
  )("$writer $lost ($prompt prompt), $tail, $stand: a wake refused before the handout loses nothing", async (log) => {
    const under = log.lost === "summary" ? "summary/" : "";
    const at = await holding(
      `${log.writer}/${under}${log.tail}-${log.stand}`,
      log.snapshotEvery,
    );
    // The wake's first read passes, and the one before the handout does not.
    at.refuse({ skip: 1, hot: false });
    await leaseLost(boot(engine, at, log.lost));
    expect(at.refused()).toBe(true);
    expect(at.asked).toEqual([]);
    expect(await at.owing()).toEqual([CALL[log.lost]]);

    const live = await boot(engine, at, log.lost);
    await live.idle();
    const active = log.stand === "active";
    expect(at.asked.filter(({ _tag }) => _tag === CALL[log.lost])).toHaveLength(
      active ? 1 : 0,
    );
    expect(await at.owing()).not.toContain(CALL[log.lost]);
    if (!active) expect(live.phase()).toBe("cancelled");
    // The wake left the log's end consumed: a new input is folded, and its repeat is not.
    const cancel = () => live.dispatch(agentCancelMsg(9) as Msg, "later");
    await cancel();
    const { length } = await at.bytes();
    await cancel();
    expect(await at.bytes()).toHaveLength(length);
    await live.stop();
  });

  it.each(
    unidentifiedLogs,
  )("0.40.1 (no call id), $lostIn, $tail, $stand: refused with nothing written, and still readable", async (log) => {
    const at = await holding(
      `0.40.1/${log.lostIn}/${log.tail}-${log.stand}`,
      log.snapshotEvery,
    );
    const before = await at.bytes();
    // A lost lease is said first; the refusal is the same on every wake after it.
    at.refuse({ skip: 0, hot: false });
    await leaseLost(boot(engine, at, log.lost));
    for (let i = 0; i < 2; i++)
      expect(
        causedBy(
          await failure(boot(engine, at, log.lost)),
          (e) =>
            (e as { _tag?: unknown } | null)?._tag === "store_refused" &&
            String((e as { reason: string }).reason).includes(
              `owed delivery ${log.id} `,
            ),
        ),
      ).toBe(true);
    expect(at.asked).toEqual([]);
    expect(at.seen.appends).toBe(0);
    expect(await at.bytes()).toEqual(before);
    expect(
      logLedger(await at.guarded().readLog())
        .surviving()
        .map(({ id }) => id),
    ).toEqual([log.id]);
  });
});
