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
  defineMachine,
  logLedger,
  Outcome,
  owed,
  type Schema,
} from "../index";
import { memoryJournal } from "../mem";
import { eventSourcedStore } from "../persistence";
import { recover, run, UnresolvedDeliveryNotice } from "../promise";
import {
  type AgentMessage,
  type AgentTurn,
  agentCancelMsg,
  defineAgent,
  type ModelRecovery,
  tool,
  toolRouter,
} from "./index";

const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});
type Journal = ReturnType<typeof memoryJournal>;
const storeOf = <S = never>(journal: Journal, snapshotEvery = 100) =>
  eventSourcedStore(journal, {
    snapshotEvery,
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
  build: typeof tool = tool,
) =>
  build(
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
  snapshotEvery?: number,
) {
  const wired = agent.machine("go");
  const live = (await run(
    wired.machine as never,
    {
      ...wired,
      ctx: {},
      store: storeOf(journal, snapshotEvery),
      onError: () => {},
      disposeTimeoutMs: 1,
    } as never,
  ).ready) as unknown as {
    dispatch(msg: unknown): Promise<void>;
    stop(): Promise<void>;
  };
  live
    .dispatch({ _tag: "agent_start", runId: "r", at: Date.now() })
    .catch(() => {});
  await vi.waitFor(() => expect(out()).toBe(true));
  await live.stop();
}

const owes = async (journal: Journal) =>
  logLedger(await storeOf(journal).readLog())
    .surviving()
    .map(({ id, effect }) => [id, (effect as { _tag: string })._tag]);

/** Put a Msg on the log as a dispatch would, with no process there to fold it. */
const admit = (journal: Journal, id: string, msg: { _tag: string }) =>
  storeOf(journal).appendMessage({
    _tag: "message",
    id: JSON.stringify(["caller", id]),
    at: 2,
    msg,
  });

/** What `run` on the log ends with: its phase, or the operation it waits on. */
async function wake(
  agent: { run: unknown },
  journal: Journal,
  reports: unknown[] = [],
  snapshotEvery?: number,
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
      store: storeOf(journal, snapshotEvery),
      onError: (error: unknown) => void reports.push(error),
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

  describe.each([
    ["the turn's call", false],
    ["the summary", true],
  ])("the two ways past %s that `hold` keeps", (_name, summary) => {
    const policy = { _tag: "hold", check: "the request log" } as const;
    const held = async () => {
      const journal = memoryJournal();
      const lost = agentOf(policy, summary, true);
      await dies(lost.agent, journal, () => lost.calls.hung);
      return journal;
    };

    it("a cancel dispatched into the woken run: the next `run` is `cancelled`, with no further call", async () => {
      const journal = await held();
      const next = agentOf(policy, summary, false);
      const wired = next.agent.machine("go");
      const live = await run(wired.machine, {
        ...wired,
        ctx: {},
        store: storeOf(journal),
        onError: () => {},
      }).ready;
      await live.dispatch(agentCancelMsg(Date.now()));
      await live.stop();
      const reports: unknown[] = [];
      expect(await wake(next.agent, journal, reports)).toMatchObject({
        phase: "cancelled",
      });
      expect([next.calls.n, reports]).toEqual([0, []]);
      expect(await owes(journal)).toEqual([]);
    });

    it("a wake that declares `repeat` calls the model again and goes on", async () => {
      const journal = await held();
      const next = agentOf(REPEAT, summary, false);
      expect(await wake(next.agent, journal)).toMatchObject({ phase: "done" });
      expect(next.calls.n).toBeGreaterThan(0);
      expect(await owes(journal)).toEqual([]);
    });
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

describe.each([
  1, 2,
])("a tool that reads its receipt back, %i at a time", (toolConcurrency) => {
  const RECEIPT = { ...HOLD, _tag: "receipt" } as const;
  const agentOf = (
    use: Sending,
    more: { onToolError?: () => void } = {},
    recovery: Parameters<typeof sendTool>[1] = RECEIPT,
  ) =>
    defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [sendTool(use, recovery)],
      instructions: "",
      toolConcurrency,
      ...more,
    });
  /** The document was sent, and the process died before the reply. */
  async function lost(recovery?: Parameters<typeof sendTool>[1]) {
    const journal = memoryJournal();
    let out = false;
    const agent = agentOf(
      async () => {
        out = true;
        return never();
      },
      {},
      recovery,
    );
    await dies(agent, journal, () => out);
    return journal;
  }
  const refused = async (): Promise<never> => {
    throw new Error("connect ECONNREFUSED");
  };

  it.each([
    ["throws", refused, "ECONNREFUSED"],
    [
      "gives a value of the wrong type",
      async () => Outcome.ok(7 as unknown as string),
      "ok schema",
    ],
    [
      "gives nothing",
      async () => null as unknown as Outcome<string, { _tag: "refused" }>,
      "nothing came back",
    ],
  ])("a second send that %s is not a failure: the call stays owed by key, and the receipt then finishes the run", async (_name, use, why) => {
    const journal = await lost();
    const onToolError = vi.fn();
    const reports: unknown[] = [];
    const { waits, message } = await wake(
      agentOf(use, { onToolError }),
      journal,
      reports,
    );
    expect(waits).toMatchObject({
      operation: "send",
      key: expect.stringMatching(/\/c1$/),
      why: expect.stringContaining(why),
      nextCheck: expect.stringContaining("the next restart"),
    });
    expect(message).toContain(waits?.key);
    expect(reports).toEqual([waits]);
    expect(onToolError).not.toHaveBeenCalled();
    expect(await owes(journal)).toEqual([[expect.any(Number), "send"]]);
    expect(
      await wake(
        agentOf(async () => Outcome.ok("sent")),
        journal,
      ),
    ).toMatchObject({ phase: "done" });
    expect(await owes(journal)).toEqual([]);
  });

  it.each([
    ["returned", async () => Outcome.err({ _tag: "refused" as const })],
    [
      "thrown",
      async () => {
        throw { _tag: "refused" };
      },
    ],
  ])("a declared refusal it %s is the receiver's answer, and the run goes on", async (_name, use) => {
    const journal = await lost();
    const onToolError = vi.fn();
    expect(await wake(agentOf(use, { onToolError }), journal)).toMatchObject({
      phase: "done",
    });
    expect(onToolError).toHaveBeenCalledTimes(1);
    expect(await owes(journal)).toEqual([]);
  });

  it("the deploy guide's note tool: saved once, and a service that is down at the restart leaves it owed", async () => {
    const saved = new Map<string, string>();
    const service = { reply: true, down: false };
    let out = false;
    const notes = {
      async save(key: string, text: string) {
        if (service.down) throw new Error("connect ECONNREFUSED");
        if (!saved.has(key)) saved.set(key, text);
        out = true;
        return service.reply ? { saved: saved.get(key) as string } : never();
      },
    };
    const note = tool(
      "note",
      {
        description: "Save one note.",
        input: z.object({ text: z.string() }),
        ok: z.object({ saved: z.string() }),
        err: [],
        recovery: {
          _tag: "receipt",
          key: (call) => `${call.id}/${call.callId}`,
        },
      },
      async ({ text }, _ctx, { ok, call }) =>
        ok(await notes.save(`${call.id}/${call.callId}`, text)),
    );
    const agent = defineAgent({
      model: asks({ callId: "c1", name: "note", args: { text: "a" } } as never),
      modelRecovery: REPEAT,
      tools: [note],
      instructions: "",
      toolConcurrency,
    });
    const journal = memoryJournal();
    service.reply = false;
    await dies(agent, journal, () => out);
    Object.assign(service, { reply: true, down: true });
    const { waits } = await wake(agent, journal);
    expect(waits).toMatchObject({
      operation: "note",
      key: [...saved.keys()][0],
      why: expect.stringContaining("ECONNREFUSED"),
    });
    service.down = false;
    expect(await wake(agent, journal)).toMatchObject({ phase: "done" });
    expect([...saved.values()]).toEqual(["a"]);
  });

  it("a first send that throws is still the tool's `thrown` failure, and so is a `repeat`", async () => {
    const onToolError = vi.fn();
    const first = memoryJournal();
    expect(await wake(agentOf(refused, { onToolError }), first)).toMatchObject({
      phase: "done",
    });
    const again = await lost(REPEAT);
    expect(
      await wake(agentOf(refused, { onToolError }, REPEAT), again),
    ).toMatchObject({ phase: "done" });
    expect(onToolError.mock.calls).toMatchObject([
      [{ _tag: "thrown" }, { callId: "c1" }],
      [{ _tag: "thrown" }, { callId: "c1" }],
    ]);
  });

  it.each([
    ["receipt", RECEIPT],
    ["hold", HOLD],
    ["repeat", REPEAT],
  ])("a cancel on the log confirms the call, for `%s` too: it is not sent and nothing is reported", async (_name, recovery) => {
    const journal = await lost(recovery);
    await admit(journal, "stop", { _tag: "agent_cancel", at: 2 } as never);
    const use = vi.fn(async () => Outcome.ok("sent"));
    const reports: unknown[] = [];
    const agent = agentOf(use, {}, recovery);
    expect(await wake(agent, journal, reports)).toMatchObject({
      phase: "cancelled",
    });
    expect([use.mock.calls.length, reports]).toEqual([0, []]);
    expect(await owes(journal)).toEqual([]);
  });
});

// An app can hold two installs of tea: `tool` from one, the agent and `run` from the other.
describe.each(
  ["this install", "another install"].flatMap((from) =>
    [1, 100].map((snapshotEvery) => ({ from, snapshotEvery })),
  ),
)("a tool built by $from reads its receipt back, a checkpoint every $snapshotEvery", ({
  from,
  snapshotEvery,
}) => {
  const RECEIPT = { ...HOLD, _tag: "receipt" } as const;
  async function agentOf(use: Sending) {
    let build = tool;
    if (from === "another install") {
      vi.resetModules();
      build = (await import("./index")).tool;
      expect(build).not.toBe(tool);
    }
    return defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [sendTool(use, RECEIPT, build)],
      instructions: "",
    });
  }
  async function lost() {
    const journal = memoryJournal();
    const out = vi.fn(never);
    await dies(
      await agentOf(out),
      journal,
      () => out.mock.calls.length > 0,
      snapshotEvery,
    );
    return journal;
  }
  const offline = async (): Promise<never> => {
    throw new Error("offline during lookup");
  };

  it("a throw it does not declare leaves the call owed by key, and the receipt then finishes the run", async () => {
    const journal = await lost();
    const reports: unknown[] = [];
    const { waits } = await wake(
      await agentOf(offline),
      journal,
      reports,
      snapshotEvery,
    );
    expect(waits).toMatchObject({
      operation: "send",
      key: expect.stringMatching(/\/c1$/),
      why: expect.stringContaining("offline during lookup"),
      nextCheck: expect.stringContaining("the next restart"),
    });
    expect(reports).toEqual([waits]);
    expect(await owes(journal)).toEqual([[expect.any(Number), "send"]]);
    const found = await agentOf(async () => Outcome.ok("sent"));
    expect(await wake(found, journal, [], snapshotEvery)).toMatchObject({
      phase: "done",
    });
    expect(await owes(journal)).toEqual([]);
  });

  it("a refusal it declares is the answer, and a first call that throws is still a failure", async () => {
    const refuses = await agentOf(async () => {
      throw { _tag: "refused" };
    });
    const first = await agentOf(offline);
    for (const [agent, journal] of [
      [refuses, await lost()],
      [first, memoryJournal()],
    ] as const) {
      const reports: unknown[] = [];
      expect(await wake(agent, journal, reports, snapshotEvery)).toMatchObject({
        phase: "done",
      });
      expect(
        reports.filter((r) => r instanceof UnresolvedDeliveryNotice),
      ).toEqual([]);
      expect(await owes(journal)).toEqual([]);
    }
  });
});

