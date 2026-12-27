/**
 * An Effect host that imports two notes into a notebook, loses the log's
 * acknowledgement, and recovers without importing them again.
 *
 * Run it, from `packages/tea` after a build:
 *   node --experimental-strip-types examples/import-receipt.ts
 *
 * Everything is local: a stub notebook and file journals in a temporary folder.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// #region machine
import { defineMachine, logLedger, logState, logUpdates } from "@kampus/tea";
import { Cmd, run } from "@kampus/tea/effect";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { Context, Effect, Result } from "effect";
import { z } from "zod";

const note = z.object({ id: z.number(), text: z.string() });
const importState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("rejected"), source: z.string() }),
  z.object({ status: z.literal("imported"), notes: z.array(note) }),
]);
const state = z.object({
  title: z.string(),
  imports: z.record(z.string(), importState),
});
const request = { importId: z.string(), sources: z.array(z.string()) };
const message = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("import_requested"), ...request }),
  z.object({
    _tag: z.literal("notes_imported"),
    importId: z.string(),
    notes: z.array(note),
  }),
  z.object({
    _tag: z.literal("import_rejected"),
    importId: z.string(),
    source: z.string(),
  }),
  z.object({ _tag: z.literal("titled"), title: z.string() }),
]);
const command = z.discriminatedUnion("_tag", [
  // Older logs can still owe this one. Nothing issues it any more.
  z.object({ _tag: z.literal("import_notes"), ...request }),
  z.object({ _tag: z.literal("import_notes_once"), ...request }),
]);

type Note = z.infer<typeof note>;
type State = z.infer<typeof state>;
type Msg = z.infer<typeof message>;
type Command = z.infer<typeof command>;
type Import = z.infer<typeof importState>;

const put = (s: State, importId: string, next: Import): State => ({
  ...s,
  imports: { ...s.imports, [importId]: next },
});

/** The notebook's machine, issuing `importTag` for each requested import. */
const notebookMachine = (importTag: Command["_tag"]) =>
  defineMachine({
    types: { model: {} as State, msg: {} as Msg, cmd: {} as Command },
    init: (loaded) => [loaded ?? { title: "", imports: {} }, []],
    update: {
      import_requested: (s, { importId, sources }) => {
        const status = s.imports[importId]?.status;
        // Only a new import or a rejected one starts work.
        return status === "pending" || status === "imported"
          ? [s, []]
          : [
              put(s, importId, { status: "pending" }),
              [{ _tag: importTag, importId, sources }],
            ];
      },
      // The first result stands.
      notes_imported: (s, { importId, notes }) => [
        s.imports[importId]?.status === "imported"
          ? s
          : put(s, importId, { status: "imported", notes }),
        [],
      ],
      import_rejected: (s, { importId, source }) => [
        s.imports[importId]?.status === "imported"
          ? s
          : put(s, importId, { status: "rejected", source }),
        [],
      ],
      titled: (s, { title }) => [{ ...s, title }, []],
    },
  });

const machine = notebookMachine("import_notes_once");
// #endregion machine

// #region cells
class Notebook extends Context.Service<
  Notebook,
  {
    readonly importNotes: (
      sources: readonly string[],
    ) => Effect.Effect<
      Note[],
      { readonly _tag: "blank"; readonly source: string }
    >;
  }
>()("Notebook") {}

const openLog = (journal: Journal, snapshotEvery: number) =>
  eventSourcedStore(journal, { state, message, command, snapshotEvery });
type Log = ReturnType<typeof openLog>;

/** Whether the State the log stands for holds this import. Reads the journal. */
const inState = (log: Log, importId: string) =>
  Effect.promise(() => logState(machine, log)).pipe(
    Effect.map((s) => s?.imports[importId]?.status === "imported"),
  );

/** Import now: the Msg that says how it went. */
const importNow = ({ importId, sources }: Command) =>
  Effect.gen(function* () {
    const notebook = yield* Notebook;
    return yield* notebook.importNotes(sources);
  }).pipe(
    Effect.match({
      onSuccess: (notes): Msg => ({ _tag: "notes_imported", importId, notes }),
      onFailure: ({ source }): Msg => ({
        _tag: "import_rejected",
        importId,
        source,
      }),
    }),
  );

const answersOf = (ctx: unknown) => {
  const answers = Cmd.answers<Msg>(ctx);
  return answers === undefined
    ? Effect.die(new Error("importing needs a log store"))
    : Effect.succeed(answers);
};

