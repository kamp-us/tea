/**
 * A save interrupted around its reply, on both engines.
 *
 * `examples/save-note.ts` is the machine the make-durable how-to shows. Each test runs it
 * live over a recording journal, copies a prefix of what that run appended, whole batches
 * only, and wakes a fresh run on the copy: the log a process that died there leaves.
 *
 * What a wake owes:
 *   - `restore` is asked with the State after the replay and every admitted input;
 *   - `null` retires a save only on that request's own answer: confirmed, never run;
 *   - with no answer in the log the save runs again under its first delivery id, whether
 *     or not the receiver already did the write. The log cannot tell the two apart.
 *
 * The receiver is idempotent, so an extra invocation leaves the notes right. The handler
 * calls are therefore compared on their own; the negative control proves that they catch it.
 */
import {
  type DeliveryId,
  deliveryIdOf,
  logLedger,
  logUpdates,
  type OnError,
} from "@kampus/tea";
import { memoryJournal } from "@kampus/tea/mem";
import type { Journal } from "@kampus/tea/persistence";
import {
  recover as recoverPromise,
  run as runPromise,
  UnresolvedDeliveryNotice,
} from "@kampus/tea/promise";
import { Effect, Exit, Scope } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type NotebookState,
  notebook,
  notebookStore,
  openNotebook,
  type SaveCmd,
  type SaveReply,
  save,
  saveOutcome,
} from "../../examples/save-note";
import { recover as recoverEffect, run as runEffect } from "./index";

type Store = ReturnType<typeof notebookStore>;
type Handler = (cmd: SaveCmd, id: DeliveryId | undefined) => Promise<SaveReply>;
type Live = {
  request(requestId: string, text: string): Promise<void>;
  getState(): NotebookState;
  stop(): Promise<void>;
};
type Open = (store: Store, handle: Handler, onError?: OnError) => Promise<Live>;

/** Every cell here makes the page's choice: `receiver` below keeps its law. */
const receipt = {
  _tag: "receipt",
  key: (cmd: SaveCmd) => cmd.requestId,
} as const;

const requested = (requestId: string, text: string) =>
  ({ _tag: "user_requested_save", requestId, text }) as const;

const openPromise: Open = async (store, handle, onError) => {
  const rt = await runPromise(notebook, {
    store,
    ...(onError && { onError }),
    interpret: {
      save: recoverPromise(
        async (cmd: SaveCmd, ctx) =>
          saveOutcome(await handle(cmd, deliveryIdOf(ctx))),
        receipt,
      ),
    },
  }).ready;
  return {
    request: (id, text) => rt.dispatch(requested(id, text)),
    getState: () => rt.getState(),
    stop: () => rt.stop(),
  };
};