const waysToRun = [undefined, 60_000].flatMap((deadlineMs) =>
  [1, 2].map((toolConcurrency) => ({ deadlineMs, toolConcurrency })),
);
/** The names of what it ended with, before a deadline of a minute could. */
const promptly = async <T>(ended: Promise<T>) => {
  const from = Date.now();
  const end = await ended;
  expect(Date.now() - from).toBeLessThan(10_000);
  return end;
};

describe.each(
  waysToRun,
)("a tool of another install, deadline $deadlineMs, $toolConcurrency at once", (limits) => {
  const RECEIPT = { ...HOLD, _tag: "receipt" } as const;
  const agentOf = (use: Sending, build = tool) =>
    defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [sendTool(use, RECEIPT, build)],
      instructions: "",
      ...limits,
    });
  const another = async (): Promise<{
    build: typeof tool;
    owed: typeof owed;
  }> => {
    vi.resetModules();
    const [{ tool: build }, core] = await Promise.all([
      import("./index"),
      import("../index"),
    ]);
    expect(core.owed).not.toBe(owed);
    return { build, owed: core.owed };
  };

  it("its own owed() ends the run at once on the call, by key, and either install then finishes it", async () => {
    const theirs = await another();
    for (const finish of [tool, theirs.build]) {
      const journal = memoryJournal();
      const reports: unknown[] = [];
      const { waits, message } = await promptly(
        wake(
          agentOf(async () => theirs.owed(), theirs.build),
          journal,
          reports,
        ),
      );
      expect(waits).toMatchObject({
        operation: "send",
        key: expect.stringMatching(/\/c1$/),
        nextCheck: expect.stringContaining("answerTo"),
      });
      expect(message).toContain(waits?.key);
      expect(reports).toEqual([]);
      expect(await owes(journal)).toEqual([[expect.any(Number), "send"]]);
      const found = agentOf(async () => Outcome.ok("sent"), finish);
      expect(await wake(found, journal)).toMatchObject({ phase: "done" });
      expect(await owes(journal)).toEqual([]);
    }
  });
});

