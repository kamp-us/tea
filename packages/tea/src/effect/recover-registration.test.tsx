// @vitest-environment happy-dom
/**
 * A run on a log store asks every cell how it recovers, before it reads the log
 * or calls a handler. These are the shapes a cell can arrive in: bare, wrapped,
 * behind a proxy, from React, from JavaScript.
 */
import { Effect } from "effect";
import { act, Component, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  BuildService,
  buildKey,
  deskMachine,
  deskStore,
  type StartBuild,
} from "../__fixtures__/build-desk";
import { defineMachine } from "../index";
import type { Journal } from "../internal/journal";
import { memoryJournal, memoryStore } from "../mem";
import { eventSourcedStore } from "../persistence";
import * as promise from "../promise";
import { useMachine } from "../react";
import * as effect from "./index";

/** A journal that counts the reads and writes made through it. */
function counted() {
  const base = memoryJournal();
  let calls = 0;
  const journal: Journal = {
    ...base,
    read: (...args) => {
      calls += 1;
      return base.read(...args);
    },
    append: (...args) => {
      calls += 1;
      return base.append(...args);
    },
  };
  return { journal, calls: () => calls };
}

/** The JavaScript caller's `run`: no types between the table and the engine. */
const jsRun = promise.run as unknown as (
  machine: unknown,
  opts: object,
) => {
  ready: Promise<{
    dispatch(msg: object): Promise<void>;
    stop(): Promise<void>;
  }>;
};

// A machine whose Cmd is hand-written: no `cmds` list names it.
type Post = { readonly _tag: "post" };
const plain = defineMachine({
  types: {
    model: {} as { n: number },
    msg: {} as { _tag: "go" },
    cmd: {} as Post,
  },
  init: () => [{ n: 0 }, []],
  update: { go: (s) => [{ n: s.n + 1 }, [{ _tag: "post" }]] },
});
const plainStore = (journal: Journal) =>
  eventSourcedStore(journal, {
    state: z.object({ n: z.number() }),
    message: z.object({ _tag: z.literal("go") }),
    command: z.object({ _tag: z.literal("post") }),
  });
const getOnly = (table: Record<string, unknown>) =>
  new Proxy({}, { get: (_t, key) => table[key as string] });

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("a missing declaration is refused at start", () => {
  const MISSING =
    /"start_build" does not say what a restart may do.*handler was not called.*start_build: recover\(handler, choice\).*"repeat".*"receipt".*"query".*"hold".*outermost/s;

  it("Promise: names the operation, what is missing and where it goes, with nothing read and nothing run", () => {
    const { journal, calls } = counted();
    const start_build = vi.fn();
    expect(() =>
      jsRun(deskMachine(), {
        store: deskStore(journal),
        interpret: { start_build },
      }),
    ).toThrow(MISSING);
    expect([calls(), start_build.mock.calls.length]).toEqual([0, 0]);
  });

  it("Effect: the same refusal, as a defect", async () => {
    const { journal, calls } = counted();
    const start = effect.run as unknown as (
      m: unknown,
      o: object,
    ) => Effect.Effect<unknown>;
    await expect(
      Effect.runPromise(
        Effect.scoped(
          start(deskMachine(), {
            store: deskStore(journal),
            interpret: { start_build: () => Effect.succeed({ build: "b" }) },
          }),
        ),
      ),
    ).rejects.toThrow(MISSING);
    expect(calls()).toBe(0);
  });

  it("a hand-written cell is found by its own key, and every missing cell is named at once", () => {
    expect(() =>
      jsRun(plain, {
        store: plainStore(memoryJournal()),
        interpret: { post: async () => {}, other: async () => {} },
      }),
    ).toThrow(/"post", "other" do not say/);
  });

  it("a cell its table does not enumerate is found too", () => {
    const { journal, calls } = counted();
    const post = vi.fn();
    expect(() =>
      jsRun(plain, {
        store: plainStore(journal),
        interpret: Object.defineProperty({}, "post", { value: post }),
      }),
    ).toThrow(/"post" does not say/);
    expect([calls(), post.mock.calls.length]).toEqual([0, 0]);
  });

  it("a cell declared with another installed copy of tea is read by this one", async () => {
    vi.resetModules();
    const other = await import("../promise");
    expect(other.recover).not.toBe(promise.recover);
    const service = new BuildService();
    const live = await jsRun(deskMachine(), {
      store: deskStore(memoryJournal()),
      interpret: {
        start_build: other.recover(
          async (cmd: StartBuild) => service.start(buildKey(cmd), cmd),
          { _tag: "receipt", key: buildKey },
        ),
      },
    }).ready;
    await live.dispatch({ _tag: "ask", request: "A", commit: "C" });
    expect(service.writes).toEqual(["A/C"]);
    await live.stop();
  });

  it("a declaration written by hand is held to the same shape", () => {
    const cell = Object.assign(async () => {}, {
      [Symbol.for("@kampus/tea:recovery")]: { _tag: "receipt" },
    });
    const { journal, calls } = counted();
    expect(() =>
      jsRun(plain, { store: plainStore(journal), interpret: { post: cell } }),
    ).toThrow(/needs `key`, a function/);
    expect(calls()).toBe(0);
  });

  it("a wrapper loses the declaration, and carries it with Object.assign when it changes nothing", async () => {
    const service = new BuildService();
    const cell = promise.recover(
      async (cmd: StartBuild) => service.start(buildKey(cmd), cmd),
      { _tag: "receipt", key: buildKey },
    );
    const wrapped = (cmd: StartBuild, ctx: unknown) => cell(cmd, ctx);
    const start = (start_build: unknown) =>
      jsRun(deskMachine(), {
        store: deskStore(memoryJournal()),
        interpret: { start_build },
      });
    expect(() => start(wrapped)).toThrow(MISSING);
    const live = await start(Object.assign(wrapped, cell)).ready;
    await live.dispatch({ _tag: "ask", request: "A", commit: "C" });
    expect(service.writes).toEqual(["A/C"]);
    await live.stop();
  });

  it("in memory and on a snapshot store, a bare cell runs as before", async () => {
    for (const store of [undefined, memoryStore<{ n: number }>()]) {
      const post = vi.fn(async () => {});
      const live = await promise.run(plain, { store, interpret: { post } })
        .ready;
      await live.dispatch({ _tag: "go" });
      expect(post).toHaveBeenCalledTimes(1);
      await live.stop();
    }
  });
});

