/**
 * The durability how-to's compile-and-run gate (#542).
 *
 * The blocks in steps 1–7 of `docs/how-to/make-durable.md` are
 * `examples/downloader.ts` and this file's `#region` bodies, verbatim
 * (`../page-mirrors.ts` holds the row), so the page shows code the test program
 * compiles. It runs here too: the regions sit at module level and execute once,
 * in page order, and the tests below read what they left behind. Step 8 is
 * `declare-recovery.test.ts`, and step 9 is `examples/save-note.ts`, which `src/effect/save-restart.test.ts` runs.
 */

// biome-ignore-all assist/source/organizeImports: the `#region` markers below
// pin import blocks the page reproduces verbatim; sorting the harness's imports
// into them would move a marker and break the row this file backs.

import assert from "node:assert/strict";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { downloader, type Msg, type State } from "../../../examples/downloader";
import { fakeDoSqlStorage } from "../../__fixtures__/do-sql-storage";
import { fakeDoStorage } from "../../__fixtures__/do-storage";
import {
  type AgentMachineMsg,
  type AgentState,
  type AgentTurn,
  agentCancelMsg,
  defineAgent,
  tool,
} from "../../agent/index";
import type { AgentCmd } from "../../agent/machine";

import { fileJournal } from "../../node";

/** The file step 4 fences: this run's own, never the page's default. */
const dir = await mkdtemp(join(tmpdir(), "tea-make-durable-"));
process.env.DOWNLOAD_FILE = join(dir, "download.json");

// #region store
import { type Migrated, refuse, type Store } from "@kampus/tea";

/** Recognize a saved State, boot fresh on nothing, refuse anything else. */
function parse(raw: unknown): Migrated<State> {
  if (raw === null) return null;
  return typeof raw === "object" && "_tag" in raw
    ? (raw as State)
    : refuse("not a saved State");
}

function memStore(box: { snapshot: string | null }): Store<State> {
  return {
    load: () => Promise.resolve(box.snapshot),
    save: (state) => {
      box.snapshot = JSON.stringify(state);
      return Promise.resolve();
    },
    migrate: (raw) => parse(typeof raw === "string" ? JSON.parse(raw) : raw),
  };
}
// #endregion store

// #region boot
import { run } from "@kampus/tea/promise";

const box = { snapshot: null as string | null };

const a = await run(downloader, { store: memStore(box) }).ready;
await a.dispatch({ _tag: "start", total: 3 });
await a.dispatch({ _tag: "chunk", size: 1 }); // _tag is now "downloading"
await a.stop(); // box.snapshot now holds the persisted Model
// #endregion boot

// #region resume
const b = await run(downloader, { store: memStore(box) }).ready;

const resumed = b.getState(); // _tag "downloading", received 1: where A stopped
// #endregion resume

// #region fence
import type { OnError } from "@kampus/tea";
import { fileStore } from "@kampus/tea/node";

// A fenced run must be given a sink, or it does not compile.
const onError: OnError = (error, { phase }) => {
  console.error(`download run, ${phase}:`, error);
};

const file = process.env.DOWNLOAD_FILE ?? "download.json";
const first = await run(downloader, {
  store: fileStore(file, parse, { fenced: true }),
  onError,
}).ready;
// #endregion fence

// #region second-writer
// Process B starts while A is still running. B reads the CURRENT version at
// boot, so B's own boot save swaps cleanly and B runs.
const second = await run(downloader, {
  store: fileStore(file, parse, { fenced: true }),
  onError,
}).ready; // resolves — B now holds the fence
// #endregion second-writer

// #region guard
import { StoreConflictError } from "@kampus/tea";

let takenOver = false;
try {
  await first.dispatch({ _tag: "start", total: 3 }); // A's next save
} catch (err) {
  if (!(err instanceof StoreConflictError)) throw err;
  takenOver = true; // another process owns this run now: stop dispatching
}
// #endregion guard

// #region per-call
// A host that ends its activation after each call retains the journal's storage.
import { z } from "zod";
import { defineMachine, logUpdates } from "../../index";
import type { Journal } from "../../persistence";
import { deadline } from "../../resilience";

const alarmState = z.object({
  due: z.number().nullable(),
  fired: z.array(z.number()),
});
const alarmMessage = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("schedule"), atMs: z.number() }),
  z.object({
    _tag: z.literal("deadline_exceeded"),
    id: z.string(),
    atMs: z.number(),
  }),
]);
type AlarmState = z.infer<typeof alarmState>;
type AlarmMessage = z.infer<typeof alarmMessage>;

// The feature owns this selector; its Sub and the host both read it.
const deadlinesFor = (s: AlarmState) =>
  s.due === null ? [] : [deadline.sub("reminder", s.due)];