const openEffect: Open = async (store, handle, onError) => {
  const scope = Scope.makeUnsafe();
  const booting = await Effect.runPromise(
    runEffect(notebook, {
      store,
      ...(onError && { onError }),
      interpret: {
        save: recoverEffect(
          (cmd: SaveCmd, ctx) =>
            Effect.promise(() => handle(cmd, deliveryIdOf(ctx))).pipe(
              Effect.map(saveOutcome),
              Effect.flatMap((outcome) =>
                outcome._tag === "Ok"
                  ? Effect.succeed(outcome.value)
                  : Effect.fail(outcome.error),
              ),
            ),
          receipt,
        ),
      },
    }).pipe(Scope.provide(scope)),
  );
  const rt = await Effect.runPromise(booting.ready);
  return {
    request: (id, text) => Effect.runPromise(rt.dispatch(requested(id, text))),
    getState: () => rt.getState(),
    stop: async () => {
      await Effect.runPromise(rt.stop());
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
};

/**
 * The remote notebook: a request id it has seen answers with the note it already made,
 * and is refused for another text.
 */
function receiver(stored: Iterable<readonly [string, number]> = []) {
  const notes = new Map(stored);
  const texts = new Map([...notes].map(([id]) => [id, "milk"]));
  return {
    notes,
    save: (requestId: string, text = "milk"): number => {
      if ((texts.get(requestId) ?? text) !== text)
        throw new Error(`${requestId} was used for ${texts.get(requestId)}`);
      texts.set(requestId, text);
      const note = notes.get(requestId) ?? 7 + notes.size;
      notes.set(requestId, note);
      return note;
    },
  };
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

type Batch = Parameters<Journal["append"]>;

function recordingJournal() {
  const journal = memoryJournal();
  const batches: Batch[] = [];
  const recording: Journal = {
    ...journal,
    append: (...batch) => {
      batches.push(batch);
      return journal.append(...batch);
    },
  };
  return { journal: recording, batches };
}

async function journalOf(batches: readonly Batch[]): Promise<Journal> {
  const copy = memoryJournal();
  for (const batch of batches)
    expect(await copy.append(...batch)).toMatchObject({ _tag: "appended" });
  return copy;
}

/** What a log holds, named the way the tests cut and compare it. */
async function readLog(journal: Journal) {
  const log = await notebookStore(journal).readLog();
  const records = log.records.map(({ record }) => record);
  const answers = new Map(
    records.flatMap((record) =>
      record._tag === "message" && record.msg._tag === "save_ok"
        ? [[record.id, record.msg] as const]
        : [],
    ),
  );
  return {
    /** Each request's note, in the order its answer was admitted. */
    admitted: [...answers.values()].map(
      (msg) => [msg.cmd.requestId, msg.value.note] as const,
    ),
    /** Each request's note, in the order its answer was applied. */
    applied: logUpdates(notebook, log).flatMap(({ event }) =>
      event._tag === "save_ok"
        ? [[event.cmd.requestId, event.value.note] as const]
        : [],
    ),
    /** Admitted messages no applied record names yet. */
    pending: records.flatMap((record) =>
      record._tag === "message" &&
      !records.some((r) => r._tag === "applied" && r.sourceId === record.id)
        ? [
            record.msg._tag === "user_requested_save"
              ? `request ${record.msg.requestId}`
              : `answer ${record.msg.cmd.requestId}`,
          ]
        : [],
    ),
    confirmed: records.flatMap((record) =>
      record._tag === "confirmed" ? [record.event.id] : [],
    ),
    surviving: logLedger(log)
      .surviving()
      .map(({ id, effect }) => [id, effect.requestId] as const),
  };
}

/** The State in the log's newest checkpoint, which is where a wake starts. */
async function checkpointed(journal: Journal): Promise<unknown> {
  const read = await journal.read(JSON.stringify(["default", "log"]), 0);
  if (read._tag !== "read") throw new Error("the log is unreadable");
  return read.entries
    .map(({ record }) => JSON.parse(record).snapshot?.state)
    .filter((state) => state !== undefined)
    .at(-1);
}

const hook = save.loggedCmd;
if (hook === undefined) throw new Error("the example lost its loggedCmd");
const pageRestore = hook.restore;

/** Wake a run on `journal`, let it settle, and report everything it did. */
async function wake(
  open: Open,
  journal: Journal,
  remote: ReturnType<typeof receiver>,
  snapshotEvery: number,
  restore: typeof pageRestore = pageRestore,
) {
  const calls: (readonly [DeliveryId | undefined, string])[] = [];
  const decisions: {
    readonly requestId: string;
    readonly state: unknown;
    readonly retired: boolean;
  }[] = [];
  const spy = vi.spyOn(hook as typeof hook & object, "restore");
  spy.mockImplementation((kept, state) => {
    const cmd = restore(kept, state);
    decisions.push({
      requestId: kept.requestId,
      state: structuredClone(state),
      retired: cmd === null,
    });
    return cmd;
  });
  const live = await open(
    notebookStore(journal, snapshotEvery),
    async (cmd, id) => {
      calls.push([id, cmd.requestId]);
      return remote.save(cmd.requestId, cmd.text);
    },
  );
  return {
    live,
    calls,
    decisions,
    /** Wait until nothing is pending or owed, stop, and read back what the wake left. */
    settle: async () => {
      await vi.waitFor(async () =>
        expect(await readLog(journal)).toMatchObject({
          pending: [],
          surviving: [],
        }),
      );
      await live.stop();
      const { applied, confirmed, surviving } = await readLog(journal);
      return {
        calls: [...calls],
        notes: [...remote.notes],
        applied,
        confirmed,
        surviving,
      };
    },
  };
}

afterEach(() => vi.restoreAllMocks());

const engines = [
  { engine: "Promise", open: openPromise },
  { engine: "Effect", open: openEffect },
];
// 1 puts a checkpoint on every applied step, so a wake starts from the newest State.
// 100 writes none after birth, so a wake replays every applied step.
const logs = [
  { log: "a checkpoint", snapshotEvery: 1 },
  { log: "the tail", snapshotEvery: 100 },
];
const cases = engines.flatMap((e) => logs.map((l) => ({ ...e, ...l })));

/** The longest prefix of `batches` whose log `keep` accepts, on a journal of its own. */
async function cutWhere(
  batches: readonly Batch[],
  keep: (log: Awaited<ReturnType<typeof readLog>>) => boolean,
): Promise<Journal> {
  for (let n = batches.length; n > 0; n -= 1) {
    const prefix = await journalOf(batches.slice(0, n));
    if (keep(await readLog(prefix))) return prefix;
  }
  throw new Error("the live run left no such prefix");
}

/** A completed live `Save("milk")`, and where its appends cut around the reply. */
async function savedMilk(open: Open, snapshotEvery: number) {
  const { journal, batches } = recordingJournal();
  const remote = receiver();
  const live = await open(notebookStore(journal, snapshotEvery), async (cmd) =>
    remote.save(cmd.requestId, cmd.text),
  );
  await live.request("milk-1", "milk");
  await live.stop();
  return {
    beforeAdmission: () =>
      cutWhere(batches, (log) => log.admitted.length === 0),
    beforeApplication: () =>
      cutWhere(
        batches,
        (log) => log.admitted.length === 1 && log.applied.length === 0,
      ),
    beforeConfirmation: () =>
      cutWhere(
        batches,
        (log) => log.applied.length === 1 && log.confirmed.length === 0,
      ),
  };
}

/** The original request recovers 7 with no more work; the same text asked anew is 8. */
async function repeatThenAskAnew(
  live: Live,
  calls: readonly unknown[],
  remote: ReturnType<typeof receiver>,
) {
  const before = calls.length;
  await live.request("milk-1", "milk");
  expect(live.getState().requests["request:milk-1"]).toEqual({
    status: "saved",
    text: "milk",
    note: 7,
  });
  expect(calls).toHaveLength(before);
  expect(remote.save("milk-1")).toBe(7);
  expect([...remote.notes]).toEqual([["milk-1", 7]]);

  await live.request("milk-2", "milk");
  await vi.waitFor(() =>
    expect(live.getState().requests["request:milk-2"]).toEqual({
      status: "saved",
      text: "milk",
      note: 8,
    }),
  );
  expect(calls).toHaveLength(before + 1);
  expect([...remote.notes]).toEqual([
    ["milk-1", 7],
    ["milk-2", 8],
  ]);
}

const saved = (note: number, text = "milk") => ({
  status: "saved",
  text,
  note,
});
const saving = (text = "milk") => ({ status: "saving", text });

describe.each(cases)("$engine, waking from $log", ({ open, snapshotEvery }) => {
  it.each([
    { write: "landed", stored: [["milk-1", 7]] as const },
    { write: "never landed", stored: [] },
  ])("invokes a save with no admitted reply again, under the same delivery id, when the write $write", async ({
    stored,
  }) => {
    const cuts = await savedMilk(open, snapshotEvery);
    const journal = await cuts.beforeAdmission();
    expect(await readLog(journal)).toEqual({
      admitted: [],
      applied: [],
      pending: [],
      confirmed: [],
      surviving: [[1, "milk-1"]],
    });

    const remote = receiver(stored);
    const woken = await wake(open, journal, remote, snapshotEvery);
    expect(woken.decisions).toEqual([
      {
        requestId: "milk-1",
        state: { requests: { "request:milk-1": saving() } },
        retired: false,
      },
    ]);
    await vi.waitFor(() =>
      expect(woken.live.getState().requests["request:milk-1"]).toEqual(
        saved(7),
      ),
    );
    await repeatThenAskAnew(woken.live, woken.calls, remote);
    expect(await woken.settle()).toEqual({
      calls: [
        [1, "milk-1"],
        [2, "milk-2"],
      ],
      notes: [
        ["milk-1", 7],
        ["milk-2", 8],
      ],
      applied: [
        ["milk-1", 7],
        ["milk-2", 8],
      ],
      confirmed: [1, 2],
      surviving: [],
    });
  });

  it.each([
    {
      point: "admitted and not applied",
      cut: "beforeApplication",
      log: { applied: [], pending: ["answer milk-1"] },
    },
    {
      point: "applied and not confirmed",
      cut: "beforeConfirmation",
      log: { applied: [["milk-1", 7]], pending: [] },
    },
  ] as const)("retires a save whose reply was $point", async ({ cut, log }) => {
    const cuts = await savedMilk(open, snapshotEvery);
    const journal = await cuts[cut]();
    expect(await readLog(journal)).toEqual({
      ...log,
      admitted: [["milk-1", 7]],
      confirmed: [],
      surviving: [[1, "milk-1"]],
    });
    // Where the wake finds the answer: in the checkpoint, or only by replaying the tail.
    const inCheckpoint = {
      requests: { "request:milk-1": log.applied.length ? saved(7) : saving() },
    };
    expect(await checkpointed(journal)).toEqual(
      snapshotEvery === 1 ? inCheckpoint : undefined,
    );

    const remote = receiver([["milk-1", 7]]);
    const woken = await wake(open, journal, remote, snapshotEvery);
    expect(woken.decisions).toEqual([
      {
        requestId: "milk-1",
        state: { requests: { "request:milk-1": saved(7) } },
        retired: true,
      },
    ]);
    expect(woken.calls).toEqual([]);
    expect((await readLog(journal)).confirmed).toEqual([1]);
    await repeatThenAskAnew(woken.live, woken.calls, remote);
    expect(await woken.settle()).toEqual({
      calls: [[2, "milk-2"]],
      notes: [
        ["milk-1", 7],
        ["milk-2", 8],
      ],
      applied: [
        ["milk-1", 7],
        ["milk-2", 8],
      ],
      confirmed: [1, 2],
      surviving: [],
    });
  });

  it("decides after every pending input, and only on the request's own answer", async () => {
    // The live run dies here: milk-1's reply is in, milk-2's handler has not answered and
    // holds the turn, so milk-1's reply and the request for eggs are admitted and pending.
    const { journal: live, batches } = recordingJournal();
    const remote = receiver();
    const milk1 = gate();
    const milk2 = gate();
    const first = await open(
      notebookStore(live, snapshotEvery),
      async (cmd) => {
        if (cmd.requestId === "milk-1") await milk1.opened;
        if (cmd.requestId === "milk-2") await milk2.opened;
        return remote.save(cmd.requestId, cmd.text);
      },
    );
    const sent = ["milk-1", "milk-2"].map((id) => first.request(id, "milk"));
    sent.push(first.request("eggs-1", "eggs"));
    await vi.waitFor(async () =>
      expect((await readLog(live)).pending).toEqual([
        "request milk-2",
        "request eggs-1",
      ]),
    );
    milk1.open();
    await vi.waitFor(async () =>
      expect(await readLog(live)).toEqual({
        admitted: [["milk-1", 7]],
        applied: [],
        pending: ["request eggs-1", "answer milk-1"],
        confirmed: expect.any(Array),
        surviving: expect.any(Array),
      }),
    );
    const journal = await cutWhere(
      batches,
      (log) => log.admitted.length === 1 && log.confirmed.length === 0,
    );
    const crashed = receiver(remote.notes);
    milk2.open();
    await Promise.all(sent);
    await first.stop();

    expect(await readLog(journal)).toEqual({
      admitted: [["milk-1", 7]],
      applied: [],
      pending: ["request eggs-1", "answer milk-1"],
      confirmed: [],
      surviving: [
        [1, "milk-1"],
        [2, "milk-2"],
      ],
    });
    const woken = await wake(open, journal, crashed, snapshotEvery);
    // Both milk saves are decided against one State, after both pending inputs.
    const state = {
      requests: {
        "request:milk-1": saved(7),
        "request:milk-2": saving(),
        "request:eggs-1": saving("eggs"),
      },
    };
    expect(
      woken.decisions.filter(({ requestId }) => requestId !== "eggs-1"),
    ).toEqual([
      { requestId: "milk-1", state, retired: true },
      { requestId: "milk-2", state, retired: false },
    ]);
    // The request for eggs was only admitted, so this is its first send, and first sends
    // go out before any repeat.
    expect(await woken.settle()).toEqual({
      calls: [
        [3, "eggs-1"],
        [2, "milk-2"],
      ],
      notes: [
        ["milk-1", 7],
        ["eggs-1", 8],
        ["milk-2", 9],
      ],
      applied: [
        ["milk-1", 7],
        ["eggs-1", 8],
        ["milk-2", 9],
      ],
      confirmed: [1, 3, 2],
      surviving: [],
    });
  });

  it.each([
    "beforeApplication",
    "beforeConfirmation",
  ] as const)("control, %s: without the null decision the notes stay right and the calls show the extra invocation", async (cut) => {
    const cuts = await savedMilk(open, snapshotEvery);
    const recover = async (restore?: typeof pageRestore) => {
      const woken = await wake(
        open,
        await cuts[cut](),
        receiver([["milk-1", 7]]),
        snapshotEvery,
        restore,
      );
      return woken.settle();
    };
    const retired = await recover();
    const control = await recover((kept) => kept);

    expect(retired.calls).toEqual([]);
    expect(control.calls).toEqual([[1, "milk-1"]]);
    // Everything else agrees, so a check of the notes alone passes the control.
    expect({ ...control, calls: [] }).toEqual(retired);
    expect(control.notes).toEqual([["milk-1", 7]]);
  });
});

describe.each(cases)("$engine, an answer without a note, waking from $log", ({
  open,
  snapshotEvery,
}) => {
  it.each([
    {
      reply: "unreadable, after the write",
      status: "needs_reconciling",
      notes: [["milk-1", 7]],
      answer: (remote: ReturnType<typeof receiver>, id: string) =>
        String(remote.save(id)) as unknown as number, // "7", not 7
    },
    {
      reply: "a definite rejection",
      status: "rejected",
      notes: [],
      answer: () => "rejected" as const,
    },
  ])("reads as $status across a reopen when the reply is $reply", async ({
    status,
    notes,
    answer,
  }) => {
    const { journal: live, batches } = recordingJournal();
    const remote = receiver();
    let liveCalls = 0;
    const first = await open(
      notebookStore(live, snapshotEvery),
      async (cmd) => {
        liveCalls += 1;
        return answer(remote, cmd.requestId);
      },
    );
    await first.request("milk-1", "milk");
    await vi.waitFor(async () =>
      expect(await readLog(live)).toMatchObject({
        pending: [],
        confirmed: [1],
      }),
    );
    const requests = { "request:milk-1": { status, text: "milk" } };
    expect(first.getState()).toEqual({ requests });
    await first.stop();

    const journal = await cutWhere(
      batches,
      (log) => log.pending.length === 0 && log.confirmed.length === 0,
    );
    // Where the wake finds the failed answer: in the checkpoint, or by replaying the tail.
    expect(await checkpointed(journal)).toEqual(
      snapshotEvery === 1 ? { requests } : undefined,
    );
    expect((await readLog(journal)).surviving).toEqual([[1, "milk-1"]]);
    const woken = await wake(open, journal, remote, snapshotEvery);
    expect(woken.live.getState()).toEqual({ requests });
    await woken.live.request("milk-1", "milk");
    expect(woken.live.getState()).toEqual({ requests });
    expect(await woken.settle()).toEqual({
      calls: [],
      notes,
      applied: [],
      confirmed: [1],
      surviving: [],
    });
    expect(liveCalls).toBe(1);

    if (status !== "needs_reconciling") return;
    expect(remote.save("milk-1")).toBe(7); // The same key finds the write.
    expect(remote.notes.size).toBe(1);
    expect(remote.save("milk-2")).toBe(8); // A fresh id writes a second note.
  });

  it("leaves a save owed when the handler throws after the write, and a reopen recovers it", async () => {
    const journal = memoryJournal();
    const remote = receiver();
    const calls: unknown[] = [];
    const errors: unknown[] = [];
    const first = await open(
      notebookStore(journal, snapshotEvery),
      async (cmd, id) => {
        calls.push([id, cmd.requestId]);
        remote.save(cmd.requestId);
        throw new Error("the reply could not be parsed");
      },
      (error, ctx) => errors.push([String(error), ctx.phase]),
    );
    await first.request("milk-1", "milk");
    expect(errors).toEqual([
      ["Error: the reply could not be parsed", "interpret"],
    ]);
    expect(first.getState().requests).toEqual({ "request:milk-1": saving() });
    await first.stop();
    expect(await readLog(journal)).toEqual({
      admitted: [],
      applied: [],
      pending: [],
      confirmed: [],
      surviving: [[1, "milk-1"]],
    });
    expect([...remote.notes]).toEqual([["milk-1", 7]]);

    const woken = await wake(open, journal, remote, snapshotEvery);
    expect(await woken.settle()).toEqual({
      calls: [[1, "milk-1"]],
      notes: [["milk-1", 7]],
      applied: [["milk-1", 7]],
      confirmed: [1],
      surviving: [],
    });
    expect(woken.live.getState().requests).toEqual({
      "request:milk-1": saved(7),
    });
    expect([...calls, ...woken.calls]).toEqual([
      [1, "milk-1"],
      [1, "milk-1"],
    ]);
  });
});

it.each([
  "milk-1",
  // Names every plain object already answers to.
  "toString",
  "constructor",
  "__proto__",
])("examples/save-note.ts saves %s once across a reopen, as the page shows", async (id) => {
  const journal = memoryJournal();
  const remote = receiver();
  const saveOnce = vi.fn(async (requestId: string, _text: string) =>
    remote.save(requestId),
  );
  const first = await openNotebook(journal, saveOnce);
  await first.dispatch(requested(id, "milk"));
  await first.stop();

  const again = await openNotebook(journal, saveOnce);
  await again.dispatch(requested(id, "milk"));
  await again.dispatch(requested("milk-2", "milk"));
  await again.stop();
  const calls = [
    [id, "milk"],
    ["milk-2", "milk"],
  ];
  expect(saveOnce.mock.calls).toEqual(calls);
  const stored = [
    [`request:${id}`, saved(7)],
    ["request:milk-2", saved(8)],
  ];
  expect(Object.entries(again.getState().requests)).toEqual(stored);

  // A checkpoint writes the State through its schema, and the next wake reads it back.
  const checkpointing = await openPromise(notebookStore(journal, 1), (cmd) =>
    saveOnce(cmd.requestId, cmd.text),
  );
  await checkpointing.request(id, "milk");
  await checkpointing.stop();
  expect(saveOnce.mock.calls).toEqual(calls);
  expect(await checkpointed(journal)).toEqual({
    requests: Object.fromEntries(stored),
  });
  const last = await openNotebook(journal, saveOnce);
  await last.dispatch(requested(id, "milk"));
  await last.stop();
  expect(Object.entries(last.getState().requests)).toEqual(stored);
  expect(saveOnce.mock.calls).toEqual(calls);
});

describe.each(logs)("examples/save-note.ts, reopening from $log", ({
  snapshotEvery,
}) => {
  it.each([
    {
      reply: "a definite refusal",
      status: "rejected",
      notes: [],
      answer: () => "rejected" as const,
    },
    {
      reply: "unreadable, after the write",
      status: "needs_reconciling",
      notes: [["milk-1", 7]],
      answer: (note: () => number) => String(note()) as unknown as number,
    },
  ])("reads as $status and is not sent again when the reply is $reply", async ({
    status,
    notes,
    answer,
  }) => {
    const { journal: live, batches } = recordingJournal();
    const remote = receiver();
    const saveOnce = vi.fn(async (requestId: string, _text: string) =>
      answer(() => remote.save(requestId)),
    );
    // The page's cadence leaves the answer in the tail; the other run checkpoints it.
    const first =
      snapshotEvery === 100
        ? await openNotebook(live, saveOnce)
        : await runPromise(notebook, {
            store: notebookStore(live, snapshotEvery),
            interpret: {
              save: recoverPromise(
                async (cmd: SaveCmd) =>
                  saveOutcome(await saveOnce(cmd.requestId, cmd.text)),
                receipt,
              ),
            },
          }).ready;
    await first.dispatch(requested("milk-1", "milk"));
    await first.stop();
    const journal = await cutWhere(
      batches,
      (log) => log.pending.length === 0 && log.confirmed.length === 0,
    );
    const requests = { "request:milk-1": { status, text: "milk" } };
    expect(await checkpointed(journal)).toEqual(
      snapshotEvery === 1 ? { requests } : undefined,
    );
    expect((await readLog(journal)).surviving).toEqual([[1, "milk-1"]]);

    const again = await openNotebook(journal, saveOnce);
    await again.dispatch(requested("milk-1", "milk"));
    await again.stop();
    expect(again.getState()).toEqual({ requests });
    expect(await readLog(journal)).toMatchObject({
      pending: [],
      confirmed: [1],
      surviving: [],
    });
    expect(saveOnce.mock.calls).toEqual([["milk-1", "milk"]]);
    expect([...remote.notes]).toEqual(notes);
  });
});

it("examples/save-note.ts reports each throw after the write, then recovers on a reopen", async () => {
  const journal = memoryJournal();
  const remote = receiver();
  let readable = false;
  const saveOnce = vi.fn(async (requestId: string, _text: string) => {
    const note = remote.save(requestId);
    if (!readable) throw new Error("the reply could not be parsed");
    return note;
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const onError = vi.fn();
  const failure = new Error("the reply could not be parsed");

  // With no callback the page's own sink logs it.
  const first = await openNotebook(journal, saveOnce);
  await first.dispatch(requested("milk-1", "milk"));
  await first.stop();
  expect(logged.mock.calls).toEqual([["notebook, interpret:", failure]]);

  // The wake fails the same way, and the host's callback hears it.
  const second = await openNotebook(journal, saveOnce, onError);
  await second.idle();
  await second.stop();
  expect(onError.mock.calls).toEqual([
    [
      expect.any(UnresolvedDeliveryNotice),
      expect.objectContaining({ phase: "interpret" }),
    ],
  ]);
  expect(onError.mock.calls[0]?.[0]).toMatchObject({
    operation: "save",
    key: "milk-1",
    cause: failure,
  });
  expect(second.getState().requests).toEqual({ "request:milk-1": saving() });
  expect((await readLog(journal)).surviving).toEqual([[1, "milk-1"]]);

  readable = true;
  const third = await openNotebook(journal, saveOnce, onError);
  await vi.waitFor(async () =>
    expect(await readLog(journal)).toEqual({
      admitted: [["milk-1", 7]],
      applied: [["milk-1", 7]],
      pending: [],
      confirmed: [1],
      surviving: [],
    }),
  );
  await third.stop();
  expect(third.getState().requests).toEqual({ "request:milk-1": saved(7) });
  expect([...remote.notes]).toEqual([["milk-1", 7]]);
  expect(saveOnce.mock.calls).toEqual(Array(3).fill(["milk-1", "milk"]));
  expect(logged).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
});
