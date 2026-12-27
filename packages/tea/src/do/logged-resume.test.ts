/**
 * Every public way to resume a run on a store that keeps a log asks one owner what
 * its boot did with owed work. `autoBoot` beside it once asked for a held call again.
 */
import { Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type AgentTurn, agentCancelMsg, defineAgent, tool } from "../agent";
import { recover, runIn } from "../effect";
import {
  type Cmd,
  DriveStalledError,
  logLedger,
  Outcome,
  type Schema,
  type Store,
} from "../index";
import { memoryJournal, memoryStore } from "../mem";
import { eventSourcedStore } from "../persistence";
import { run, UnresolvedDeliveryNotice } from "../promise";
import { autoBoot, createAgentHost } from "./index";

const anything = <T>(): Schema<T> => ({
  safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
});
type Journal = ReturnType<typeof memoryJournal>;
const storeOf = (journal: Journal, snapshotEvery = 50) =>
  eventSourcedStore(journal, {
    state: anything<never>(),
    message: anything<{ _tag: string }>(),
    command: anything<Cmd>(),
    snapshotEvery,
  });
const surviving = async (journal: Journal) =>
  logLedger(await storeOf(journal).readLog())
    .surviving()
    .map(({ effect }) => (effect as unknown as { _tag: string })._tag);

/** An agent that asks once to send "t", through a receiver that counts its calls. */
function sender(recovery: "hold" | "repeat") {
  const calls: string[] = [];
  const outbox = { replies: false };
  const agent = defineAgent({
    model: async (messages): Promise<AgentTurn> =>
      messages.some((m) => m.role === "tool")
        ? { content: "done", toolCalls: [] }
        : {
            content: "",
            toolCalls: [{ callId: "t", name: "send", args: {} }],
          },
    modelRecovery: { _tag: "repeat" },
    tools: [
      tool(
        "send",
        {
          description: "Send it.",
          input: z.object({}),
          ok: z.string(),
          err: [],
          recovery:
            recovery === "repeat"
              ? { _tag: "repeat" }
              : {
                  _tag: "hold",
                  key: (call) => `${call.id}/${call.callId}`,
                  check: "look in the outbox",
                },
        },
        async (_args, _ctx, { call }) => {
          calls.push(`${call.id}/${call.callId}`);
          return outbox.replies
            ? Outcome.ok("sent")
            : new Promise<never>(() => {});
        },
      ),
    ],
    instructions: "",
  });
  return { agent, calls, outbox };
}
type Sender = ReturnType<typeof sender>;

function open({ agent }: Sender, store: Store<never>, reports: unknown[] = []) {
  const wired = agent.machine("go");
  return run(
    wired.machine as never,
    {
      ...wired,
      ctx: {},
      store,
      disposeTimeoutMs: 1,
      onError: (error: unknown) => void reports.push(error),
    } as never,
  ) as unknown as ReturnType<typeof runAny>;
}
declare function runAny(): Parameters<typeof autoBoot<never>>[0];

/** The process stops with the tool's handler entered and no answer. */
async function dies(sent: Sender, store: Store<never>) {
  const live = await open(sent, store).ready;
  live
    .dispatch({ _tag: "agent_start", runId: "r", at: Date.now() })
    .catch(() => {});
  await vi.waitFor(() => expect(sent.calls).toHaveLength(1));
  await live.stop();
}
const notices = (reports: unknown[]) =>
  reports.filter((r) => r instanceof UnresolvedDeliveryNotice);
const phase = (state: unknown) =>
  (state as { run: { phase: string } }).run.phase;