const reminder = defineMachine({
  types: {
    model: {} as AlarmState,
    msg: {} as AlarmMessage,
    sub: {} as deadline.Subs,
  },
  init: (loaded) => [loaded ?? { due: null, fired: [] }, []],
  update: {
    schedule: (s, m) => [{ ...s, due: m.atMs }, []],
    deadline_exceeded: (s, m) => [
      { due: null, fired: [...s.fired, m.atMs] },
      [],
    ],
  },
  subs: [deadline.subs(deadlinesFor)],
});

async function call(
  journal: Journal,
  inputs: readonly { msg: AlarmMessage; id: string }[],
  now: number,
): Promise<number | null> {
  try {
    const rt = await run(reminder, {
      store: eventSourcedStore(journal, {
        state: alarmState,
        message: alarmMessage,
        command: z.never(),
      }),
      // No in-isolate timer: after stop, the host sets its external alarm.
      subscribe: { deadline: deadline.subscribeWith(() => () => {}) },
    }).ready;
    try {
      for (const d of deadlinesFor(rt.getState()).filter(
        (d) => d.atMs <= now,
      )) {
        await rt.dispatch(deadline.exceeded(d.id, d.atMs), {
          id: `alarm:${d.id}:${d.atMs}`,
        });
      }
      for (const { msg, id } of inputs) await rt.dispatch(msg, { id });
    } finally {
      await rt.stop();
    }
    return deadlinesFor(rt.getState()).reduce<number | null>(
      (next, d) => (next === null ? d.atMs : Math.min(next, d.atMs)),
      null,
    );
  } finally {
    await journal.close();
  }
}
// #endregion per-call

// #region external-work
import {
  Cmd,
  type DeliveryId,
  deliveryIdOf,
  logLedger,
  owed,
} from "../../index";
import { recover } from "@kampus/tea/promise";

const externalJobInput = z.object({ key: z.string() });
const externalJob = Cmd.define("external_job", {
  input: externalJobInput,
  ok: z.string(),
  err: [],
});
type ExternalJob = ReturnType<typeof externalJob>;

function handOff(
  enqueue: (work: { id: DeliveryId; cmd: ExternalJob }) => Promise<void>,
) {
  return recover(
    async (cmd: ExternalJob, ctx: unknown) => {
      const id = deliveryIdOf(ctx);
      if (id === undefined)
        throw new Error("external work needs a logged invocation");
      await enqueue({ id, cmd }); // Await only the external queue's durable acknowledgement.
      return owed();
    },
    // The queue stores the id with the job in one write and ignores the id after that.
    { _tag: "receipt", key: (cmd) => cmd.key },
  );
}
// After dispatch and stop: logLedger(await store.readLog()).surviving()
// #endregion external-work

// #region old-agent-log
import { logLedger as ledgerOf, type LogRead } from "@kampus/tea";

type AgentLog = LogRead<
  {
    readonly input?: string | null;
    readonly run: {
      readonly phase: string;
      readonly stepStates?: readonly { readonly input: unknown }[];
    };
  },
  {
    readonly _tag: string;
    readonly runId?: string;
    readonly id?: string;
    readonly cmd?: { readonly id?: string };
  },
  {
    readonly _tag: string;
    readonly id?: string;
    readonly input?: { readonly payload?: unknown };
  }
>;
type WakeDecision =
  | { readonly wake: true; readonly input: string }
  | { readonly wake: false; readonly why: string };