/** `waking` is true until the run is ready: work handed out before then is a repeat. */
const cells = (log: Log, waking: () => boolean) => ({
  // As it always was: look in State, import, return an ordinary answer.
  import_notes: (cmd: Command) =>
    Effect.gen(function* () {
      if (yield* inState(log, cmd.importId)) return;
      return yield* importNow(cmd);
    }),
  import_notes_once: (cmd: Command, ctx?: unknown) =>
    Effect.gen(function* () {
      const answers = yield* answersOf(ctx);
      if ((yield* answers.kept(1)) !== undefined) return;
      // No receipt is no permission to import: a checkpoint can drop one. A live
      // step has just issued this Cmd from State. A wake must ask State itself.
      if (waking() && (yield* inState(log, cmd.importId))) return;
      const result = yield* importNow(cmd);
      // A rejection is not a receipt: leave part 1 empty.
      if (result._tag !== "notes_imported") return result;
      yield* answers.save(result, 1);
    }),
});

/** Open the log and settle what it still owes, then take new Msgs. */
const open = (
  log: Log,
  onError: (error: unknown) => void,
  on = machine,
  cellsOf = cells,
) =>
  Effect.gen(function* () {
    let waking = true;
    const interpret = cellsOf(log, () => waking);
    const booting = yield* run(on, { store: log, interpret, onError });
    const runtime = yield* booting.ready;
    waking = false;
    return runtime;
  });
// #endregion cells

// #region control
/** Broken on purpose: it takes a missing part 1 as permission to import. */
const receiptOnly = (cmd: Command, ctx?: unknown) =>
  Effect.gen(function* () {
    const answers = yield* answersOf(ctx);
    if ((yield* answers.kept(1)) !== undefined) return;
    yield* answers.save(yield* importNow(cmd), 1);
  });
// #endregion control
const broken = () => {
  const cell = (cmd: Command, ctx?: unknown) =>
    receiptOnly(cmd, ctx).pipe(Effect.as(undefined));
  return { import_notes: cell, import_notes_once: cell };
};

/** A stub notebook. Each import that works takes the next ids, from 7. */
function stubNotebook(sources: Record<string, string>) {
  const stub = {
    sources,
    attempts: 0,
    nextId: 7,
    importNotes: (names: readonly string[]) =>
      Effect.suspend(() => {
        stub.attempts += 1;
        const blank = names.find((name) => !stub.sources[name]);
        if (blank !== undefined)
          return Effect.fail({ _tag: "blank", source: blank } as const);
        return Effect.succeed(
          names.map((name) => ({
            id: stub.nextId++,
            text: stub.sources[name] ?? "",
          })),
        );
      }),
  };
  return stub;
}
type Stub = ReturnType<typeof stubNotebook>;

const importId = "import-1";
const requested: Msg = {
  _tag: "import_requested",
  importId,
  sources: ["first", "second"],
};
const drafts = { first: "buy milk", second: "call Ada" };
const edited = { first: "buy bread", second: "call Bob" };
const original = [
  { id: 7, text: "buy milk" },
  { id: 8, text: "call Ada" },
];

const root = mkdtempSync(join(tmpdir(), "tea-import-receipt-"));
const folder = () => mkdtempSync(join(root, "journal-"));

/** A copy of a closed journal whose import is still owed: what a new process finds. */
async function owedCopyOf(directory: string): Promise<string> {
  const owed = logLedger(await history(directory)).surviving();
  assert.equal(owed.length, 1, "the import must still be owed");
  return copyOf(directory);
}

function copyOf(directory: string): string {
  const copy = folder();
  cpSync(directory, copy, { recursive: true });
  return copy;
}

type Options = {
  readonly snapshotEvery: number;
  /** The machine that ran; an old log was written by the old one. */
  readonly on?: typeof machine;
  readonly cellsOf?: typeof cells;
  /** The log never takes the delivery's confirmation. */
  readonly loseAck?: boolean;
  /** The journal refuses every read. */
  readonly refuseReads?: boolean;
  /** End the process inside the cell, with these Msgs admitted after its receipt. */
  readonly endWith?: readonly Msg[];
};

