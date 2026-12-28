/**
 * `send` on the Promise engine (#639): it queues and returns, so machines that
 * answer each other from Cmd handlers keep moving.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LineCmd,
  type LineMsg,
  type LineState,
  line,
  ping,
  type RingChildMsg,
  type RingChildState,
  type RingParentMsg,
  type RingParentState,
  ringChild,
  ringParent,
} from "../__fixtures__/answering-machines";
import {
  defineMachine,
  NoCellError,
  type RuntimeErrorPhase,
  replay,
  type Store,
  type Transitions,
} from "../index";
import { memoryJournal, memoryStore } from "../mem";
import { eventSourcedStore } from "../persistence";
import { RuntimeDiscardedError } from "../runtime-types";
import { type Run, recover, run, type TellAnswer } from "./index";

const ROUNDS = 100;
const LIMIT_MS = 10_000;

/** `work`, or a failure once `LIMIT_MS` has passed: a stopped ring fails here. */
const within = async <A>(work: Promise<A>): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer in ${LIMIT_MS} ms`)),
          LIMIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** A schema that takes any value as a `T`: these runs write only their own. */
const anything = <T>() => ({
  safeParse: (data: unknown) => ({ success: true as const, data: data as T }),
});

/** A macrotask later: past the default sink's `setTimeout(0)` rethrow. */
const nextMacrotask = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A `line` run with a `wait` handler the test releases, and what it reported. */
const openLine = async (store?: Store<LineState>) => {
  const reports: unknown[] = [];
  let release = () => {};
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = await run(line, {
    store,
    onError: (error) => void reports.push(error),
    interpret: {
      wait: async () => {
        entered();
        await gate;
      },
    },
  }).ready;
  return { runtime, reports, started, release };
};

afterEach(() => {
  vi.restoreAllMocks();
});

// One timeout for the file: the ring test's `within` limits are `LIMIT_MS` each.
describe("send on the Promise engine", { timeout: 2 * LIMIT_MS }, () => {
  it("one parent and three children answering each other from Cmd handlers, 100 round trips each: all finish, and each log replays to the same State", async () => {
    const ids = ["a", "b", "c"];
    const parent = ringParent(ids, ROUNDS);
    const parentLog: RingParentMsg[] = [];
    const children = new Map<
      string,
      {
        readonly machine: ReturnType<typeof ringChild>;
        readonly run: Run<RingChildState, RingChildMsg>;
        readonly log: RingChildMsg[];
      }
    >();
    const finished = (state: { readonly _tag: string }) =>
      state._tag === "finished";

    const parentRun = await run(parent, {
      terminal: finished,
      interpret: {
        answer_back: async (cmd) => {
          const child = children.get(cmd.id);
          if (child === undefined) throw new Error(`no child ${cmd.id}`);
          child.run.send({ _tag: "answer", round: cmd.round });
        },
      },
    }).ready;
    parentRun.observe((msg) => void parentLog.push(msg));

    for (const id of ids) {
      const machine = ringChild(id, ROUNDS);
      const log: RingChildMsg[] = [];
      const childRun = await run(machine, {
        terminal: finished,
        interpret: {
          report: async (cmd) => {
            parentRun.send({
              _tag: "child_result",
              id: cmd.id,
              round: cmd.round,
            });
          },
        },
      }).ready;
      childRun.observe((msg) => void log.push(msg));
      children.set(id, { machine, run: childRun, log });
    }

    for (const child of children.values()) {
      expect(child.run.send({ _tag: "begin" })).toBe("queued");
    }

    const parentFinal: RingParentState = await within(parentRun.done());
    const expected = { a: ROUNDS, b: ROUNDS, c: ROUNDS };
    expect(parentFinal).toEqual({ _tag: "finished", reports: expected });
    expect(replay(parent, { msgs: parentLog, ctx: {} }).state).toEqual(
      parentFinal,
    );

    for (const child of children.values()) {
      const childFinal = await within(child.run.done());
      expect(childFinal).toEqual({ _tag: "finished", answered: ROUNDS });
      expect(child.log).toHaveLength(ROUNDS + 1);
      expect(replay(child.machine, { msgs: child.log, ctx: {} }).state).toEqual(
        childFinal,
      );
      await child.run.stop();
    }
    await parentRun.stop();
  });

  it("returns before the receiver's step runs: with its handler held, `send` has answered and the Msg folds once it is released", async () => {
    const { runtime, started, release } = await openLine();
    const held = runtime.dispatch({ _tag: "hold" });
    await started;

    expect(runtime.send(ping("a"))).toBe("queued");
    // A step's own turn comes after the handler ahead of it.
    await nextMacrotask();
    expect(runtime.getState().folded).toEqual([]);

    release();
    await held;
    await runtime.idle();
    expect(runtime.getState().folded).toEqual(["a"]);
    await runtime.stop();
  });

  it("does not run the step on the sender's stack, even on an idle receiver", async () => {
    const { runtime } = await openLine();
    expect(runtime.send(ping("a"))).toBe("queued");
    expect(runtime.getState().folded).toEqual([]);
    await runtime.idle();
    expect(runtime.getState().folded).toEqual(["a"]);
    await runtime.stop();
  });

  it("sends from one sender fold in the order they were sent, behind a held handler", async () => {
    const { runtime, started, release } = await openLine();
    const held = runtime.dispatch({ _tag: "hold" });
    await started;
    const names = Array.from({ length: 50 }, (_, i) => `n${i}`);
    for (const name of names) runtime.send(ping(name));
    release();
    await held;
    await runtime.idle();
    expect(runtime.getState().folded).toEqual(names);
    await runtime.stop();
  });

  it("answers `stopped` for a run that has stopped, and for one that is stopping", async () => {
    const { runtime, started, release, reports } = await openLine();
    const held = runtime.dispatch({ _tag: "hold" });
    await started;

    const stopping = runtime.stop();
    expect(runtime.send(ping("while stopping"))).toBe("stopped");

    release();
    await held;
    await stopping;
    expect(runtime.send(ping("after"))).toBe("stopped");
    expect(runtime.getState().folded).toEqual([]);
    // Only the notice that a handler was in flight at `stop()`.
    expect(reports).toEqual([expect.any(RuntimeDiscardedError)]);
  });

  it("answers `stopped` ahead of `no_cell`: a stopped run says it stopped, whatever its State", async () => {
    const { runtime } = await openLine();
    await runtime.dispatch({ _tag: "close" });
    await runtime.stop();
    expect(runtime.send(ping("a"))).toBe("stopped");
  });

  it("answers `no_cell` when the current State has no cell, and sends nothing", async () => {
    const { runtime, reports } = await openLine();
    const seen: string[] = [];
    runtime.observe((msg) => void seen.push(msg._tag));
    await runtime.dispatch({ _tag: "close" });

    expect(runtime.send(ping("a"))).toBe("no_cell");
    await runtime.idle();

    expect(seen).toEqual(["close"]);
    expect(reports).toEqual([]);
    await runtime.stop();
  });

  it("a Msg whose cell is gone by its turn does not end the process when the host passed no `onError`, and the run keeps going", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = await run(line, {
      interpret: { wait: async () => {} },
    }).ready;
    // `close` is queued, not folded, so the check still reads `open`.
    const closing = runtime.dispatch({ _tag: "close" });
    expect(runtime.send(ping("late"))).toBe("queued");
    await closing;
    await runtime.idle();
    // The default sink rethrows on a macrotask: vitest fails on that throw.
    await nextMacrotask();

    expect(runtime.getState()).toEqual({ _tag: "closed", folded: [] });
    expect(warned).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it.each([
    { store: "no logged store", logged: false },
    { store: "a logged store", logged: true },
  ])("a Msg whose cell is gone by its turn changes no State, and the receiver's `onError` hears of it only from a log: $store", async ({
    logged,
  }) => {
    const store = eventSourcedStore(memoryJournal(), {
      state: anything<LineState>(),
      message: anything<LineMsg>(),
      command: anything<LineCmd>(),
    });
    const heard: { error: unknown; phase: RuntimeErrorPhase }[] = [];
    const runtime = await run(line, {
      ...(logged ? { store } : {}),
      // It does nothing, so a wake may call it again.
      interpret: { wait: recover(async () => {}, { _tag: "repeat" }) },
      onError: (error, { phase }) => void heard.push({ error, phase }),
    }).ready;
    const applied: string[] = [];
    runtime.observe((msg) => void applied.push(msg._tag));

    expect(runtime.send({ _tag: "close" })).toBe("queued");
    expect(runtime.send(ping("late"))).toBe("queued");
    await runtime.idle();

    expect(runtime.getState()).toEqual({ _tag: "closed", folded: [] });
    expect(applied).toEqual(["close"]);
    if (logged) {
      expect(heard).toEqual([
        { error: expect.any(NoCellError), phase: "follow-up" },
      ]);
      expect(heard[0]?.error).toMatchObject({
        msgType: "ping",
        stateName: "closed",
      });
      // The log keeps the Msg and its refusal, and no step applied from it.
      const { records } = await store.readLog();
      expect(records.map(({ record }) => record)).toEqual([
        expect.objectContaining({ _tag: "birth" }),
        expect.objectContaining({ _tag: "message", msg: { _tag: "close" } }),
        expect.objectContaining({ _tag: "applied" }),
        expect.objectContaining({ _tag: "message", msg: ping("late") }),
        expect.objectContaining({
          _tag: "receipt",
          disposition: "rejected",
          failure: expect.objectContaining({ kind: "no_cell" }),
        }),
      ]);
    } else {
      expect(heard).toEqual([]);
    }
    await runtime.stop();
    expect(heard).toHaveLength(logged ? 1 : 0);
  });

  it("a failed save of the receiver reaches its `onError`, and the sender only ever heard `queued`", async () => {
    const disk = new Error("disk full");
    const inner = memoryStore<LineState>();
    let full = false;
    const store: Store<LineState> = {
      load: () => inner.load(),
      save: async (state) => {
        if (full) throw disk;
        await inner.save(state);
      },
      migrate: (raw) => inner.migrate(raw),
    };
    const { runtime, reports } = await openLine(store);
    full = true;

    expect(runtime.send(ping("a"))).toBe("queued");
    await runtime.idle();

    expect(reports).toEqual([disk]);
    full = false;
    await runtime.stop();
  });

  it("on a run with no store, the booting handle has no `send`, during boot or after it, and `ready`'s handle queues", async () => {
    const booting = run(line, { interpret: { wait: async () => {} } });
    expect("send" in booting).toBe(false);

    const runtime = await booting.ready;
    expect("send" in booting).toBe(false);
    expect(await runtime.ready).toBe(runtime);
    expect(runtime.send(ping("a"))).toBe("queued");
    await runtime.idle();
    expect(runtime.getState().folded).toEqual(["a"]);
    await runtime.stop();
  });

  it("on a run whose store is still loading, the booting handle has no `send`, and `ready`'s handle queues", async () => {
    let loaded = (): void => {};
    const loading = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const inner = memoryStore<LineState>();
    const store: Store<LineState> = {
      load: () => loading.then(() => inner.load()),
      save: (state) => inner.save(state),
      migrate: (raw) => inner.migrate(raw),
    };
    const booting = run(line, { store, interpret: { wait: async () => {} } });

    // @ts-expect-error a booting handle has no `send`: wait for `ready`
    expect(() => booting.send(ping("early"))).toThrow(TypeError);

    loaded();
    const runtime = await booting.ready;
    expect(runtime.send(ping("a"))).toBe("queued");
    await runtime.idle();
    expect(runtime.getState().folded).toEqual(["a"]);
    await runtime.stop();
  });

  it("a handle cast past its type throws a TypeError at the call", () => {
    const handBuilt = {} as Run<LineState, LineMsg>;
    expect(() => handBuilt.send(ping("a"))).toThrow(TypeError);
  });

  it("a detached `send` and a spread keep the run they came from", async () => {
    const one = await openLine();
    const two = await openLine();
    const { send } = one.runtime;
    const wrapped = { ...two.runtime, label: "wrapped" };

    expect(send(ping("detached"))).toBe("queued");
    expect(wrapped.send(ping("spread"))).toBe("queued");
    await one.runtime.idle();
    await two.runtime.idle();
    expect(one.runtime.getState().folded).toEqual(["detached"]);
    expect(two.runtime.getState().folded).toEqual(["spread"]);

    await one.runtime.stop();
    expect(send(ping("late"))).toBe("stopped");
    expect(wrapped.send(ping("still open"))).toBe("queued");
    await two.runtime.stop();
  });

  it("reads its own machine's cells: two machines with the same State and Msg types and different cells answer differently", async () => {
    const update: Transitions<LineState, LineMsg, LineCmd> = {
      open: { close: (s) => [{ _tag: "closed", folded: s.folded }, []] },
      closed: {},
    };
    const deaf = defineMachine({
      types: { model: {} as LineState, msg: {} as LineMsg, cmd: {} as LineCmd },
      init: (loaded) => [loaded ?? { _tag: "open", folded: [] }, []],
      update,
    });
    const { runtime: hears } = await openLine();
    const doesNot = await run(deaf, { interpret: { wait: async () => {} } })
      .ready;

    // The same type, so nothing but the run itself can say which cells apply.
    const receivers: readonly Run<LineState, LineMsg>[] = [hears, doesNot];
    expect(receivers.map((r) => r.send(ping("a")))).toEqual([
      "queued",
      "no_cell",
    ]);
    await Promise.all(receivers.map((r) => r.idle()));
    expect(receivers.map((r) => r.getState().folded)).toEqual([["a"], []]);
    await Promise.all(receivers.map((r) => r.stop()));
  });

  it("reads its own State: two runs of one machine in different States answer differently", async () => {
    const { runtime: open } = await openLine();
    const { runtime: closed } = await openLine();
    await closed.dispatch({ _tag: "close" });

    expect(open.send(ping("a"))).toBe("queued");
    expect(closed.send(ping("a"))).toBe("no_cell");
    await open.idle();
    expect(open.getState().folded).toEqual(["a"]);
    expect(closed.getState().folded).toEqual([]);
    await open.stop();
    await closed.stop();
  });

  it("`dispatch` waits for the receiver's handler where `send` has already answered", async () => {
    const { runtime, started, release } = await openLine();
    expect(runtime.send({ _tag: "hold" })).toBe("queued");
    await started;

    let settled = false;
    const waiting = runtime.dispatch(ping("behind")).then(() => {
      settled = true;
    });
    await nextMacrotask();
    expect(settled).toBe(false);

    release();
    await within(waiting);
    expect(runtime.getState().folded).toEqual(["behind"]);
    await runtime.stop();
  });

  it("a handler that stops its own run hears `stopped` from then on, and the Msg already in line still folds", async () => {
    const answers: TellAnswer[] = [];
    const reports: unknown[] = [];
    let stopping: Promise<void> | undefined;
    const runtime: Run<LineState, LineMsg> = await run(line, {
      onError: (error) => void reports.push(error),
      interpret: {
        wait: async () => {
          // Past an await, so the engine counts this handler as in flight.
          await Promise.resolve();
          answers.push(runtime.send(ping("before")));
          // Not awaited: `stop()` waits for this very handler.
          stopping = runtime.stop();
          answers.push(runtime.send(ping("after")));
        },
      },
    }).ready;

    await within(runtime.dispatch({ _tag: "hold" }));
    await within(stopping ?? Promise.reject(new Error("never stopped")));

    expect(answers).toEqual(["queued", "stopped"]);
    expect(runtime.getState().folded).toEqual(["before"]);
    expect(reports).toEqual([expect.any(RuntimeDiscardedError)]);
  });

  it("a host that stops the run from outside gets the same: `stopped` at the call, and the Msg already in line still folds", async () => {
    const { runtime, started, release, reports } = await openLine();
    expect(runtime.send({ _tag: "hold" })).toBe("queued");
    await started;
    expect(runtime.send(ping("before"))).toBe("queued");

    const stopping = runtime.stop();
    expect(runtime.send(ping("after"))).toBe("stopped");
    release();
    await within(stopping);

    expect(runtime.getState().folded).toEqual(["before"]);
    expect(reports).toEqual([expect.any(RuntimeDiscardedError)]);
  });
});

/** Resolves once `count` calls have arrived, so a test can hold them together. */
const rendezvous = (count: number) => {
  let arrived = 0;
  let open = () => {};
  const all = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived === count) open();
    return all;
  };
};

describe("send between busy machines", { timeout: 2 * LIMIT_MS }, () => {
  it("a parent held in its own handler takes three children's results at once, in the order they were sent, and each child goes on", async () => {
    const { runtime: parent, started, release } = await openLine();
    expect(parent.send({ _tag: "hold" })).toBe("queued");
    await started;

    const sent: string[] = [];
    const children = await Promise.all(
      ["a", "b", "c"].map(
        async (id) =>
          await run(line, {
            interpret: {
              wait: async () => {
                for (const n of [1, 2]) {
                  const name = `${id}${n}`;
                  expect(parent.send(ping(name))).toBe("queued");
                  sent.push(name);
                  await Promise.resolve();
                }
              },
            },
          }).ready,
      ),
    );
    for (const child of children) child.send({ _tag: "hold" });
    for (const child of children) child.send(ping("next"));

    // Each child's handler returned and its next Msg folded: none of them
    // waited for the parent, which is still held.
    await within(Promise.all(children.map((child) => child.idle())));
    expect(children.map((child) => child.getState().folded)).toEqual([
      ["next"],
      ["next"],
      ["next"],
    ]);
    expect(sent).toHaveLength(6);
    expect(parent.getState().folded).toEqual([]);

    release();
    await within(parent.idle());
    expect(parent.getState().folded).toEqual(sent);
    for (const id of ["a", "b", "c"]) {
      expect(sent.filter((name) => name.startsWith(id))).toEqual([
        `${id}1`,
        `${id}2`,
      ]);
    }
    await Promise.all([parent, ...children].map((r) => r.stop()));
  });

  it("two handlers send to each other before either returns, and both Msgs fold", async () => {
    const runs = new Map<string, Run<LineState, LineMsg>>();
    const answers: TellAnswer[] = [];
    // Both handlers are inside at once, and neither leaves until both have sent.
    const bothIn = rendezvous(2);
    const bothSent = rendezvous(2);
    const open = async (self: string, other: string) => {
      const runtime = await run(line, {
        interpret: {
          wait: async () => {
            await bothIn();
            const peer = runs.get(other);
            if (peer === undefined) throw new Error(`no run ${other}`);
            answers.push(peer.send(ping(`from ${self}`)));
            await bothSent();
          },
        },
      }).ready;
      runs.set(self, runtime);
      return runtime;
    };
    const left = await open("left", "right");
    const right = await open("right", "left");

    left.send({ _tag: "hold" });
    right.send({ _tag: "hold" });
    await within(Promise.all([left.idle(), right.idle()]));
    await within(Promise.all([left.idle(), right.idle()]));

    expect(answers).toEqual(["queued", "queued"]);
    expect(left.getState().folded).toEqual(["from right"]);
    expect(right.getState().folded).toEqual(["from left"]);
    await Promise.all([left.stop(), right.stop()]);
  });

  it("a parent that closes before a queued result's turn drops it, and the children go on", async () => {
    const { runtime: parent, started, release, reports } = await openLine();
    parent.send({ _tag: "hold" });
    await started;
    expect(parent.send(ping("in time"))).toBe("queued");
    expect(parent.send({ _tag: "close" })).toBe("queued");
    const child = await run(line, {
      interpret: {
        wait: async () => {
          // The parent is still `open` when asked, and closed by this Msg's turn.
          expect(parent.send(ping("too late"))).toBe("queued");
        },
      },
    }).ready;
    await within(child.dispatch({ _tag: "hold" }));

    release();
    await within(parent.idle());
    expect(parent.getState()).toEqual({ _tag: "closed", folded: ["in time"] });
    expect(reports).toEqual([]);

    child.send(ping("next"));
    await within(child.idle());
    expect(child.getState().folded).toEqual(["next"]);
    await Promise.all([parent.stop(), child.stop()]);
  });
});