/** `requests`: your own record of each run you asked this log for, `runId` to input. */
function decideWake(
  log: AgentLog,
  requests: ReadonlyMap<string, string>,
): WakeDecision {
  const hold = (why: string) => ({ wake: false, why }) as const;
  const birth = log.records.find(({ record }) => record._tag === "birth");
  const born =
    birth?.record._tag === "birth" ? birth.record.state.input : undefined;
  const checkpoint = log.checkpoints?.at(-1);
  const covered = checkpoint?.through ?? 0;
  // The request the State holds where the first start meets it.
  let saved = checkpoint === undefined ? born : checkpoint.state.input;
  const toWire = new Set<string>(); // what the starts with no saved input were asked
  const onLog = new Set<string>();
  let entered = false; // a start or a cancel came before
  let current: { runId: string; original: string } | undefined;
  let coveredRun: typeof current; // the last start the checkpoint covers

  for (const { seq, record } of log.records) {
    if (record._tag !== "message") continue;
    const { _tag, runId } = record.msg;
    const first = !entered;
    if (_tag === "agent_start" || _tag === "agent_cancel") entered = true;
    // Any other message replayed first, as `agent_boot`, sets a missing request to `null`.
    else if (first && seq > covered) saved ??= null;
    if (_tag !== "agent_start" || runId === undefined) continue;
    if (runId === current?.runId) continue; // a repeated start changes nothing
    const original = requests.get(runId);
    if (original === undefined) return hold(`no record of what ${runId} asked`);
    onLog.add(runId);
    current = { runId, original };
    if (seq <= covered) {
      coveredRun = current;
      continue;
    }
    // The wake replays or applies this start.
    if (!first || saved === undefined) toWire.add(original);
    else if (saved !== original)
      return hold(
        `the wake asks ${JSON.stringify(saved)} for ${runId}, not "${original}"`,
      );
  }

  for (const runId of requests.keys())
    if (!onLog.has(runId)) return hold(`${runId} is not on the log`);
  if (current === undefined) return hold("no run is on the log");
  if (toWire.size > 1) return hold("its starts were asked different things");
  if (checkpoint !== undefined && coveredRun !== undefined) {
    // Before 0.41 a checkpoint kept the request as the input of the run's one stage.
    const { input, run } = checkpoint.state;
    const kept = input === undefined ? run.stepStates?.[0]?.input : input;
    if (kept === undefined && coveredRun === current)
      return hold("the checkpoint saved no request");
    if (kept !== undefined && kept !== coveredRun.original)
      return hold(`the checkpoint holds "${kept}" for ${coveredRun.runId}`);
  }

  // Before 0.41 no call had an id, so a wake cannot match its answer to the run.
  const owed = ledgerOf(log).surviving();
  const unnamed = owed.find(({ effect }) => effect.id === undefined);
  if (unnamed) return hold(`it owes "${unnamed.effect._tag}" with no call id`);
  // An answer can wait to be applied after its call is confirmed, so look at each one too.
  // 0.41 and 0.42 kept each model call's request, so compare it with its own run's.
  let runId: string | undefined;
  const runOf = new Map<string, string | undefined>(); // by the message a step applied
  for (const { seq, record } of log.records) {
    if (record._tag === "applied")
      for (const { effect } of record.owed) {
        if (effect._tag !== "resilient_run") continue;
        const prompt = effect.input?.payload as { input?: unknown } | null;
        const sent = prompt?.input;
        if (sent === undefined) continue; // logged without its prompt
        const asker = runOf.get(record.sourceId);
        if (asker === undefined || sent !== requests.get(asker))
          return hold(`a call of ${asker} asked ${JSON.stringify(sent)}`);
      }
    if (record._tag !== "message") continue;
    const { msg } = record;
    if (msg._tag === "agent_start") runId = msg.runId;
    runOf.set(record.id, runId);
    if (seq <= covered) continue;
    const isSummary = msg._tag === "compact_ok" || msg._tag === "compact_err";
    const call = isSummary ? msg : msg.cmd; // a summary's answer has the id itself
    if (call && call.id === undefined)
      return hold(`"${msg._tag}" answers a call with no id`);
  }
  return { wake: true, input: current.original };
}
// Before `run`: decideWake(await store.readLog(), requests)
// #endregion old-agent-log

// #region convert
import type { Schema } from "@kampus/tea";
import {
  type ConvertDoLogStorage,
  convertDoLog,
  doJournal,
} from "@kampus/tea/do";
import { eventSourcedStore } from "@kampus/tea/persistence";

// Inside each stored object, once, before `run`.
async function openDownload(
  storage: ConvertDoLogStorage,
  schemas: {
    state: Schema<State>;
    message: Schema<Msg>;
    command: Schema<never>;
  },
) {
  const options = { ...schemas, fenced: true } as const;
  const moved = await convertDoLog(storage, downloader, {
    ...options,
    ctx: undefined,
  });
  if (moved._tag === "refused") {
    throw new Error(`the old log is refused at ${moved.seq}: ${moved.reason}`);
  }
  return eventSourcedStore(doJournal(storage), options);
}
// #endregion convert

