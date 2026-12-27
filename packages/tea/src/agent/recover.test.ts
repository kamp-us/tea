/**
 * An agent on a store that keeps a log says once what a restart may do with its
 * model calls, and once per tool, where each is written. The run then never repeats
 * a call its author did not say it could, and never waits in silence for one it holds.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type Cmd,
  DriveStalledError,
  logLedger,
  Outcome,
  owed,
  type Schema,
} from "../index";
import { memoryJournal } from "../mem";
import { eventSourcedStore } from "../persistence";
import { recover, run, type UnresolvedDeliveryNotice } from "../promise";
import {
  type AgentMessage,
  type AgentTurn,
  defineAgent,
  type ModelRecovery,
  tool,
} from "./index";

const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});
type Journal = ReturnType<typeof memoryJournal>;
const storeOf = <S = never>(journal: Journal) =>
  eventSourcedStore(journal, {
    state: anything<S>(),
    message: anything<{ _tag: string }>(),
    command: anything<Cmd>(),
  });

const call = (callId: string, doc: string) => ({
  callId,
  name: "send",
  args: { doc },
});
const never = () => new Promise<never>(() => {});

type Sending = Parameters<typeof sendTool>[0];
/** A tool that sends one document to a receiver outside the run. */
const sendTool = (
  use: (call: {
    callId: string;
    id?: string;
    args: { doc: string };
  }) => Promise<Outcome<string, { _tag: "refused" }> | ReturnType<typeof owed>>,
  recovery:
    | { readonly _tag: "repeat" }
    | {
        readonly _tag: "hold" | "receipt";
        readonly key: (call: { callId: string; id?: string }) => string;
        readonly check: string;
      },
) =>
  tool(
    "send",
    {
      description: "Send one document.",
      input: z.object({ doc: z.string() }),
      ok: z.string(),
      err: ["refused"],
      recovery,
    },
    (_args, _ctx, settle) => use(settle.call),
  );
const byCall = (cmd: { callId: string; id?: string }) =>
  `${cmd.id}/${cmd.callId}`;
const HOLD = {
  _tag: "hold",
  key: byCall,
  check: "look the document up in the outbox",
} as const;
const REPEAT = { _tag: "repeat" } as const;

/** One turn that asks for these calls, then one that finishes. */
const asks =
  (...calls: ReturnType<typeof call>[]) =>
  async (messages: readonly AgentMessage[]): Promise<AgentTurn> =>
    messages.some((m) => m.role === "tool")
      ? { content: "done", toolCalls: [] }
      : { content: "sending", toolCalls: calls };

/** Drive an agent until its process dies with whatever it has out still out. */
async function dies(
  agent: { machine(input: string): { readonly machine: unknown } },
  journal: Journal,
  out: () => boolean,
) {
  const wired = agent.machine("go");
  const live = (await run(
    wired.machine as never,
    {
      ...wired,
      ctx: {},
      store: storeOf(journal),
      onError: () => {},
      disposeTimeoutMs: 1,
    } as never,
  ).ready) as unknown as {
    dispatch(msg: unknown): Promise<void>;
    stop(): Promise<void>;
  };
  live.dispatch({ _tag: "agent_start", runId: "r", at: 1 }).catch(() => {});
  await vi.waitFor(() => expect(out()).toBe(true));
  await live.stop();
}

const owes = async (journal: Journal) =>
  logLedger(await storeOf(journal).readLog())
    .surviving()
    .map(({ id, effect }) => [id, (effect as { _tag: string })._tag]);

/** What `run` on the log ends with: its phase, or the operation it waits on. */
async function wake(
  agent: { run: unknown },
  journal: Journal,
): Promise<{
  phase?: string;
  output?: unknown;
  waits?: UnresolvedDeliveryNotice;
  message?: string;
}> {
  const go = agent.run as (
    input: string,
    opts: unknown,
  ) => Promise<{ run: { phase: string }; output: unknown }>;
  try {
    const { run: ended, output } = await go("go", {
      ctx: {},
      store: storeOf(journal),
      onError: () => {},
      runId: "r",
    });
    return { phase: ended.phase, output };
  } catch (error) {
    if (!(error instanceof DriveStalledError)) throw error;
    return {
      waits: error.cause as UnresolvedDeliveryNotice,
      message: error.message,
    };
  }
}