/** One process: open the journal, send `msgs`, let the work settle, stop. */
async function activation(
  directory: string,
  stub: Stub,
  msgs: readonly Msg[],
  options: Options,
) {
  const file = fileJournal(directory);
  const { cellsOf = cells, endWith } = options;
  const refusal = (operation: "read" | "append") =>
    ({
      _tag: "journal_io",
      operation,
      message: `${operation} refused`,
      uncertain: operation === "append",
    }) as const;
  let reads = 0;
  const journal: Journal = {
    ...file,
    read: async (stream, after) => {
      reads += 1;
      return options.refuseReads ? refusal("read") : file.read(stream, after);
    },
    append: async (stream, records) =>
      options.loseAck &&
      records.some((r) => JSON.parse(r).record._tag === "confirmed")
        ? refusal("append")
        : file.append(stream, records),
  };
  let saved = () => {};
  const receipt = new Promise<void>((resolve) => {
    saved = resolve;
  });
  // The real cell, held open after it has saved its receipt.
  const heldOpen: typeof cells = (log, waking) => {
    const { import_notes, import_notes_once } = cellsOf(log, waking);
    return {
      import_notes,
      import_notes_once: (cmd, ctx) =>
        import_notes_once(cmd, ctx).pipe(
          Effect.tap(Effect.sync(saved)),
          Effect.andThen(Effect.never),
        ),
    };
  };
  const errors: unknown[] = [];

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* open(
        openLog(journal, options.snapshotEvery),
        (error) => errors.push(error),
        options.on,
        endWith ? heldOpen : cellsOf,
      );
      const wakeReads = reads;
      if (endWith) {
        for (const msg of msgs)
          yield* Effect.forkChild(Effect.exit(runtime.dispatch(msg)));
        yield* Effect.promise(() => receipt);
        for (const msg of endWith)
          yield* Effect.forkChild(Effect.exit(runtime.dispatch(msg)));
        // Each is on the log before the process ends; none has been applied.
        yield* Effect.promise(() => admitted(directory, endWith.length));
      } else {
        for (const msg of msgs) yield* Effect.exit(runtime.dispatch(msg));
        yield* Effect.exit(runtime.idle());
      }
      yield* Effect.exit(runtime.stop());
      return {
        wakeReads,
        liveReads: reads - wakeReads,
        found: runtime.getState().imports[importId],
      };
    }).pipe(
      Effect.provideService(Notebook, stub),
      Effect.scoped,
      Effect.result,
    ),
  );
  await file.close();
  if (Result.isFailure(outcome)) return outcome.failure;
  // A process that was meant to finish cleanly must have.
  if (!options.loseAck && !endWith) assert.deepEqual(errors, []);
  return outcome.success;
}

/** An activation that must have opened. */
async function opened(...args: Parameters<typeof activation>) {
  const outcome = await activation(...args);
  if ("_tag" in outcome) throw outcome;
  return outcome;
}

/** The whole log in `directory`, read through a handle nothing counts. */
async function history(directory: string) {
  const file = fileJournal(directory);
  try {
    return await openLog(file, 100).readLog();
  } finally {
    await file.close();
  }
}

