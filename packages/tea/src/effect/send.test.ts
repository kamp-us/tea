/**
 * `send` on the Effect engine (#639): it queues and returns, so machines that
 * answer each other from Cmd handlers keep moving. `children.test.ts` holds
 * what `send` does inside `spawn`'s `notify`; this file holds its own promise.
 */

import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Scope,
} from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  type ShopMsg,
  shop,
  type WarehouseMsg,
  warehouse,
} from "../../examples/checkout-and-warehouse-promise";
import {
  type LineCmd,
  type LineMsg,
  type LineState,
  line,
  ping,
  type RingChildMsg,
  type RingChildState,
  type RingParentMsg,
  ringChild,
  ringParent,
} from "../__fixtures__/answering-machines";
import {
  defineMachine,
  IdentityDropNotice,
  NoCellError,
  type RuntimeErrorPhase,
  replay,
  type Store,
  type Transitions,
} from "../index";
import { memoryJournal, memoryStore } from "../mem";
import { eventSourcedStore } from "../persistence";
import { run as runPromise } from "../promise";
import { RuntimeDiscardedError } from "../runtime-types";
import {
  type EffectRun,
  recover,
  run,
  runIn,
  spawn,
  stop,
  type TellAnswer,
} from "./index";

const ROUNDS = 100;

/** A macrotask later: past the default sink's `setTimeout(0)` rethrow. */
const nextMacrotask = Effect.promise(
  () => new Promise((resolve) => setTimeout(resolve, 5)),
);

/** A schema that takes any value as a `T`: these runs write only their own. */
const anything = <T>() => ({
  safeParse: (data: unknown) => ({ success: true as const, data: data as T }),
});

/** What a run's own error sink heard. */
type Heard = { readonly error: unknown; readonly phase: RuntimeErrorPhase };

/** Run `body` in a scope of its own, and fail if it is still going after 10 s. */
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(
    body.pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.orDie),
  );

/** A `line` run whose handler is `wait`, in the scope around it. */
const bootLine = (wait: Effect.Effect<unknown> = Effect.void) =>
  Effect.flatMap(
    run(line, { interpret: { wait: () => Effect.asVoid(wait) } }),
    (booting) => booting.ready,
  );

/** Resolves once `count` fibers have arrived, so a test can hold them together. */
const rendezvous = (count: number) => {
  const all = Deferred.makeUnsafe<void>();
  let arrived = 0;
  return Effect.suspend(() => {
    arrived += 1;
    return arrived === count
      ? Deferred.succeed(all, undefined)
      : Deferred.await(all);
  });
};

/** A `line` run in its own scope, with a `wait` handler the test releases. */
const openLine = (store?: Store<LineState>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const reports: Heard[] = [];
    const entered = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const runtime = yield* (yield* run(line, {
      store,
      onError: (error, { phase }) => void reports.push({ error, phase }),
      interpret: {
        wait: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as([] as readonly LineMsg[]),
          ),
      },
    }).pipe(Scope.provide(scope))).ready;
    return {
      scope,
      reports,
      entered,
      release: Deferred.succeed(gate, undefined),
      runtime,
    };
  });