describe("what an agent must say before it runs on a log", () => {
  const plain = tool(
    "send",
    { description: "", input: z.object({}), ok: z.string(), err: [] },
    async (_a, _c, { ok }) => ok("x"),
  );
  const declared = sendTool(async () => Outcome.ok("x"), HOLD);
  const model = asks();

  it.each([
    [
      "nothing",
      defineAgent({ model, tools: [plain], instructions: "" }),
      ["send", "resilient_run", "compact_run"],
    ],
    [
      "only its model",
      defineAgent({
        model,
        modelRecovery: REPEAT,
        tools: [plain],
        instructions: "",
      }),
      ["send"],
    ],
    [
      "only its tool",
      defineAgent({ model, tools: [declared], instructions: "" }),
      ["resilient_run", "compact_run"],
    ],
  ])("%s declared: refused before the log is read, naming the rest", async (_name, agent, missing) => {
    const journal = memoryJournal();
    const read = vi.spyOn(journal, "read");
    const refused = await wake(agent, journal).catch((e) => e);
    expect(refused).toMatchObject({ _tag: "RecoveryUndeclaredError" });
    expect([...refused.operations].sort()).toEqual([...missing].sort());
    expect(refused.message).toMatch(/`recovery` on each `tool\(\)`/);
    expect(refused.message).toMatch(/`modelRecovery` on `defineAgent`/);
    expect(read).not.toHaveBeenCalled();
  });

  it("a run in memory needs none of it", async () => {
    const agent = defineAgent({ model, tools: [plain], instructions: "" });
    expect((await agent.run("go")).run.phase).toBe("done");
  });

  it("a malformed choice is refused where it is written", () => {
    expect(() =>
      sendTool(async () => Outcome.ok("x"), { _tag: "hold" } as never),
    ).toThrow(/needs `key`/);
    expect(() =>
      defineAgent({
        model,
        modelRecovery: { _tag: "hold" } as never,
        tools: [],
        instructions: "",
      }).machine("go"),
    ).toThrow(/needs `check`/);
  });

  it("the hook and the fan-out carry a tool's choice; a wrapper of the user's does not, unless it is the same cell", async () => {
    const agent = defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [declared],
      instructions: "",
      toolConcurrency: 2,
      onToolError: () => {},
    });
    expect(await wake(agent, memoryJournal())).toMatchObject({ phase: "done" });
    const same = agent.with({ interpret: { send: (next) => next } });
    expect(await wake(same, memoryJournal())).toMatchObject({ phase: "done" });
    const wrapped = agent.with({
      interpret: {
        send:
          (next) =>
          async (...args) =>
            next(...args),
      },
    });
    await expect(wake(wrapped, memoryJournal())).rejects.toMatchObject({
      operations: ["send"],
    });
    const again = wrapped.with({
      interpret: { send: (next) => recover(next, HOLD) },
    });
    expect(await wake(again, memoryJournal())).toMatchObject({ phase: "done" });
  });
});