/** Wait until the log holds `count` queued `titled` Msgs after the receipt. */
async function admitted(directory: string, count: number): Promise<void> {
  for (let tries = 0; tries < 500; tries++) {
    const { records } = await history(directory);
    const at = records.findIndex(
      ({ record }) =>
        record._tag === "message" && record.msg._tag === "notes_imported",
    );
    if (records.length - 1 - at >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the queued Msgs never reached the log");
}

/** How many logged steps turned the import into an imported one. */
async function appliedResults(directory: string): Promise<number> {
  const statuses = logUpdates(machine, await history(directory)).map(
    (step) => step.state.imports[importId]?.status,
  );
  return statuses.filter(
    (status, i) => status === "imported" && statuses[i - 1] !== "imported",
  ).length;
}

/** The log as `seq record Msg`, marking the steps that carry a checkpoint. */
async function sequence(directory: string): Promise<string[]> {
  const { records, checkpoints = [] } = await history(directory);
  const sources = new Map<string, { seq: number; tag: string }>();
  return records.map(({ seq, record }) => {
    if (record._tag === "message")
      sources.set(record.id, { seq, tag: record.msg._tag });
    const source =
      record._tag === "message"
        ? sources.get(record.id)
        : "sourceId" in record
          ? sources.get(record.sourceId)
          : undefined;
    const checkpoint =
      record._tag === "applied" &&
      checkpoints.some(({ through }) => through === source?.seq);
    return [seq, record._tag, source?.tag, checkpoint && "+checkpoint"]
      .filter(Boolean)
      .join(" ");
  });
}

/** Run once, change the inputs, and reopen a copy of the journal. */
async function recover(
  first: Options,
  second: Options,
  before: readonly Msg[],
  sources: { first: string; second: string } = drafts,
  corrected: { first: string; second: string } = edited,
) {
  const stub = stubNotebook(sources);
  const directory = folder();
  const live = await opened(directory, stub, [...before, requested], first);
  assert.equal(stub.attempts, 1);
  stub.sources = corrected;
  const copy = await owedCopyOf(directory);
  const woken = await opened(copy, stub, [], second);
  return { ...(await row(copy, stub, live.liveReads, woken)), copy };
}

/** What a case did. The three counts are taken in three different places. */
async function row(
  directory: string,
  stub: Stub,
  liveReads: number,
  { wakeReads, found }: Awaited<ReturnType<typeof opened>>,
) {
  return {
    /** Journal reads after `ready` in the process that first imported. */
    liveReads,
    /** Journal reads up to `ready` in the process that recovered. */
    wakeReads,
    /** Calls the notebook got, over every process. */
    importAttempts: stub.attempts,
    appliedResults: await appliedResults(directory),
    notes: found?.status === "imported" ? found.notes : found?.status,
  };
}

/** Every case at one checkpoint cadence, after `before` earlier Msgs. */
async function cases(snapshotEvery: number, before: readonly Msg[]) {
  const every = { snapshotEvery };
  const losing = { ...every, loseAck: true };
  const old = { ...losing, on: notebookMachine("import_notes") };
  const control = { ...every, cellsOf: broken };
  // One more Msg is on the log after the receipt, so the wake applies it too.
  const queued = {
    ...every,
    endWith: [{ _tag: "titled", title: "later" }] satisfies Msg[],
  };
  const queuedBehind = await recover(queued, every, before);
  const brokenOnQueued = await recover(queued, control, before);

  // The wake after a lost acknowledgement cannot read its journal.
  const stub = stubNotebook(drafts);
  const directory = folder();
  const live = await opened(directory, stub, [...before, requested], losing);
  stub.sources = edited;
  const copy = await owedCopyOf(directory);
  const refused = await activation(copy, stub, [], {
    ...every,
    refuseReads: true,
  });
  assert.ok("_tag" in refused && refused._tag === "StoreFailed");
  assert.equal(refused.operation, "load");
  assert.equal(stub.attempts, 1);
  // Nothing was lost: the import is still owed, and the same journal opens.
  await owedCopyOf(copy);
  const retried = await opened(copy, stub, [], every);

  // A blank note is refused, and the refusal settles. Correct it and ask again.
  const blank = { ...drafts, second: "" };
  const retry = stubNotebook(blank);
  const rejecting = folder();
  const first = await opened(rejecting, retry, [...before, requested], every);
  assert.equal(first.found?.status, "rejected");
  retry.sources = drafts;
  const corrected = await opened(rejecting, retry, [requested], every);

  return {
    queuedLog: await sequence(queuedBehind.copy),
    rows: {
      oldPath: await recover(old, every, before),
      newPath: await recover(losing, every, before),
      queuedBehind,
      readRefused: await row(copy, stub, live.liveReads, retried),
      corrected: await row(rejecting, retry, first.liveReads, corrected),
      // The refusal itself was never acknowledged: the wake asks again.
      correctedOnWake: await recover(losing, every, before, blank, drafts),
      // The control reads the old path's ordinary answer as if it were part 1.
      brokenOnOrdinary: await recover(old, control, before),
      // Nothing after the receipt: it is still there, and part 1 is enough.
      brokenOnNothingBehind: await recover(losing, control, before),
      brokenOnQueued,
    },
  };
}

/** What each case did, checkpointing every step and replaying a long tail. */
export const report = await (async () => {
  try {
    const drafting = Array.from(
      { length: 40 },
      (_, i): Msg => ({ _tag: "titled", title: `draft ${i + 1}` }),
    );
    const [everyStep, longTail] = await Promise.all([
      cases(1, []),
      cases(1_000, drafting),
    ]);
    return { everyStep, longTail };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();

for (const [cadence, { rows }] of Object.entries(report)) {
  console.log(cadence);
  console.table(rows, [
    "liveReads",
    "wakeReads",
    "importAttempts",
    "appliedResults",
  ]);
}
console.log("everyStep, queuedBehind:", report.everyStep.queuedLog);

for (const { rows } of Object.values(report)) {
  for (const [name, found] of Object.entries(rows)) {
    assert.deepEqual(found.notes, original, name);
    assert.equal(found.appliedResults, 1, name);
  }
  for (const name of [
    "oldPath",
    "newPath",
    "queuedBehind",
    "readRefused",
    "brokenOnNothingBehind",
  ] as const)
    assert.equal(rows[name].importAttempts, 1, name);
  // One refused and one that worked.
  assert.equal(rows.corrected.importAttempts, 2);
  assert.equal(rows.correctedOnWake.importAttempts, 2);
  // The State looks right. The notebook was still asked twice.
  assert.equal(rows.brokenOnOrdinary.importAttempts, 2);
  // A first import reads no history, and a wake that finds its receipt adds none.
  assert.equal(rows.newPath.liveReads, 0);
  assert.equal(rows.newPath.wakeReads, rows.brokenOnNothingBehind.wakeReads);
}
// The receipt survives the long tail, and not a checkpoint after its own.
assert.equal(report.longTail.rows.brokenOnQueued.importAttempts, 1);
assert.equal(report.everyStep.rows.brokenOnQueued.importAttempts, 2);
console.log("import-receipt: all checks passed");