it("an object that only looks like owed() is a broken contract, not work handed over", async () => {
  const agent = defineAgent({
    model: asks(call("c1", "a")),
    modelRecovery: REPEAT,
    tools: [
      sendTool(
        async () => ({ _tag: "Owed" }) as unknown as ReturnType<typeof owed>,
        HOLD,
      ),
    ],
    instructions: "",
  });
  await expect(wake(agent, memoryJournal())).rejects.toMatchObject({
    _tag: "OutcomeContractError",
  });
});

describe.each(
  waysToRun,
)("a tool whose key cannot be read, deadline $deadlineMs, $toolConcurrency at once", (limits) => {
  const boom = new Error("no key table");
  const unreadable: readonly {
    readonly name: string;
    readonly key: () => string;
    readonly why: string;
    readonly cause: unknown;
  }[] = [
    {
      name: "throws",
      key: () => {
        throw boom;
      },
      why: "no key table",
      cause: boom,
    },
    { name: "is empty", key: () => "", why: "gave no key", cause: undefined },
  ];
  const agentOf = (key: () => string, use: Sending) =>
    defineAgent({
      model: asks(call("c1", "a")),
      modelRecovery: REPEAT,
      tools: [sendTool(use, { ...HOLD, _tag: "receipt", key })],
      instructions: "",
      ...limits,
    });
  it.each(
    unreadable,
  )("a key that $name ends the first run at once with the operation and the cause, and a restart claims no more than it knows", async ({
    key,
    why,
    cause,
  }) => {
    const journal = memoryJournal();
    const use = vi.fn(async () => Outcome.ok("sent"));
    const reports: unknown[] = [];
    const ended = await promptly(
      wake(agentOf(key, use), journal, reports).catch((e) => e),
    );
    expect(ended).toBeInstanceOf(Error);
    expect(ended.message).toMatch(/"send"/);
    expect(ended.message).toContain(why);
    expect(ended.message).toContain("Nothing was sent on this attempt");
    expect(ended.cause).toBe(cause);
    expect(reports).toEqual([]);
    expect(use).not.toHaveBeenCalled();
    expect(await owes(journal)).toEqual([[expect.any(Number), "send"]]);

    const { waits } = await promptly(wake(agentOf(key, use), journal, reports));
    expect(waits).toMatchObject({
      operation: "send",
      key: undefined,
      why: expect.stringContaining("on this attempt"),
    });
    if (cause !== undefined) expect(waits?.cause).toBe(cause);
    expect(reports).toEqual([waits]);
    expect(use).not.toHaveBeenCalled();
    // The key corrected, the same call goes out once.
    const good = agentOf(() => "k1", use);
    expect(await wake(good, journal)).toMatchObject({ phase: "done" });
    expect(use).toHaveBeenCalledTimes(1);
    expect(await owes(journal)).toEqual([]);
  });

  it("a key that can be read changes nothing", async () => {
    const journal = memoryJournal();
    const use = vi.fn(async () => Outcome.ok("sent"));
    const agent = agentOf(() => "k1", use);
    expect(await wake(agent, journal)).toMatchObject({ phase: "done" });
    expect(use).toHaveBeenCalledTimes(1);
  });
});