describe("a hand-written cell that throws when it is sent again", () => {
  it("is reported with the throw and the next step and stays owed, and the other owed and new work goes on", async () => {
    const journal = memoryJournal();
    const reports: unknown[] = [];
    const boot = (post: () => Promise<void>) =>
      promise.run(plain, {
        store: plainStore(journal),
        onError: (error) => void reports.push(error),
        interpret: { post: promise.recover(post, { _tag: "repeat" }) },
      }).ready;
    const down = async () => {
      throw new Error("receiver down");
    };
    const first = await boot(down);
    for (let sent = 0; sent < 2; sent += 1)
      await expect(first.dispatch({ _tag: "go" })).rejects.toThrow("down");
    await first.stop();
    const again = vi.fn(async () => {
      if (again.mock.calls.length === 1) throw new Error("still down");
    });
    reports.length = 0;
    const live = await boot(again);
    await live.dispatch({ _tag: "go" });
    expect(again).toHaveBeenCalledTimes(3);
    expect(reports).toMatchObject([
      {
        _tag: "UnresolvedDeliveryNotice",
        operation: "post",
        delivery: 1,
        why: expect.stringContaining("still down"),
        nextCheck: expect.stringContaining("the next restart"),
        cause: new Error("still down"),
      },
    ]);
    await live.stop();
    const settled = vi.fn(async () => {});
    await (await boot(settled)).stop();
    // The others landed last time, so only the first is still owed.
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("a log that cannot be written is not one of those: it still ends the boot", async () => {
    const journal = memoryJournal();
    const disk = new Error("disk full");
    const boot = (
      store: ReturnType<typeof plainStore>,
      post: (cmd: never, ctx: never, send?: Send) => Promise<void>,
    ) =>
      promise.run(plain, {
        store,
        onError: () => {},
        interpret: { post: promise.recover(post, { _tag: "repeat" }) as never },
      }).ready;
    type Send = (msg: { _tag: "go" }) => Promise<void>;
    const first = await boot(plainStore(journal), async () => {
      throw new Error("receiver down");
    });
    await expect(first.dispatch({ _tag: "go" })).rejects.toThrow("down");
    await first.stop();
    const broken = {
      ...plainStore(journal),
      appendMessage: async () => {
        throw disk;
      },
    };
    await expect(
      boot(broken, async (_cmd, _ctx, send) => send?.({ _tag: "go" })),
    ).rejects.toMatchObject({ cause: disk });
  });
});

describe("a malformed choice is refused where it is written", () => {
  const recover = promise.recover as unknown as (
    handler: unknown,
    choice?: unknown,
  ) => unknown;
  const handler = async () => {};
  const key = () => "k";
  it.each([
    [undefined, /got the choice "undefined"/],
    [{ _tag: "toString" }, /got the choice "toString"/],
    [{ _tag: "receipt" }, /needs `key`, a function/],
    [{ _tag: "query", key, withinMs: 5 }, /needs `ask`, a function/],
    [
      { _tag: "query", key, ask: handler, withinMs: Infinity },
      /more than 0 ms and at most/,
    ],
    [
      { _tag: "query", key, ask: handler, withinMs: Number.NaN },
      /more than 0 ms and at most/,
    ],
    [
      { _tag: "query", key, ask: handler, withinMs: 2 ** 31 },
      /more than 0 ms and at most/,
    ],
    [{ _tag: "query", key, ask: key }, /needs `withinMs`, a number/],
    [{ _tag: "query", key, ask: key, withinMs: 0 }, /must be more than 0/],
    [{ _tag: "query", key, ask: key, withinMs: Number.NaN }, /more than 0/],
    [{ _tag: "hold", key, check: "" }, /needs `check`, a string/],
  ])("%j", (choice, message) => {
    expect(() => recover(handler, choice)).toThrow(message);
  });
  it("a handler that is not a function", () => {
    expect(() => recover({ _tag: "repeat" })).toThrow(/handler first/);
  });
});

describe("a table that answers reads and lists nothing", () => {
  it("a Cmd.defined cell is still refused at start: the machine names it", () => {
    expect(() =>
      jsRun(deskMachine(), {
        store: deskStore(memoryJournal()),
        interpret: getOnly({ start_build: async () => {} }),
      }),
    ).toThrow(/"start_build" does not say/);
  });

  it("a hand-written cell cannot be seen at start, so it is refused before it runs and stays owed", async () => {
    const post = vi.fn(async () => {});
    const journal = memoryJournal();
    const live = await jsRun(plain, {
      store: plainStore(journal),
      interpret: getOnly({ post }),
    }).ready;
    await expect(live.dispatch({ _tag: "go" })).rejects.toThrow(
      /"post" does not say/,
    );
    await live.stop();
    expect(post).not.toHaveBeenCalled();
    const log = await plainStore(journal).readLog();
    expect(log.records.map(({ record }) => record._tag)).toEqual([
      "birth",
      "message",
      "applied",
    ]);
  });
});

describe("useMachine: the table it hands `run` lists the latest render's cells", () => {
  let root: Root;
  beforeEach(() => {
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => act(async () => root.unmount()));
  class Boundary extends Component<
    { children: ReactNode; caught: (e: unknown) => void },
    { failed: boolean }
  > {
    override state = { failed: false };
    static getDerivedStateFromError() {
      return { failed: true };
    }
    override componentDidCatch(error: unknown) {
      this.props.caught(error);
    }
    override render() {
      return this.state.failed ? null : this.props.children;
    }
  }

  it("refuses an undeclared hand-written cell at mount, before the log is read", async () => {
    const { journal, calls } = counted();
    const post = vi.fn(async () => {});
    const store = plainStore(journal);
    const caught = vi.fn();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    function View() {
      const [state] = useMachine(plain, {
        run: promise.run,
        ctx: undefined,
        store,
        // @ts-expect-error the compiler refuses it too
        interpret: { post },
      });
      return <p>{state.n}</p>;
    }
    await act(async () => {
      root.render(
        <Boundary caught={caught}>
          <View />
        </Boundary>,
      );
    });
    quiet.mockRestore();
    expect(String(caught.mock.calls[0]?.[0])).toMatch(/"post" does not say/);
    expect([calls(), post.mock.calls.length]).toEqual([0, 0]);
  });

  it("runs a declared cell from the latest render", async () => {
    const store = plainStore(memoryJournal());
    const seen: string[] = [];
    let send: (msg: { _tag: "go" }) => void = () => {};
    function View({ label }: { label: string }) {
      const [state, dispatch] = useMachine(plain, {
        run: promise.run,
        ctx: undefined,
        store,
        interpret: {
          post: promise.recover(
            async () => {
              seen.push(label);
            },
            { _tag: "repeat" },
          ),
        },
      });
      send = dispatch;
      return <p>{state.n}</p>;
    }
    await act(async () => root.render(<View label="first" />));
    await act(async () => root.render(<View label="second" />));
    await act(async () => {
      send({ _tag: "go" });
    });
    await vi.waitFor(() => expect(seen).toEqual(["second"]));
  });
});
