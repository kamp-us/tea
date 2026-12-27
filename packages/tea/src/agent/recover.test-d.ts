/**
 * What the compiler says about an agent on a store that keeps a log: the model
 * and every tool declare what a restart may do, and a wrapper declares again.
 */
import { z } from "zod";
import {
  type Cmd,
  defineMachine,
  type LoggedStore,
  Outcome,
  type Store,
} from "../index";
import { recover, run } from "../promise";
import { useMachine } from "../react/index";
import { type AgentTurn, type AnyToolDef, defineAgent, tool } from "./index";

const REPEAT = { _tag: "repeat" } as const;
const answer: AgentTurn = { content: "done", toolCalls: [] };
const model = async () => answer;
const spec = {
  description: "Save one note.",
  input: z.object({ text: z.string() }),
  ok: z.object({ saved: z.string() }),
  err: ["full"],
} as const;

const note = tool(
  "note",
  {
    description: "Save one note.",
    input: z.object({ text: z.string() }),
    ok: z.object({ saved: z.string() }),
    err: ["full"],
    recovery: {
      _tag: "query",
      key: (call) => `${call.id}/${call.callId}/${call.args.text}`,
      withinMs: 1_000,
      ask: async () => ({
        _tag: "settled",
        answer: Outcome.ok({ saved: "n1" }),
      }),
    },
  },
  async ({ text }, _ctx, { ok, call }) => ok({ saved: call.callId + text }),
);
const bare = tool("note", spec, async (_args, _ctx, { ok }) =>
  ok({ saved: "n1" }),
);

tool(
  "note",
  {
    ...spec,
    // @ts-expect-error a receipt is looked up by its key
    recovery: { _tag: "receipt" },
  },
  async (_args, _ctx, { ok }) => ok({ saved: "n1" }),
);

const config = { model, instructions: "Keep notes." };
const agent = defineAgent({ ...config, modelRecovery: REPEAT, tools: [note] });
const wired = agent.machine("hi");
type State = ReturnType<typeof wired.machine.init>[0];
type Msg = Parameters<typeof wired.events>[0];
declare const logged: LoggedStore<State, Msg, Cmd>;
const onError = () => {};
declare const plain: Store<State>;

// Everything is declared, `tool_rejected` by tea itself.
run(wired.machine, { ...wired, ctx: {}, store: logged, onError });

const noModel = defineAgent({ ...config, tools: [note] }).machine("hi");
// @ts-expect-error the model says what a second call would do
run(noModel.machine, { ...noModel, ctx: {}, store: logged, onError });

const noTool = defineAgent({
  ...config,
  modelRecovery: REPEAT,
  tools: [bare],
}).machine("hi");
// @ts-expect-error the tool says what a second call would do
run(noTool.machine, { ...noTool, ctx: {}, store: logged, onError });

// A store typed plain says nothing about a log: `run` refuses it at start.
run(noTool.machine, { ...noTool, ctx: {}, store: plain });

// The model function is handed no key, so there is nothing to look a call up by.
defineAgent({
  ...config,
  tools: [note],
  // @ts-expect-error `repeat` or `hold`
  modelRecovery: { _tag: "receipt", key: () => "k" },
});

const wrapped = agent
  .with({
    interpret: {
      note: (next) => async (cmd, ctx, dispatch) => next(cmd, ctx, dispatch),
    },
  })
  .machine("hi");
// @ts-expect-error a wrapper does not carry the declaration
run(wrapped.machine, { ...wrapped, ctx: {}, store: logged, onError });

const again = agent
  .with({
    interpret: {
      note: (next) =>
        recover(async (cmd, ctx, dispatch) => next(cmd, ctx, dispatch), REPEAT),
    },
  })
  .machine("hi");
run(again.machine, { ...again, ctx: {}, store: logged, onError });

const same = agent.with({ interpret: { note: (next) => next } }).machine("hi");
run(same.machine, { ...same, ctx: {}, store: logged, onError });

// @ts-expect-error the machine has no cell of this name
agent.with({ interpret: { nope: (next: unknown) => next } });

// `agent.run` asks the same of the store it is handed as `run(machine(...))` does.
agent.run("hi", { store: logged, onError });
const noModelRun = defineAgent({ ...config, tools: [note] });
// @ts-expect-error the model says what a second call would do
noModelRun.run("hi", { store: logged, onError });
const noToolRun = defineAgent({
  ...config,
  modelRecovery: REPEAT,
  tools: [bare],
});
// @ts-expect-error the tool says what a second call would do
noToolRun.run("hi", { store: logged, onError });
noToolRun.run("hi", { store: plain });
noToolRun.run("hi", {
  onEvent: (event) => {
    const tag: string = event._tag;
    void tag;
  },
});
noToolRun.run("hi");
declare const either: LoggedStore<State, Msg, Cmd> | Store<State>;
// One that may keep a log is asked too, as by `run`.
// @ts-expect-error the tool says what a second call would do
noToolRun.run("hi", { store: either, onError });
const rewrapped = agent.with({
  interpret: {
    note: (next) => async (cmd, ctx, dispatch) => next(cmd, ctx, dispatch),
  },
});
// @ts-expect-error a wrapper does not carry the declaration
rewrapped.run("hi", { store: logged, onError });
// Tools known only as a list carry no names to check: `run` checks them at start.
declare const anyTools: AnyToolDef[];
declare const anyStore: LoggedStore<never, never, never>;
defineAgent({ ...config, modelRecovery: REPEAT, tools: anyTools }).run("hi", {
  store: anyStore,
  onError,
});

/** A tool whose handler reads a ctx still has it asked for beside the store. */
const reads = defineAgent({
  ...config,
  modelRecovery: REPEAT,
  tools: [
    tool(
      "note",
      { ...spec, recovery: REPEAT },
      async (_args, ctx: { box: string }, { ok }) => ok({ saved: ctx.box }),
    ),
  ],
});
reads.run("hi", { store: logged, onError, ctx: { box: "b" } });
// @ts-expect-error no ctx
reads.run("hi", { store: logged, onError });

// === useMachine ===
const go = defineMachine({
  types: {
    model: {} as { n: number },
    msg: {} as { _tag: "go" },
    cmd: {} as { _tag: "post" },
  },
  init: () => [{ n: 0 }, []],
  update: { go: (s) => [s, [{ _tag: "post" }]] },
});
declare const goLog: LoggedStore<{ n: number }, { _tag: "go" }, Cmd>;
declare const goPlain: Store<{ n: number }>;
export function Component() {
  const base = { run, ctx: {}, onError };
  const [state] = useMachine(go, {
    ...base,
    store: goLog,
    interpret: {
      post: recover(async (cmd: { _tag: "post" }) => {
        const tag: "post" = cmd._tag;
        void tag;
      }, REPEAT),
    },
  });
  const n: number = state.n;
  void n;
  useMachine(go, {
    ...base,
    store: goLog,
    // @ts-expect-error the cell says what a second send would do
    interpret: { post: async () => {} },
  });
  useMachine(go, {
    ...base,
    store: goPlain,
    interpret: {
      post: async (cmd) => {
        const tag: "post" = cmd._tag;
        void tag;
      },
    },
  });
  useMachine(go, { ...base, interpret: { post: async () => {} } });
}