describe("a model call whose answer never came back", () => {
  /** Dies in the summary when `summary`, in its first turn otherwise. */
  const agentOf = (
    modelRecovery: ModelRecovery,
    summary: boolean,
    lost: boolean,
  ) => {
    const calls = { n: 0, hung: false };
    const agent = defineAgent({
      model: async (messages) => {
        const summing =
          messages[0]?.role === "system" && messages[0].content !== "I";
        if (lost && summing === summary) {
          calls.hung = true;
          return never();
        }
        calls.n++;
        if (summing) return { content: "SUMMARY", toolCalls: [] };
        // Two turns that each send one, as a fold needs two, then the last.
        const turns = messages.filter((m) => m.role === "assistant").length;
        return turns < 2 && !JSON.stringify(messages).includes("SUMMARY")
          ? { content: "sending", toolCalls: [call(`c${turns}`, "a")] }
          : { content: "done", toolCalls: [] };
      },
      modelRecovery,
      tools: [sendTool(async () => Outcome.ok("sent"), REPEAT)],
      instructions: "I",
      ...(summary
        ? { compaction: { compactWhen: ({ turns }) => turns === 2 } }
        : {}),
    });
    return { agent, calls };
  };

  it.each([
    ["the turn's call", false],
    ["the summary", true],
  ])("%s: `repeat` calls the model once more and the run finishes", async (_name, summary) => {
    const journal = memoryJournal();
    const lost = agentOf(REPEAT, summary, true);
    await dies(lost.agent, journal, () => lost.calls.hung);
    const next = agentOf(REPEAT, summary, false);
    expect(await wake(next.agent, journal)).toMatchObject({ phase: "done" });
    expect(await owes(journal)).toEqual([]);
  });

  it.each([
    ["the turn's call", false, "resilient_run"],
    ["the summary", true, "compact_run"],
  ])("%s: `hold` never calls it again, and `run` ends on it each time", async (_name, summary, operation) => {
    const policy = {
      _tag: "hold",
      check: "the provider's request log",
    } as const;
    const journal = memoryJournal();
    const lost = agentOf(policy, summary, true);
    await dies(lost.agent, journal, () => lost.calls.hung);
    const next = agentOf(policy, summary, false);
    for (const _wake of [1, 2]) {
      const { waits, message } = await wake(next.agent, journal);
      expect(waits).toMatchObject({
        operation,
        key: expect.stringMatching(/^\S+$/),
        nextCheck: "the provider's request log",
      });
      expect(message).toContain(waits?.key);
    }
    expect(next.calls.n).toBe(0);
    expect(await owes(journal)).toEqual([[expect.any(Number), operation]]);
  });
});