afterAll(async () => {
  // `first` is not stopped here: the refused save already stopped it.
  await b.stop();
  await second.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("docs/how-to/make-durable.md — it runs", () => {
  it("hands a Cmd back, re-hands its stable id, then accepts its answer on a later call", async () => {
    const externalState = z.object({ settled: z.array(z.string()) });
    const externalCommand = z.object({
      _tag: z.literal(externalJob.cmdType),
      ...externalJobInput.shape,
    });
    const externalMessage = z.discriminatedUnion("_tag", [
      z.object({ _tag: z.literal("submit"), ...externalJobInput.shape }),
      z.object({
        _tag: z.literal(externalJob.okType),
        cmd: externalCommand,
        value: z.string(),
        at: z.number(),
      }),
      z.object({
        _tag: z.literal(externalJob.errType),
        cmd: externalCommand,
        error: z.object({ _tag: z.literal("malformed_result") }),
        at: z.number(),
      }),
    ]);
    const work = defineMachine({
      types: {
        model: {} as z.infer<typeof externalState>,
        msg: {} as { _tag: "submit"; key: string },
      },
      cmds: [externalJob],
      init: (loaded) => [loaded ?? { settled: [] }, []],
      update: {
        submit: (s, m) => [s, [externalJob({ key: m.key })]],
        external_job_ok: (s, m) => [{ settled: [...s.settled, m.value] }, []],
        external_job_err: (s, m) => [
          { settled: [...s.settled, m.error._tag] },
          [],
        ],
      },
    });
    const handed: { id: DeliveryId; cmd: ExternalJob }[] = [];
    const accepted = new Map<DeliveryId, ExternalJob>();
    const handler = handOff(async ({ id, cmd }) => {
      handed.push({ id, cmd });
      if (!accepted.has(id)) accepted.set(id, cmd);
    });
    const path = join(dir, "external-jobs");
    for (let call = 0; call < 2; call += 1) {
      const journal = fileJournal(path);
      const store = eventSourcedStore(journal, {
        state: externalState,
        message: externalMessage,
        command: externalCommand,
      });
      const rt = await run(work, {
        store,
        interpret: { external_job: handler },
      }).ready;
      try {
        if (call === 0) await rt.dispatch({ _tag: "submit", key: "report-7" });
        await rt.stop();
        expect(rt.getState().settled).toEqual([]);
        expect(logLedger(await store.readLog()).surviving()).toEqual([
          { id: handed[0]?.id, effect: externalJob({ key: "report-7" }) },
        ]);
      } finally {
        await rt.stop();
        await journal.close();
      }
    }
    expect(handed).toHaveLength(2);
    expect(handed[1]).toEqual(handed[0]);
    expect(accepted.size).toBe(1);

    const firstDelivery = handed[0];
    if (!firstDelivery) throw new Error("missing external delivery");
    const journal = fileJournal(path);
    const store = eventSourcedStore(journal, {
      state: externalState,
      message: externalMessage,
      command: externalCommand,
    });
    const rt = await run(work, {
      store,
      interpret: { external_job: handler },
    }).ready;
    try {
      // #region external-answer
      // The host parses its worker reply, then uses this Cmd's own builder.
      const reply = { ...firstDelivery, value: "report-ready", atMs: 12_345 };
      await rt.dispatch(externalJob.ok(reply.cmd, reply.value, reply.atMs), {
        answerTo: reply.id,
      });
      // This admission is also the receipt, so there is no separate confirmation.
      await rt.stop();
      const stillOwed = logLedger(await store.readLog()).surviving();
      // #endregion external-answer
      expect(stillOwed).toEqual([]);
      expect(rt.getState().settled).toEqual(["report-ready"]);
    } finally {
      await rt.stop();
      await journal.close();
    }
    const nextJournal = fileJournal(path);
    const wake = await run(work, {
      store: eventSourcedStore(nextJournal, {
        state: externalState,
        message: externalMessage,
        command: externalCommand,
      }),
      interpret: { external_job: handler },
    }).ready;
    await wake.stop();
    await nextJournal.close();
    expect(wake.getState().settled).toEqual(["report-ready"]);
    expect(handed).toHaveLength(3);
  });

  it("reads an absolute next deadline across closed calls, then delivers the host's wake once", async () => {
    const path = join(dir, "reminders");
    const next = await call(
      fileJournal(path),
      [{ msg: { _tag: "schedule", atMs: 12_345 }, id: "request-1" }],
      10_000,
    );
    assert.equal(next, 12_345);
    assert.equal(await call(fileJournal(path), [], 11_000), next);
    assert.equal(await call(fileJournal(path), [], 12_345), null);
    assert.equal(await call(fileJournal(path), [], 12_345), null);
    const journal = fileJournal(path);
    try {
      const log = await eventSourcedStore(journal, {
        state: alarmState,
        message: alarmMessage,
        command: z.never(),
      }).readLog();
      assert.deepEqual(logUpdates(reminder, log).at(-1)?.state, {
        due: null,
        fired: [12_345],
      });
    } finally {
      await journal.close();
    }
  });

  it("step 2 saves through the Store on every dispatch", () => {
    expect(box.snapshot).not.toBeNull();
    expect(a.getState()).toEqual({
      _tag: "downloading",
      received: 1,
      total: 3,
    });
  });

  it("step 3 resumes a fresh runtime where the first one stopped", () => {
    expect(resumed).toEqual(a.getState());
  });

  it("the Store refuses saved bytes it cannot read", () => {
    expect(parse(null)).toBeNull();
    expect(parse({ rows: [] })).toEqual(refuse("not a saved State"));
  });

  it("step 4: the newer starter takes the fence, and the older writer's next save is refused", async () => {
    const saved = async () => JSON.parse(await readFile(file, "utf8"));

    expect(takenOver).toBe(true);
    // A's refused save wrote nothing: the file is still B's boot save.
    expect(await saved()).toMatchObject({ _tag: "idle" });

    await second.dispatch({ _tag: "start", total: 3 });
    expect(await saved()).toMatchObject({ _tag: "downloading" });
  });
  it("opens a Durable Object's download log, and answers none when there is no old log to move", async () => {
    const sql = fakeDoSqlStorage();
    const kv = fakeDoStorage().storage;
    const storage = {
      ...kv,
      sql: sql.storage.sql,
      transactionSync: sql.storage.transactionSync,
    } as unknown as ConvertDoLogStorage;
    const passing = <T>(): Schema<T> => ({
      safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
    });
    const store = await openDownload(storage, {
      state: passing(),
      message: passing(),
      command: passing(),
    });
    const rt = await run(downloader, {
      store,
      onError: (error) => {
        throw error;
      },
    }).ready;
    await rt.dispatch({ _tag: "start", total: 3 });
    await rt.stop();
    const again = await run(downloader, {
      store: await openDownload(storage, {
        state: passing(),
        message: passing(),
        command: passing(),
      }),
      onError: (error) => {
        throw error;
      },
    }).ready;
    expect(again.getState()).toEqual({
      _tag: "downloading",
      received: 0,
      total: 3,
    });
    await again.stop();
    sql.dispose();
  });
});

describe("the check before a wake of an old agent log", () => {
  const anything = <T>(): Schema<T> => ({
    safeParse: (raw: unknown) => ({ success: true, data: raw as T }),
  });
  const writers = fileURLToPath(
    new URL("../../agent/fixtures/written-by-old-writers/", import.meta.url),
  );
  const BORN = "Summarize the documents";

  /** A copy of a released writer's log, or of its first `frames`. */
  async function copyOf(log: string, frames?: number) {
    const path = await mkdtemp(join(dir, "old-agent-"));
    await cp(join(writers, log), path, { recursive: true });
    const file = join(path, (await readdir(path))[0] ?? "");
    const bytes = () => readFile(file, "utf8");
    if (frames !== undefined) {
      const lines = (await bytes()).split("\n").slice(0, frames);
      await writeFile(file, `${lines.join("\n")}\n`);
    }
    const store = () =>
      eventSourcedStore(fileJournal(path), {
        state: anything<AgentState<string>>(),
        message: anything<AgentMachineMsg>(),
        command: anything<AgentCmd>(),
        snapshotEvery: 1_000,
      });
    const compaction = log.includes("/queued/")
      ? { compactWhen: ({ turns }: { turns: number }) => turns >= 2 }
      : undefined;
    return { file, bytes, store, compaction };
  }
  type Copy = Awaited<ReturnType<typeof copyOf>>;

  // A scripted model and a read that answers from its input: neither reaches
  // anything outside this test, so asking either again does no harm.
  const again = { _tag: "repeat" } as const;
  const reading = (ran: (n: number) => void) =>
    tool(
      "read",
      {
        description: "Read one document.",
        input: z.object({ n: z.number() }),
        ok: z.string(),
        err: [],
        recovery: again,
      },
      async ({ n }, _ctx, { ok }) => {
        ran(n);
        return ok(`document ${n}`);
      },
    );

  /** Wakes the run for `input`, and answers what it asked its model and its tool. */
  async function wake(
    { store, compaction }: Copy,
    input: string,
    onError: (error: unknown) => void = () => {},
  ): Promise<string[]> {
    const asked: string[] = [];
    const wired = defineAgent({
      model: async (messages) => {
        for (const message of messages)
          if (message.role === "user") asked.push(String(message.content));
        return { content: "done", toolCalls: [] };
      },
      modelRecovery: again,
      tools: [reading((n) => asked.push(`read ${n}`))],
      instructions: "Read two documents, then answer.",
      ...(compaction ? { compaction } : {}),
    }).machine(input);
    const rt = await run(wired.machine, {
      ...wired,
      store: store() as never,
      ctx: {},
      onError,
    }).ready;
    await rt.idle();
    await rt.stop();
    return asked;
  }

  /** What a host does: decide, and open the log only when the check says so. */
  async function guarded(copy: Copy, requests: Record<string, string>) {
    const decision = decideWake(
      await copy.store().readLog(),
      new Map(Object.entries(requests)),
    );
    return {
      decision,
      asked: decision.wake ? await wake(copy, decision.input) : [],
    };
  }

  // 0.44 wrote both: born for "X", then a restarted host started the run for "Y".
  it("wakes a run started for another request than its birth's only from a checkpoint", async () => {
    const covered = await guarded(
      await copyOf("0.44.0/rewired/every-step-active"),
      { "run-1": "Y" },
    );
    expect(covered).toEqual({
      decision: { wake: true, input: "Y" },
      asked: ["Y"],
    });

    const log = "0.44.0/rewired/long-tail-active";
    // Unchecked, the wake asks for the birth's request, whichever one it is given.
    expect(await wake(await copyOf(log), "Y")).toEqual(["X"]);
    const copy = await copyOf(log);
    const before = await copy.bytes();
    expect(await guarded(copy, { "run-1": "Y" })).toEqual({
      decision: {
        wake: false,
        why: 'the wake asks "X" for run-1, not "Y"',
      },
      asked: [],
    });
    expect(await copy.bytes()).toBe(before);
    // 0.44 kept no prompt, so nothing on the log contradicts a record that says "X".
    expect((await guarded(copy, { "run-1": "X" })).asked).toEqual(["X"]);
  });

  describe("a model call 0.42 logged with its request", () => {
    // Born for "X", and started for "Y" by a restarted host.
    const rewired = "0.42.0/rewired/long-tail-active";
    // Born for "X" as far as the log says, with every call asking for BORN.
    const reborn = async (frames: number) => {
      const copy = await copyOf("0.42.0/long-tail-active", frames);
      const [birth = "", ...rest] = (await copy.bytes()).split("\n");
      expect(birth).toContain(BORN);
      const changed = [birth.replace(BORN, "X"), ...rest].join("\n");
      await writeFile(copy.file, changed);
      return copy;
    };

    it.each([
      { name: "the run's first call", copy: () => copyOf(rewired), sent: "Y" },
      ...[3, 6, 8, 15].map((frames) => ({
        name: `${frames} frames of a longer run`,
        copy: () => reborn(frames),
        sent: BORN,
      })),
    ])("holds $name when the host's record says otherwise", async ({
      copy: open,
      sent,
    }) => {
      const copy = await open();
      const before = await copy.bytes();
      expect(await guarded(copy, { "run-1": "X" })).toEqual({
        decision: { wake: false, why: `a call of run-1 asked "${sent}"` },
        asked: [],
      });
      expect(await copy.bytes()).toBe(before);
      // The birth contradicts the right record too, and no input repairs that.
      expect(await guarded(copy, { "run-1": sent })).toMatchObject({
        decision: { wake: false },
        asked: [],
      });
      expect(await copy.bytes()).toBe(before);
    });

    it("is asked for the other request by an unchecked wake", async () => {
      expect(await wake(await copyOf(rewired), "X")).toEqual(["Y"]);
      // The log already holds this turn's answer to its read, so that is not run again.
      expect(await wake(await reborn(8), "X")).toEqual([BORN]);
    });

    it("wakes from a checkpoint that agrees with it", async () => {
      const copy = await copyOf("0.42.0/rewired/every-step-active");
      expect(await guarded(copy, { "run-1": "Y" })).toEqual({
        decision: { wake: true, input: "Y" },
        asked: ["Y"],
      });
    });
  });

  it("wakes a run whose birth holds the recorded request", async () => {
    const copy = await copyOf("0.44.0/long-tail-active", 3); // lost in its first call
    expect(await guarded(copy, { "run-1": BORN })).toEqual({
      decision: { wake: true, input: BORN },
      asked: [BORN],
    });
  });

  it.each<{ frames: number; requests: Record<string, string>; why: string }>([
    { frames: 2, requests: {}, why: "no record of what run-1 asked" },
    {
      frames: 1,
      requests: { "run-1": BORN },
      why: "run-1 is not on the log",
    },
    { frames: 1, requests: {}, why: "no run is on the log" },
  ])("holds the log and touches nothing: $why", async ({
    frames,
    requests,
    why,
  }) => {
    const copy = await copyOf("0.44.0/long-tail-active", frames);
    const before = await copy.bytes();
    expect(await guarded(copy, requests)).toEqual({
      decision: { wake: false, why },
      asked: [],
    });
    expect(await copy.bytes()).toBe(before);
  });

  // 0.40.1 lost this run in its first tool call, with a checkpoint at every step.
  describe("a tool call logged before 0.41, with no id", () => {
    const owing = () => copyOf("0.40.1/later-call/every-step-active", 6);

    it("is left owed by an unchecked wake, which runs nothing and says so", async () => {
      const copy = await owing();
      const before = await copy.bytes();
      const told: unknown[] = [];
      expect(await wake(copy, BORN, (error) => told.push(error))).toEqual([]);
      expect(told).toMatchObject([
        {
          _tag: "UnresolvedDeliveryNotice",
          operation: "read",
          why: expect.stringContaining("names no turn"),
        },
      ]);
      expect(await copy.bytes()).toBe(before);
    });

    it.each([
      { record: "Z", why: `the checkpoint holds "${BORN}" for run-1` },
      { record: BORN, why: 'it owes "read" with no call id' },
    ])("holds the log when the host's record says $record", async ({
      record,
      why,
    }) => {
      const copy = await owing();
      const before = await copy.bytes();
      expect(await guarded(copy, { "run-1": record })).toEqual({
        decision: { wake: false, why },
        asked: [],
      });
      expect(await copy.bytes()).toBe(before);
      expect(ledgerOf(await copy.store().readLog()).surviving()).toMatchObject([
        { effect: { _tag: "read", callId: "c1" } },
      ]);
    });
  });

  // The summary's answer is admitted and its call confirmed, but it is not applied.
  describe("a summary answered behind three stale timers", () => {
    const queued = (writer: string) =>
      copyOf(`${writer}/queued/every-step-active`, 23);

    it("is asked for again by an unchecked wake when it has no id", async () => {
      const { store, compaction } = await queued("0.40.1");
      expect(ledgerOf(await store().readLog()).surviving()).toEqual([]);
      let calls = 0;
      await defineAgent({
        model: async () => {
          calls += 1;
          return { content: "done", toolCalls: [] };
        },
        modelRecovery: again,
        tools: [reading(() => {})],
        instructions: "Read two documents, then answer.",
        ...(compaction ? { compaction } : {}),
      }).run(BORN, { store: store() as never, onError: () => {} });
      expect(calls).toBe(2); // the summary again, then the turn after it
    });

    it.each([
      "compact_ok",
      "compact_err",
    ])("holds the log when a %s has no id", async (answer) => {
      const copy = await queued("0.40.1");
      const written = await copy.bytes();
      await writeFile(copy.file, written.replace("compact_ok", answer));
      const before = await copy.bytes();
      expect(await guarded(copy, { "run-1": BORN })).toEqual({
        decision: {
          wake: false,
          why: `"${answer}" answers a call with no id`,
        },
        asked: [],
      });
      expect(await copy.bytes()).toBe(before);
    });

    it("still wakes when it has its id", async () => {
      expect(await guarded(await queued("0.44.0"), { "run-1": BORN })).toEqual({
        decision: { wake: true, input: BORN },
        asked: [BORN], // only the turn after it
      });
    });
  });

  it.each(
    ["0.42.0", "0.44.0"].flatMap((writer) =>
      ["every-step", "long-tail"].map((log) => `${writer}/${log}`),
    ),
  )("still wakes %s, active and cancelled", async (log) => {
    const requests = { "run-1": BORN };
    const decision = { wake: true, input: BORN };
    expect(await guarded(await copyOf(`${log}-active`), requests)).toEqual({
      decision,
      asked: [BORN],
    });
    expect(await guarded(await copyOf(`${log}-cancelled`), requests)).toEqual({
      decision,
      asked: [],
    });
  });

  it("wires the recorded request for an unapplied start over a birth that saved none", async () => {
    const copy = await copyOf("0.40.1/first-call/long-tail-active", 2);
    expect(await guarded(copy, { "run-1": "Original" })).toEqual({
      decision: { wake: true, input: "Original" },
      asked: ["Original"],
    });
  });

  it("holds an unapplied start behind an `agent_boot` when the birth saved no request", async () => {
    const log = "0.40.1/booted/long-tail-active";
    // Unchecked, the wake asks the model for nothing, though it is given the request.
    expect(await wake(await copyOf(log, 4), BORN)).toEqual([]);
    const copy = await copyOf(log, 4);
    const before = await copy.bytes();
    expect(await guarded(copy, { "run-1": BORN })).toEqual({
      decision: {
        wake: false,
        why: `the wake asks null for run-1, not "${BORN}"`,
      },
      asked: [],
    });
    expect(await copy.bytes()).toBe(before);
  });

  type AgentLogMsg = Parameters<
    typeof decideWake
  >[0]["records"][number]["record"] extends infer R
    ? R extends { _tag: "message"; msg: infer M }
      ? M
      : never
    : never;

  it("wakes replacing starts only for one request they share", async () => {
    const log = await (await copyOf("0.44.0/long-tail-active", 1))
      .store()
      .readLog();
    const holding = (...msgs: AgentLogMsg[]) => ({
      ...log,
      records: [
        ...log.records,
        ...msgs.map((msg, i) => ({
          seq: i + 2,
          record: { _tag: "message" as const, id: `m${i}`, at: i, msg },
        })),
      ],
    });
    const starting = (runId: string) => ({ _tag: "agent_start", runId });
    const asks = (requests: Record<string, string>) =>
      new Map(Object.entries({ a: BORN, ...requests }));

    const three = holding(starting("a"), starting("b"), starting("c"));
    expect(decideWake(three, asks({ b: "B", c: "C" }))).toEqual({
      wake: false,
      why: "its starts were asked different things",
    });
    expect(decideWake(three, asks({ b: "B", c: "B" }))).toEqual({
      wake: true,
      input: "B",
    });
    // `b` is admitted before the step that starts `a` is applied. Each call is its own run's.
    const both = holding(starting("a"), starting("b"));
    const calling = (
      sourceId: string,
      id: string,
      input: string,
      seq: number,
    ) => ({
      seq,
      record: {
        _tag: "applied" as const,
        sourceId,
        owed: [
          {
            _tag: "effect_owed" as const,
            id: seq,
            effect: {
              _tag: "resilient_run",
              id,
              input: { payload: { input } },
            },
          },
        ],
        timers: [],
      },
    });
    const called = (b: string) => ({
      ...both,
      records: [
        ...both.records,
        calling("m0", "a:0:act:0", BORN, 4),
        calling("m1", "b:0:act:0", b, 5),
      ],
    });
    expect(decideWake(called("B"), asks({ b: "B" }))).toEqual({
      wake: true,
      input: "B",
    });
    expect(decideWake(called(BORN), asks({ b: "B" }))).toEqual({
      wake: false,
      why: `a call of b asked "${BORN}"`,
    });
    // A checkpoint covers `a` only, and `b` starts after it.
    const [state] = log.records.flatMap(({ record }) =>
      record._tag === "birth" ? [record.state] : [],
    );
    if (state === undefined) throw new Error("the log has no birth");
    const replaced = (input: string | undefined) => {
      const { input: _born, ...none } = state;
      const kept = input === undefined ? none : { ...state, input };
      return {
        ...holding(starting("a"), starting("b")),
        checkpoints: [{ through: 2, state: kept as typeof state }],
      };
    };
    const first = replaced("First");
    const recorded = (a: string, b: string) =>
      new Map(Object.entries({ a, b }));
    expect(decideWake(first, recorded("First", "Second"))).toEqual({
      wake: true,
      input: "Second",
    });
    expect(decideWake(first, recorded("Second", "First"))).toEqual({
      wake: false,
      why: 'the checkpoint holds "First" for a',
    });
    // A run that finished before 0.41 saved no request, and the wake asks nothing for it.
    expect(
      decideWake(replaced(undefined), recorded("First", "Second")),
    ).toEqual({
      wake: true,
      input: "Second",
    });
    const answered = holding(starting("a"), { _tag: "read_ok", cmd: {} });
    expect(decideWake(answered, asks({}))).toEqual({
      wake: false,
      why: '"read_ok" answers a call with no id',
    });
    // A cancel before any start leaves the first start with no request of its own on the log.
    const cancelled = holding(agentCancelMsg(1), starting("a"));
    expect(decideWake(cancelled, new Map([["a", "A"]]))).toEqual({
      wake: true,
      input: "A",
    });
  });

  it("drops a turn when `keepTurns` changes while a summary is owed", async () => {
    const path = await mkdtemp(join(dir, "keep-turns-"));
    const open = async (
      keepTurns: number,
      model: (prompt: string) => Promise<AgentTurn>,
    ) => {
      const wired = defineAgent({
        model: (messages) => model(JSON.stringify(messages)),
        modelRecovery: again,
        tools: [reading(() => {})],
        instructions: "Read four documents, then answer.",
        compaction: { keepTurns, compactWhen: ({ turns }) => turns >= 4 },
      }).machine(BORN);
      const store = eventSourcedStore(fileJournal(path), {
        state: anything<never>(),
        message: anything<never>(),
        command: anything<never>(),
      });
      return run(wired.machine, {
        ...wired,
        store,
        ctx: {},
        onError: (error) => {
          throw error;
        },
      }).ready;
    };
    let n = 0;
    let lost = () => {};
    const inSummary = new Promise<void>((resolve) => {
      lost = resolve;
    });
    const first = await open(2, async () => {
      n += 1;
      if (n === 5) {
        lost();
        return new Promise(() => {});
      }
      const call = { callId: `c${n}`, name: "read", args: { n } };
      return { content: "", toolCalls: [call] };
    });
    void first.dispatch({ _tag: "agent_start", runId: "run-1", at: 1 });
    await inSummary; // and the process dies here, so `first` is never stopped

    const prompts: string[] = [];
    const woken = await open(1, async (prompt) => {
      prompts.push(prompt);
      return { content: "done", toolCalls: [] };
    });
    await woken.idle();
    expect(woken.getState().run.phase).toBe("done");
    await woken.stop();
    // The owed summary covers the turns 2 leaves out; the turn after it keeps only 1.
    expect(prompts.map((p) => p.match(/document \d/g))).toEqual([
      ["document 1", "document 2"],
      ["document 4"],
    ]);
  });
});