describe("whose call an owed tool call is", () => {
  it("the same callId in a later turn is another call: the earlier one is confirmed, the later one is held", async () => {
    // Turn 1 asks c1 and is answered; turn 2 asks c1 again and dies with it out.
    const journal = memoryJournal();
    let sent = 0;
    const agent = defineAgent({
      model: async (messages) =>
        messages.filter((m) => m.role === "tool").length < 2
          ? { content: "sending", toolCalls: [call("c1", "a")] }
          : { content: "done", toolCalls: [] },
      modelRecovery: REPEAT,
      tools: [
        sendTool(
          async () => (++sent === 1 ? Outcome.ok("sent") : never()),
          HOLD,
        ),
      ],
      instructions: "",
    });
    await dies(agent, journal, () => sent === 2);
    const { waits } = await wake(agent, journal);
    expect(waits).toMatchObject({ operation: "send" });
    expect(waits?.key).toMatch(/\/c1$/);
    expect(sent).toBe(2);
    expect(await owes(journal)).toHaveLength(1);
  });

  it("a call that names no turn is neither sent nor retired, whatever the run is doing", async () => {
    const use = vi.fn(async () => Outcome.ok("sent"));
    const agent = defineAgent({
      model: asks(),
      modelRecovery: REPEAT,
      tools: [sendTool(use, REPEAT)],
      instructions: "",
    });
    const { machine } = agent.machine("go");
    const [idle] = machine.init(null, {});
    const journal = memoryJournal();
    await storeOf(journal).commitStep({
      _tag: "birth",
      at: 1,
      state: idle as never,
      cmds: [{ _tag: "send", callId: "c1", args: { doc: "a" } } as never],
      timers: [],
    });
    const reports: unknown[] = [];
    expect(await wake(agent, journal, reports)).toMatchObject({
      phase: "done",
    });
    expect(use).not.toHaveBeenCalled();
    expect(
      reports.filter((r) => r instanceof UnresolvedDeliveryNotice),
    ).toMatchObject([
      {
        operation: "send",
        delivery: 1,
        why: expect.stringContaining("names no turn"),
        nextCheck: expect.stringContaining("confirmEffect(1)"),
      },
    ]);
    expect(await owes(journal)).toEqual([[1, "send"]]);
  });

  it("a router with no agent sends its call again as declared", async () => {
    const use = vi.fn(async () => Outcome.ok("sent"));
    const router = toolRouter([sendTool(use, REPEAT)]);
    const machine = defineMachine({
      types: { model: {} as string, msg: {} as { _tag: "never" } },
      cmds: router.defs as never,
      init: () => ["", []],
      update: {
        never: (s: string) => [s, []],
        send_ok: () => ["sent", []],
        send_err: () => ["failed", []],
        tool_rejected_ok: (s: string) => [s, []],
        tool_rejected_err: (s: string) => [s, []],
      } as never,
    });
    const journal = memoryJournal();
    await storeOf(journal).commitStep({
      _tag: "birth",
      at: 1,
      state: "" as never,
      cmds: [{ _tag: "send", callId: "c1", args: { doc: "a" } } as never],
      timers: [],
    });
    const live = await run(
      machine as never,
      {
        interpret: router.interpret,
        ctx: {},
        store: storeOf(journal),
      } as never,
    ).ready;
    await live.idle();
    expect(live.getState()).toBe("sent");
    expect(use).toHaveBeenCalledTimes(1);
    await live.stop();
    expect(await owes(journal)).toEqual([]);
  });
});