describe.each([
  1, 2,
])("a tool call whose reply never came back, %i at a time", (toolConcurrency) => {
  const agentOf = (
    use: Sending,
    recovery: Parameters<typeof sendTool>[1],
    calls = [call("c1", "a"), call("c2", "b")],
  ) =>
    defineAgent({
      model: asks(...calls),
      modelRecovery: REPEAT,
      tools: [sendTool(use, recovery)],
      instructions: "",
      toolConcurrency,
    });

  it("`hold`: it is not sent again, the run ends naming it, and the answer a person finds finishes the run", async () => {
    const journal = memoryJournal();
    let out = false;
    await dies(
      agentOf(async ({ callId }) => {
        if (callId !== "c1") return Outcome.ok("sent");
        out = true;
        return never();
      }, HOLD),
      journal,
      () => out,
    );
    const sent: string[] = [];
    const agent = agentOf(async ({ callId }) => {
      sent.push(callId);
      return Outcome.ok("sent");
    }, HOLD);
    const { waits, message } = await wake(agent, journal);
    expect(waits).toMatchObject({
      operation: "send",
      key: expect.stringMatching(/\/c1$/),
      nextCheck: "look the document up in the outbox",
    });
    expect(message).toContain("look the document up in the outbox");
    expect(sent).not.toContain("c1");

    const wired = agent.machine("go");
    const live = await run(wired.machine, {
      ...wired,
      ctx: {},
      store: storeOf<ReturnType<typeof wired.machine.init>[0]>(
        journal,
      ) as never,
      onError: () => {},
    }).ready;
    // One at a time, c2 was never sent. Two at a time, it was, and its answer waited
    // behind c1's, so it is held as well.
    const held = logLedger(await storeOf(journal).readLog()).surviving();
    expect(held).toHaveLength(toolConcurrency);
    for (const { id, effect } of held)
      await live.dispatch(
        {
          _tag: "send_ok",
          cmd: effect as never,
          value: "found in the outbox",
          at: 5,
        },
        { answerTo: id },
      );
    await live.idle();
    expect(live.getState().run.phase).toBe("done");
    await live.stop();
    expect(sent).not.toContain("c1");
    expect(await owes(journal)).toEqual([]);
  });

  it("`receipt`: the same call sends the same key, so the receiver acts once", async () => {
    const journal = memoryJournal();
    const inbox = new Map<string, string>();
    const keys: string[] = [];
    let out = false;
    const put = (c: { callId: string; id?: string; args: { doc: string } }) => {
      keys.push(byCall(c));
      if (!inbox.has(byCall(c))) inbox.set(byCall(c), c.args.doc);
    };
    const receipt = { ...HOLD, _tag: "receipt" } as const;
    await dies(
      agentOf(
        async (c) => {
          put(c);
          out = true;
          return never();
        },
        receipt,
        [call("c1", "a")],
      ),
      journal,
      () => out,
    );
    const agent = agentOf(
      async (c) => {
        put(c);
        return Outcome.ok("sent");
      },
      receipt,
      [call("c1", "a")],
    );
    expect(await wake(agent, journal)).toMatchObject({ phase: "done" });
    expect(keys).toEqual([keys[0], keys[0]]);
    expect([...inbox.values()]).toEqual(["a"]);
  });

  it("a tool that returns owed() is neither a success nor a failure: the run ends on it, and its sibling's answer is kept", async () => {
    const journal = memoryJournal();
    const agent = agentOf(
      async ({ callId }) => (callId === "c1" ? owed() : Outcome.ok("sent")),
      HOLD,
    );
    const { waits } = await wake(agent, journal);
    expect(waits).toMatchObject({
      operation: "send",
      key: expect.stringMatching(/\/c1$/),
      why: expect.stringContaining("owed()"),
    });
    const log = JSON.stringify(await storeOf(journal).readLog());
    expect(log).not.toMatch(/send_err/);
    expect(await owes(journal)).toHaveLength(1);
  });

  it("owed() after a model retry still ends the run", async () => {
    let tries = 0;
    const agent = defineAgent({
      model: async (messages) => {
        if (tries++ === 0) throw new Error("429");
        return asks(call("c1", "a"))(messages);
      },
      modelRecovery: REPEAT,
      retry: { baseMs: 1, factor: 1, capMs: 1, maxAttempts: 2, jitter: "none" },
      tools: [sendTool(async () => owed(), HOLD)],
      instructions: "",
      toolConcurrency,
    });
    expect(await wake(agent, memoryJournal())).toMatchObject({
      waits: { operation: "send" },
    });
  });

  it("a refusal the tool reports is a typed failure, and the run goes on", async () => {
    const seen = vi.fn();
    const agent = defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [sendTool(async () => Outcome.err({ _tag: "refused" }), HOLD)],
      instructions: "",
      toolConcurrency,
      onToolError: seen,
    });
    const journal = memoryJournal();
    expect(await wake(agent, journal)).toMatchObject({ phase: "done" });
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({ _tag: "refused" }),
      { callId: "c1", name: "send" },
    );
    expect(await owes(journal)).toEqual([]);
  });
});

describe("a log born from a State another store saved", () => {
  it("owes nothing yet, so `run` asks for the work the State waits on", async () => {
    const model = vi.fn(asks());
    const agent = defineAgent({
      model,
      modelRecovery: REPEAT,
      tools: [],
      instructions: "",
    });
    const { machine } = agent.machine("go");
    const [idle] = machine.init(null, {});
    const [state] =
      (
        machine.update as unknown as Record<
          string,
          (s: unknown, m: unknown) => [never]
        >
      ).agent_start?.(idle, { _tag: "agent_start", runId: "r", at: 1 }) ?? [];
    const journal = memoryJournal();
    await storeOf(journal).commitStep({
      _tag: "birth",
      at: 1,
      state: state as never,
      cmds: [],
      timers: [],
    });
    expect(await wake(agent, journal)).toMatchObject({ phase: "done" });
    expect(model).toHaveBeenCalledTimes(1);
  });
});