describe.each([1, 50])("a held call, snapshotEvery %i", (every) => {
  it("autoBoot never sends it again, on any wake, and it stays owed", async () => {
    const sent = sender("hold");
    const journal = memoryJournal();
    await dies(sent, storeOf(journal, every) as never);
    sent.outbox.replies = true;
    for (let wake = 0; wake < 2; wake += 1) {
      const reports: unknown[] = [];
      const booting = open(sent, storeOf(journal, every) as never, reports);
      await autoBoot(booting);
      await autoBoot(booting);
      expect(phase((await booting.ready).getState())).toBe("running");
      expect(notices(reports)).toMatchObject([{ operation: "send" }]);
      await booting.stop();
      expect(await surviving(journal)).toEqual(["send"]);
    }
    expect(sent.calls).toHaveLength(1);
    await expect(
      sent.agent.run("go", {
        store: storeOf(journal, every) as never,
        onError: () => {},
      }),
    ).rejects.toBeInstanceOf(DriveStalledError);
    expect(sent.calls).toHaveLength(1);
  });

  it("the same through runIn's bridged handle and through createAgentHost", async () => {
    const sent = sender("hold");
    const journal = memoryJournal();
    await dies(sent, storeOf(journal, every) as never);
    sent.outbox.replies = true;
    const wired = sent.agent.machine("go");
    const onError = () => {};
    const services = ManagedRuntime.make(Layer.empty);
    const bridged = runIn(services)(
      wired.machine as never,
      {
        ctx: {},
        store: storeOf(journal, every),
        onError,
        interpret: Object.fromEntries(
          Object.entries(wired.interpret).map(([name, cell]) => [
            name,
            recover(
              (cmd: never) =>
                Effect.promise(() =>
                  (cell as (cmd: never, ctx: never) => Promise<unknown>)(
                    cmd,
                    {} as never,
                  ),
                ),
              { _tag: "hold", key: () => name, check: "look" },
            ),
          ]),
        ),
        subscribe: {},
      } as never,
    ) as unknown as ReturnType<typeof runAny>;
    await autoBoot(bridged);
    expect(phase((await bridged.ready).getState())).toBe("running");
    await bridged.stop();
    await services.dispose();

    const host = createAgentHost({
      run,
      buildMachine: () => sent.agent.machine("go") as never,
      store: storeOf(journal, every) as never,
      onError,
      ctx: {},
      toSseFrame: () => null,
    });
    expect(phase((await host.runtime()).getState())).toBe("running");
    await host.reset();
    expect(sent.calls).toHaveLength(1);
    expect(await surviving(journal)).toEqual(["send"]);
  });

  it("a cancel already on the log ends the run: nothing is sent, held or resumed", async () => {
    const sent = sender("hold");
    const journal = memoryJournal();
    await dies(sent, storeOf(journal, every) as never);
    await storeOf(journal, every).appendMessage({
      _tag: "message",
      id: JSON.stringify(["caller", "stop"]),
      at: 2,
      msg: agentCancelMsg(2) as never,
    });
    const reports: unknown[] = [];
    const booting = open(sent, storeOf(journal, every) as never, reports);
    await autoBoot(booting);
    expect(phase((await booting.ready).getState())).toBe("cancelled");
    await booting.stop();
    expect([sent.calls.length, notices(reports)]).toEqual([1, []]);
    expect(await surviving(journal)).toEqual([]);
  });
});

it("a call this very run just handed out is not asked for again", async () => {
  const sent = sender("hold");
  const booting = open(sent, storeOf(memoryJournal()) as never);
  const live = await booting.ready;
  live.dispatch({ _tag: "agent_start", runId: "r", at: 1 }).catch(() => {});
  await vi.waitFor(() => expect(sent.calls).toHaveLength(1));
  await autoBoot(booting);
  expect(sent.calls).toHaveLength(1);
  await live.stop();
});

it("a `repeat` call is sent again once by the boot, not twice with autoBoot beside it", async () => {
  const sent = sender("repeat");
  const journal = memoryJournal();
  await dies(sent, storeOf(journal) as never);
  sent.outbox.replies = true;
  const booting = open(sent, storeOf(journal) as never);
  await autoBoot(booting);
  const live = await booting.ready;
  await vi.waitFor(() => expect(phase(live.getState())).toBe("done"));
  expect(sent.calls).toHaveLength(2);
  await live.stop();
  expect(await surviving(journal)).toEqual([]);
});

it("a store with no log: autoBoot issues the call again, as before", async () => {
  const sent = sender("hold");
  const store = memoryStore<never>();
  await dies(sent, store);
  sent.outbox.replies = true;
  const booting = open(sent, store);
  await autoBoot(booting);
  const live = await booting.ready;
  await vi.waitFor(() => expect(phase(live.getState())).toBe("done"));
  expect(sent.calls).toHaveLength(2);
  await live.stop();
});