describe("a run with a deadline that waits on a call left owed", () => {
  const agentOf = (use: Sending, deadlineMs: number, toolConcurrency = 1) =>
    defineAgent({
      model: asks(call("c1", "a"), call("c2", "b")),
      modelRecovery: { _tag: "hold", check: "the provider's request log" },
      tools: [sendTool(use, HOLD)],
      instructions: "",
      deadlineMs,
      toolConcurrency,
    });

  it.each([
    80, 60_000,
  ])("deadlineMs %i: `run` ends on the call, by key and next check, without waiting it out", async (deadlineMs) => {
    const journal = memoryJournal();
    const { waits, message } = await wake(
      agentOf(async () => owed(), deadlineMs),
      journal,
    );
    expect(waits).toMatchObject({
      operation: "send",
      key: expect.stringMatching(/\/c1$/),
      nextCheck: HOLD.check,
    });
    expect(message).toContain(waits?.key);
    expect(await owes(journal)).toHaveLength(1);
  });

  it("a sibling still at work is waited for, and its answer is kept", async () => {
    const journal = memoryJournal();
    let done = false;
    const { waits } = await wake(
      agentOf(
        async ({ callId }) => {
          if (callId === "c1") return owed();
          await new Promise((r) => setTimeout(r, 30));
          done = true;
          return Outcome.ok("sent");
        },
        60_000,
        2,
      ),
      journal,
    );
    expect([done, waits?.key]).toEqual([true, expect.stringMatching(/\/c1$/)]);
    expect(await owes(journal)).toHaveLength(1);
  });

  it("a sibling that outlasts the deadline: the failed run still names the call it left", async () => {
    const run = agentOf(
      ({ callId }) => (callId === "c1" ? Promise.resolve(owed()) : never()),
      80,
      2,
    ).run as unknown as (input: string, opts: unknown) => Promise<unknown>;
    const failed = await run("go", {
      ctx: {},
      store: storeOf(memoryJournal()),
      onError: () => {},
      disposeTimeoutMs: 1,
    }).catch((error: unknown) => error);
    expect(failed).toMatchObject({
      _tag: "DriveFailedError",
      message: expect.stringContaining("/c1"),
      cause: { operation: "send", nextCheck: HOLD.check },
    });
  });

  it.each([
    ["the turn's call", false, "resilient_run"],
    ["the summary", true, "compact_run"],
  ])("a restart later than the deadline: a held %s is named, and the run is not failed for the time it was away", async (_name, summary, operation) => {
    let hung = false;
    const agent = defineAgent({
      model: async (messages) => {
        const summing =
          messages[0]?.role === "system" && messages[0].content !== "I";
        if (summing === summary) {
          hung = true;
          return never();
        }
        const turns = messages.filter((m) => m.role === "assistant").length;
        return {
          content: "sending",
          toolCalls: [call(`c${turns}`, "a")],
        };
      },
      modelRecovery: { _tag: "hold", check: "the provider's request log" },
      tools: [sendTool(async () => Outcome.ok("sent"), REPEAT)],
      instructions: "I",
      deadlineMs: 200,
      ...(summary
        ? { compaction: { compactWhen: ({ turns }) => turns === 2 } }
        : {}),
    });
    const journal = memoryJournal();
    await dies(agent, journal, () => hung);
    await new Promise((r) => setTimeout(r, 220));
    const { waits } = await wake(agent, journal);
    expect(waits).toMatchObject({
      operation,
      nextCheck: "the provider's request log",
    });
  });

  it("a restart later than the deadline still gets the answer of a call it sends again", async () => {
    const journal = memoryJournal();
    let out = false;
    const receipt = { ...HOLD, _tag: "receipt" } as const;
    const agentWith = (use: Sending) =>
      defineAgent({
        model: asks(call("c1", "a")),
        modelRecovery: REPEAT,
        tools: [sendTool(use, receipt)],
        instructions: "",
        deadlineMs: 200,
        toolConcurrency: 2,
      });
    await dies(
      agentWith(async () => {
        out = true;
        return never();
      }),
      journal,
      () => out,
    );
    await new Promise((r) => setTimeout(r, 220));
    expect(
      await wake(
        agentWith(async () => {
          await new Promise((r) => setTimeout(r, 20));
          return Outcome.ok("sent");
        }),
        journal,
      ),
    ).toMatchObject({ phase: "done" });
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