// One timeout for the file: the ring test's `done()` limits are 10 seconds each.
describe("send on the Effect engine", { timeout: 20_000 }, () => {
  it("one parent and three spawned children answering each other from Cmd handlers, 100 round trips each: all finish, and each log replays to the same State", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const parentScope = yield* Scope.make();
        const ids = ["a", "b", "c"];
        const parent = ringParent(ids, ROUNDS);
        const finished = (state: { readonly _tag: string }) =>
          state._tag === "finished";

        interface Child {
          readonly machine: ReturnType<typeof ringChild>;
          readonly run: EffectRun<RingChildState, RingChildMsg>;
          readonly log: RingChildMsg[];
          readonly scope: Scope.Closeable;
        }
        const children = new Map<string, Child>();

        const parentLog: RingParentMsg[] = [];
        const parentRun = yield* (yield* run(parent, {
          terminal: finished,
          interpret: {
            answer_back: (cmd) =>
              Effect.suspend(() => {
                const child = children.get(cmd.id);
                if (child === undefined) return Effect.die(`no ${cmd.id}`);
                return child.run.send({ _tag: "answer", round: cmd.round });
              }).pipe(Effect.as([] as readonly never[])),
          },
        }).pipe(Scope.provide(parentScope))).ready;
        parentRun.observe((msg) => void parentLog.push(msg));

        const stopNotices: string[] = [];
        for (const id of ids) {
          const machine = ringChild(id, ROUNDS);
          yield* spawn(parentScope, {
            start: (scope) =>
              Effect.gen(function* () {
                const booting = yield* run(machine, {
                  terminal: finished,
                  interpret: {
                    report: (cmd) =>
                      parentRun
                        .send({
                          _tag: "child_result",
                          id: cmd.id,
                          round: cmd.round,
                        })
                        .pipe(Effect.as([] as readonly never[])),
                  },
                });
                const childRun = yield* booting.ready;
                const log: RingChildMsg[] = [];
                childRun.observe((msg) => void log.push(msg));
                return { machine, run: childRun, log, scope } satisfies Child;
              }),
            enrol: (child) => Effect.sync(() => children.set(id, child)),
            remove: Effect.sync(() => children.delete(id)),
            notify: Effect.sync(() => stopNotices.push(id)),
          });
        }

        const all = [...children.values()];
        for (const child of all) {
          expect(yield* child.run.send({ _tag: "begin" })).toBe("queued");
        }

        const parentFinal = yield* parentRun
          .done()
          .pipe(Effect.timeout("10 seconds"));
        const expected = { a: ROUNDS, b: ROUNDS, c: ROUNDS };
        expect(parentFinal).toEqual({ _tag: "finished", reports: expected });
        expect(replay(parent, { msgs: parentLog, ctx: {} }).state).toEqual(
          parentFinal,
        );

        for (const child of all) {
          const childFinal = yield* child.run
            .done()
            .pipe(Effect.timeout("10 seconds"));
          expect(childFinal).toEqual({ _tag: "finished", answered: ROUNDS });
          expect(child.log).toHaveLength(ROUNDS + 1);
          expect(
            replay(child.machine, { msgs: child.log, ctx: {} }).state,
          ).toEqual(childFinal);
          yield* stop(child.scope);
        }
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(stopNotices.sort()).toEqual(ids)),
        );
        yield* Scope.close(parentScope, Exit.void);
      }),
    );
  });

  it("returns before the receiver's step runs: with its handler held, `send` has answered and the Msg folds once it is released", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime, entered, release } = yield* openLine();
        const held = yield* Effect.forkChild(
          runtime.dispatch({ _tag: "hold" }),
          { startImmediately: true },
        );
        yield* Deferred.await(entered);

        expect(yield* runtime.send(ping("a"))).toBe("queued");
        yield* nextMacrotask;
        expect(runtime.getState().folded).toEqual([]);

        yield* release;
        yield* Fiber.await(held);
        yield* runtime.idle();
        expect(runtime.getState().folded).toEqual(["a"]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("sends from one sender fold in the order they were sent, behind a held handler", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime, entered, release } = yield* openLine();
        const held = yield* Effect.forkChild(
          runtime.dispatch({ _tag: "hold" }),
          { startImmediately: true },
        );
        yield* Deferred.await(entered);

        const names = Array.from({ length: 50 }, (_, i) => `n${i}`);
        for (const name of names) yield* runtime.send(ping(name));

        yield* release;
        yield* Fiber.await(held);
        yield* runtime.idle();
        expect(runtime.getState().folded).toEqual(names);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("sends from inside one Cmd handler fold in the order the handler sent them", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const receiver = yield* (yield* run(line, {
          interpret: { wait: () => Effect.succeed([] as readonly LineMsg[]) },
        }).pipe(Scope.provide(scope))).ready;
        const names = ["first", "second", "third"];
        const sender = yield* (yield* run(line, {
          interpret: {
            wait: () =>
              Effect.forEach(names, (name) => receiver.send(ping(name))).pipe(
                Effect.as([] as readonly LineMsg[]),
              ),
          },
        }).pipe(Scope.provide(scope))).ready;

        yield* sender.dispatch({ _tag: "hold" });
        yield* receiver.idle();

        expect(receiver.getState().folded).toEqual(names);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("answers `stopped` for a run that has stopped, and for one that is stopping", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime, entered, release } = yield* openLine();
        yield* Effect.forkChild(runtime.dispatch({ _tag: "hold" }), {
          startImmediately: true,
        });
        yield* Deferred.await(entered);

        const stopping = yield* Effect.forkChild(runtime.stop(), {
          startImmediately: true,
        });
        expect(yield* runtime.send(ping("while stopping"))).toBe("stopped");

        yield* release;
        yield* Fiber.await(stopping);
        expect(yield* runtime.send(ping("after"))).toBe("stopped");
        expect(runtime.getState().folded).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("answers `stopped` once the run's scope has closed, whatever its State", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime } = yield* openLine();
        yield* runtime.dispatch({ _tag: "close" });
        yield* Scope.close(scope, Exit.void);
        expect(yield* runtime.send(ping("a"))).toBe("stopped");
      }),
    );
  });

  it("answers `no_cell` when the current State has no cell, and sends nothing", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime, reports } = yield* openLine();
        const seen: string[] = [];
        runtime.observe((msg) => void seen.push(msg._tag));
        yield* runtime.dispatch({ _tag: "close" });

        expect(yield* runtime.send(ping("a"))).toBe("no_cell");
        yield* runtime.idle();

        expect(seen).toEqual(["close"]);
        expect(reports).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("a Msg whose cell is gone by its turn does not end the process when the host passed no `onError`, and nothing is logged", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const runtime = yield* (yield* run(line, {
            interpret: { wait: () => Effect.succeed([] as readonly LineMsg[]) },
          }).pipe(Scope.provide(scope))).ready;
          // `close` is queued, not folded, so the check still reads `open`.
          const closing = yield* Effect.forkChild(
            runtime.dispatch({ _tag: "close" }),
            { startImmediately: true },
          );
          expect(yield* runtime.send(ping("late"))).toBe("queued");
          yield* Fiber.await(closing);
          yield* runtime.idle();
          // The default sink rethrows on a macrotask: vitest fails on that throw.
          yield* nextMacrotask;

          expect(runtime.getState()).toEqual({ _tag: "closed", folded: [] });
          yield* Scope.close(scope, Exit.void);
        }),
      );
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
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
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scope, runtime, reports } = yield* openLine(store);
        full = true;

        expect(yield* runtime.send(ping("a"))).toBe("queued");
        yield* runtime.idle();

        expect(reports).toEqual([{ error: disk, phase: "follow-up" }]);
        full = false;
        yield* Scope.close(scope, Exit.void);
      }),
    );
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
    const heard: Heard[] = [];
    await live(
      Effect.gen(function* () {
        const runtime = yield* (yield* run(line, {
          ...(logged ? { store } : {}),
          // It does nothing, so a wake may call it again.
          interpret: { wait: recover(() => Effect.void, { _tag: "repeat" }) },
          onError: (error, { phase }) => void heard.push({ error, phase }),
        })).ready;
        const applied: string[] = [];
        runtime.observe((msg) => void applied.push(msg._tag));

        expect(yield* runtime.send({ _tag: "close" })).toBe("queued");
        expect(yield* runtime.send(ping("late"))).toBe("queued");
        yield* runtime.idle();

        expect(runtime.getState()).toEqual({ _tag: "closed", folded: [] });
        expect(applied).toEqual(["close"]);
      }),
    );
    if (!logged) {
      expect(heard).toEqual([]);
      return;
    }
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
  });

  it("nothing is checked or queued until the Effect runs: one made before a stop answers `stopped` after it", async () => {
    await live(
      Effect.gen(function* () {
        const { scope, runtime } = yield* openLine();
        const made = runtime.send(ping("made early"));
        yield* runtime.idle();
        expect(runtime.getState().folded).toEqual([]);

        yield* runtime.stop();
        expect(yield* made).toBe("stopped");
        expect(runtime.getState().folded).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("one Effect reads the State each time it runs, and sends once per run", async () => {
    await live(
      Effect.gen(function* () {
        const runtime = yield* bootLine();
        const made = runtime.send(ping("again"));
        expect([yield* made, yield* made]).toEqual(["queued", "queued"]);
        yield* runtime.dispatch({ _tag: "close" });
        expect(yield* made).toBe("no_cell");
        expect(runtime.getState().folded).toEqual(["again", "again"]);
      }),
    );
  });

  it("the booting handle has no `send`, during boot or after it, and `ready` always gives the one run that has", async () => {
    await live(
      Effect.gen(function* () {
        const loading = yield* Deferred.make<void>();
        const inner = memoryStore<LineState>();
        const store: Store<LineState> = {
          load: () =>
            Effect.runPromise(Deferred.await(loading)).then(() => inner.load()),
          save: (state) => inner.save(state),
          migrate: (raw) => inner.migrate(raw),
        };
        const booting = yield* run(line, {
          store,
          interpret: { wait: () => Effect.void },
        });
        // @ts-expect-error a booting handle has no `send`: wait for `ready`
        expect(() => booting.send(ping("early"))).toThrow(TypeError);

        yield* Deferred.succeed(loading, undefined);
        const runtime = yield* booting.ready;
        expect("send" in booting).toBe(false);
        expect(yield* booting.ready).toBe(runtime);
        expect(yield* runtime.ready).toBe(runtime);
        expect(yield* runtime.send(ping("a"))).toBe("queued");
        yield* runtime.idle();
        expect(runtime.getState().folded).toEqual(["a"]);
      }),
    );
  });

  it("a handle cast past its type throws a TypeError at the call, before there is an Effect", () => {
    const handBuilt = {} as EffectRun<LineState, LineMsg>;
    expect(() => handBuilt.send(ping("a"))).toThrow(TypeError);
  });

  it("a detached `send` and a spread keep the run they came from", async () => {
    await live(
      Effect.gen(function* () {
        const one = yield* bootLine();
        const two = yield* bootLine();
        const { send } = one;
        const wrapped = { ...two, label: "wrapped" };

        expect(yield* send(ping("detached"))).toBe("queued");
        expect(yield* wrapped.send(ping("spread"))).toBe("queued");
        yield* one.idle();
        yield* two.idle();
        expect(one.getState().folded).toEqual(["detached"]);
        expect(two.getState().folded).toEqual(["spread"]);

        yield* one.stop();
        expect(yield* send(ping("late"))).toBe("stopped");
        expect(yield* wrapped.send(ping("still open"))).toBe("queued");
      }),
    );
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
    await live(
      Effect.gen(function* () {
        const hears = yield* bootLine();
        const doesNot = yield* (yield* run(deaf, {
          interpret: { wait: () => Effect.void },
        })).ready;

        // The same type, so nothing but the run itself can say which cells apply.
        const receivers: readonly EffectRun<LineState, LineMsg>[] = [
          hears,
          doesNot,
        ];
        expect(
          yield* Effect.forEach(receivers, (r) => r.send(ping("a"))),
        ).toEqual(["queued", "no_cell"]);
        yield* Effect.forEach(receivers, (r) => r.idle());
        expect(receivers.map((r) => r.getState().folded)).toEqual([["a"], []]);
      }),
    );
  });

  it("reads its own State: two runs of one machine in different States answer differently", async () => {
    await live(
      Effect.gen(function* () {
        const open = yield* bootLine();
        const closed = yield* bootLine();
        yield* closed.dispatch({ _tag: "close" });

        expect(yield* open.send(ping("a"))).toBe("queued");
        expect(yield* closed.send(ping("a"))).toBe("no_cell");
        yield* open.idle();
        expect(open.getState().folded).toEqual(["a"]);
        expect(closed.getState().folded).toEqual([]);
      }),
    );
  });

  it("`dispatch` waits for the receiver's handler where `send` has already answered", async () => {
    await live(
      Effect.gen(function* () {
        const { scope, runtime, entered, release } = yield* openLine();
        expect(yield* runtime.send({ _tag: "hold" })).toBe("queued");
        yield* Deferred.await(entered);

        let settled = false;
        const waiting = yield* Effect.forkChild(
          runtime.dispatch(ping("behind")).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                settled = true;
              }),
            ),
          ),
          { startImmediately: true },
        );
        yield* nextMacrotask;
        expect(settled).toBe(false);

        yield* release;
        yield* Fiber.join(waiting);
        expect(runtime.getState().folded).toEqual(["behind"]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("a handler that stops its own run hears `stopped` from then on, and the Msg already in line still folds", async () => {
    const answers: TellAnswer[] = [];
    const reports: unknown[] = [];
    await live(
      Effect.gen(function* () {
        const stopping = yield* Deferred.make<Fiber.Fiber<void>>();
        const runtime: EffectRun<LineState, LineMsg> = yield* (yield* run(
          line,
          {
            onError: (error) => void reports.push(error),
            interpret: {
              // Uninterruptible, or `stop()` ends the handler before it can ask.
              wait: () =>
                Effect.gen(function* () {
                  yield* nextMacrotask;
                  answers.push(yield* runtime.send(ping("before")));
                  // Not awaited: `stop()` waits for this very handler.
                  const fiber = yield* Effect.forkDetach(runtime.stop(), {
                    startImmediately: true,
                  });
                  answers.push(yield* runtime.send(ping("after")));
                  yield* Deferred.succeed(stopping, fiber);
                }).pipe(Effect.uninterruptible),
            },
          },
        )).ready;

        expect(yield* runtime.send({ _tag: "hold" })).toBe("queued");
        yield* Fiber.join(yield* Deferred.await(stopping));

        expect(answers).toEqual(["queued", "stopped"]);
        expect(runtime.getState().folded).toEqual(["before"]);
        expect(reports).toEqual([expect.any(RuntimeDiscardedError)]);
      }),
    );
  });

  it("a host that stops the run from outside interrupts the handler: `stopped` at the call, and the Msg already in line still folds", async () => {
    await live(
      Effect.gen(function* () {
        const { scope, runtime, entered, reports } = yield* openLine();
        expect(yield* runtime.send({ _tag: "hold" })).toBe("queued");
        yield* Deferred.await(entered);
        expect(yield* runtime.send(ping("before"))).toBe("queued");

        const stopping = yield* Effect.forkChild(runtime.stop(), {
          startImmediately: true,
        });
        expect(yield* runtime.send(ping("after"))).toBe("stopped");
        yield* Fiber.join(stopping);

        expect(runtime.getState().folded).toEqual(["before"]);
        // An interrupted handler is over at once, so none was left in flight.
        expect(reports).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("a Msg is the receiver's once queued: closing the sender's scope takes nothing back", async () => {
    await live(
      Effect.gen(function* () {
        const { scope, runtime, entered, release } = yield* openLine();
        yield* runtime.send({ _tag: "hold" });
        yield* Deferred.await(entered);

        const senderScope = yield* Scope.make();
        const sender = yield* bootLine(
          runtime.send(ping("from a closed sender")),
        ).pipe(Scope.provide(senderScope));
        yield* sender.dispatch({ _tag: "hold" });
        yield* Scope.close(senderScope, Exit.void);
        expect(yield* sender.send(ping("a"))).toBe("stopped");

        yield* release;
        yield* runtime.idle();
        expect(runtime.getState().folded).toEqual(["from a closed sender"]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("a `runIn` run's handler sends to a ready run, and its own handle has no `send`", async () => {
    const managed = ManagedRuntime.make(Layer.empty);
    try {
      await live(
        Effect.gen(function* () {
          const receiver = yield* bootLine();
          const answers: TellAnswer[] = [];
          const hosted = runIn(managed)(line, {
            ctx: undefined,
            interpret: {
              wait: () =>
                Effect.map(receiver.send(ping("from runIn")), (answer) => {
                  answers.push(answer);
                }),
            },
          });
          expect("send" in hosted).toBe(false);
          const ready = yield* Effect.promise(() => hosted.ready);
          expect("send" in ready).toBe(false);

          yield* Effect.promise(() => hosted.dispatch({ _tag: "hold" }));
          yield* receiver.idle();
          expect(answers).toEqual(["queued"]);
          expect(receiver.getState().folded).toEqual(["from runIn"]);
          yield* Effect.promise(() => hosted.stop());
        }),
      );
    } finally {
      await managed.dispose();
    }
  });
});

describe("send between busy machines", { timeout: 20_000 }, () => {
  it("a parent held in its own handler takes three children's results at once, in the order they were sent, and each child goes on", async () => {
    await live(
      Effect.gen(function* () {
        const { scope, runtime: parent, entered, release } = yield* openLine();
        expect(yield* parent.send({ _tag: "hold" })).toBe("queued");
        yield* Deferred.await(entered);

        const sent: string[] = [];
        const ids = ["a", "b", "c"];
        const children = yield* Effect.forEach(ids, (id) =>
          bootLine(
            Effect.forEach([`${id}1`, `${id}2`], (name) =>
              Effect.gen(function* () {
                expect(yield* parent.send(ping(name))).toBe("queued");
                sent.push(name);
                yield* Effect.yieldNow;
              }),
            ),
          ),
        );
        for (const child of children) yield* child.send({ _tag: "hold" });
        for (const child of children) yield* child.send(ping("next"));

        // Each child's handler returned and its next Msg folded: none of them
        // waited for the parent, which is still held.
        yield* Effect.forEach(children, (child) => child.idle());
        expect(children.map((child) => child.getState().folded)).toEqual([
          ["next"],
          ["next"],
          ["next"],
        ]);
        expect(sent).toHaveLength(6);
        expect(parent.getState().folded).toEqual([]);

        yield* release;
        yield* parent.idle();
        expect(parent.getState().folded).toEqual(sent);
        for (const id of ids) {
          expect(sent.filter((name) => name.startsWith(id))).toEqual([
            `${id}1`,
            `${id}2`,
          ]);
        }
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("two handlers send to each other before either returns, and both Msgs fold", async () => {
    await live(
      Effect.gen(function* () {
        const runs = new Map<string, EffectRun<LineState, LineMsg>>();
        const answers: TellAnswer[] = [];
        // Both handlers are inside at once, and neither leaves until both sent.
        const bothIn = rendezvous(2);
        const bothSent = rendezvous(2);
        const open = (self: string, other: string) =>
          bootLine(
            Effect.gen(function* () {
              yield* bothIn;
              const peer = runs.get(other);
              if (peer === undefined) return yield* Effect.die(`no ${other}`);
              answers.push(yield* peer.send(ping(`from ${self}`)));
              yield* bothSent;
            }),
          ).pipe(
            Effect.tap((ready) => Effect.sync(() => runs.set(self, ready))),
          );
        const left = yield* open("left", "right");
        const right = yield* open("right", "left");

        yield* left.send({ _tag: "hold" });
        yield* right.send({ _tag: "hold" });
        for (const _ of ["the handlers", "what they sent"]) {
          yield* left.idle();
          yield* right.idle();
        }

        expect(answers).toEqual(["queued", "queued"]);
        expect(left.getState().folded).toEqual(["from right"]);
        expect(right.getState().folded).toEqual(["from left"]);
      }),
    );
  });

  it("a parent that closes before a queued result's turn drops it, and the child goes on", async () => {
    await live(
      Effect.gen(function* () {
        const {
          scope,
          runtime: parent,
          entered,
          release,
          reports,
        } = yield* openLine();
        yield* parent.send({ _tag: "hold" });
        yield* Deferred.await(entered);
        expect(yield* parent.send(ping("in time"))).toBe("queued");
        expect(yield* parent.send({ _tag: "close" })).toBe("queued");
        const answers: TellAnswer[] = [];
        const child = yield* bootLine(
          // The parent is still `open` when asked, and closed by this Msg's turn.
          Effect.map(parent.send(ping("too late")), (answer) => {
            answers.push(answer);
          }),
        );
        yield* child.dispatch({ _tag: "hold" });
        expect(answers).toEqual(["queued"]);

        yield* release;
        yield* parent.idle();
        expect(parent.getState()).toEqual({
          _tag: "closed",
          folded: ["in time"],
        });
        expect(reports).toEqual([]);

        yield* child.send(ping("next"));
        yield* child.idle();
        expect(child.getState().folded).toEqual(["next"]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });
});

describe(
  "send and a request that is still pending",
  { timeout: 20_000 },
  () => {
    it.each([
      { answer: "order_packed", ends: "packed" },
      { answer: "warehouse_closed", ends: "refused" },
    ] as const)("`dispatch` settles with the order still pending, and only that order's own $answer resolves it", async ({
      answer,
      ends,
    }) => {
      const asked: string[] = [];
      const heard: Heard[] = [];
      await live(
        Effect.gen(function* () {
          const shopRun = yield* (yield* run(shop, {
            interpret: {
              // A warehouse that took the order and has not answered.
              ask_warehouse: (cmd) =>
                Effect.sync(() => void asked.push(cmd.orderId)),
            },
            onError: (error, { phase }) => void heard.push({ error, phase }),
          })).ready;
          const waiting = { _tag: "waiting", orderId: "o-1" };

          yield* shopRun.dispatch({ _tag: "place", orderId: "o-1" });
          expect(asked).toEqual(["o-1"]);
          expect(shopRun.getState()).toEqual(waiting);

          expect(yield* shopRun.send({ _tag: answer, orderId: "o-2" })).toBe(
            "queued",
          );
          yield* shopRun.idle();
          expect(shopRun.getState()).toEqual(waiting);
          expect(heard).toEqual([
            { error: expect.any(IdentityDropNotice), phase: "identity-drop" },
          ]);

          yield* shopRun.send({ _tag: answer, orderId: "o-1" });
          yield* shopRun.idle();
          expect(shopRun.getState()).toEqual({ _tag: ends, orderId: "o-1" });
          expect(heard).toHaveLength(1);
        }),
      );
    });

    it("a shop on the Effect engine and a warehouse on the Promise engine answer each other", async () => {
      await live(
        Effect.gen(function* () {
          const packed = yield* Deferred.make<void>();
          const warehouseRun = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                runPromise(warehouse, {
                  interpret: {
                    report_packed: async (cmd) => {
                      const answer = await Effect.runPromise(
                        shopRun.send({
                          _tag: "order_packed",
                          orderId: cmd.orderId,
                        }),
                      );
                      expect(answer).toBe("queued");
                    },
                  },
                }).ready,
            ),
            (ready) => Effect.promise(() => ready.stop()),
          );
          const toWarehouse: (msg: WarehouseMsg) => TellAnswer =
            warehouseRun.send;
          const shopRun = yield* (yield* run(shop, {
            interpret: {
              ask_warehouse: (cmd) =>
                Effect.sync(() => {
                  expect(
                    toWarehouse({ _tag: "pack", orderId: cmd.orderId }),
                  ).toBe("queued");
                }),
            },
          })).ready;
          shopRun.observe((_msg, state) => {
            if (state._tag === "packed") Deferred.doneUnsafe(packed, Exit.void);
          });

          // The page's callback names `place`, so the shipping replies stay private.
          const checkout: (
            msg: Extract<ShopMsg, { _tag: "place" }>,
          ) => Effect.Effect<TellAnswer> = shopRun.send;
          void (() => {
            // @ts-expect-error a shipping reply is not the page's to send
            checkout({ _tag: "order_packed", orderId: "o-1" });
          });
          yield* checkout({ _tag: "place", orderId: "o-1" });
          yield* Deferred.await(packed);
          expect(shopRun.getState()).toEqual({
            _tag: "packed",
            orderId: "o-1",
          });
          expect(warehouseRun.getState()).toEqual({ packed: ["o-1"] });
        }),
      );
    });
  },
);
