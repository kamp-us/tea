/**
 * An Effect host that imports two notes into a notebook, loses the log's
 * acknowledgement, and recovers without importing them again. The guide beside
 * this file, `import-once-with-a-saved-answer.md`, says how to run it.
 *
 * Everything is local: a stub notebook and file journals in a temporary folder.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineMachine,
  deliveryIdOf,
  logLedger,
  logState,
  logUpdates,
} from "@kampus/tea";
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

const notebookMachine = (importTag: Command["_tag"]) =>
  defineMachine({
    types: { model: {} as State, msg: {} as Msg, cmd: {} as Command },
    init: (loaded) => [loaded ?? { title: "", imports: {} }, []],
    update: {
      // Only a new import or a rejected one starts work.
      import_requested: (s, { importId, sources }) => {
        const status = s.imports[importId]?.status;
        return status === "pending" || status === "imported"
          ? [s, []]
          : [
              put(s, importId, { status: "pending" }),
              [{ _tag: importTag, importId, sources }],
            ];
      },
      // Only a pending import takes a result.
      notes_imported: (s, { importId, notes }) => [
        s.imports[importId]?.status === "pending"
          ? put(s, importId, { status: "imported", notes })
          : s,
        [],
      ],
      import_rejected: (s, { importId, source }) => [
        s.imports[importId]?.status === "pending"
          ? put(s, importId, { status: "rejected", source })
          : s,
        [],
      ],
      titled: (s, { title }) => [{ ...s, title }, []],
    },
  });

const machine = notebookMachine("import_notes_once");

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

// #region awaited
/** Whether the import still waits for this very delivery. Reads the journal. */
const awaited = (log: Log, { importId }: Command, ctx: unknown) =>
  Effect.tryPromise({
    try: async () => {
      const s = await logState(machine, log);
      if (s?.imports[importId]?.status !== "pending") return false;
      // A refused request and its correction can both be owed. The newest counts.
      const owed = logLedger(await log.readLog()).surviving();
      const newest = owed.filter((o) => o.effect.importId === importId).at(-1);
      return newest?.id === deliveryIdOf(ctx);
    },
    catch: (cause) => ({ _tag: "StateUnread", cause }) as const,
  });
// #endregion awaited

/** Import now: the Msg that says how it went. */
const importNow = ({ importId, sources }: Command) =>
  Effect.gen(function* () {
    const notebook = yield* Notebook;
    return yield* notebook.importNotes(sources);
  }).pipe(
    Effect.match({
      onSuccess: (notes): Msg => ({
        _tag: "notes_imported",
        importId,
        notes,
      }),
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

const cells = (log: Log, waking: () => boolean) => ({
  // As it always did: look in State, import, return an ordinary answer.
  import_notes: (cmd: Command, ctx?: unknown) =>
    Effect.gen(function* () {
      if (!(yield* awaited(log, cmd, ctx))) return;
      return yield* importNow(cmd);
    }),
  // #region once
  import_notes_once: (cmd: Command, ctx?: unknown) =>
    Effect.gen(function* () {
      const answers = yield* answersOf(ctx);
      if ((yield* answers.kept(1)) !== undefined) return;
      // A missing part is no permission to import. A live step has just issued
      // this Cmd from State; on a wake, ask whether State still waits for it.
      if (waking() && !(yield* awaited(log, cmd, ctx))) return;
      const result = yield* importNow(cmd);
      // A refusal is an ordinary answer: part 1 only ever holds the notes.
      if (result._tag !== "notes_imported") return result;
      yield* answers.save(result, 1);
    }),
  // #endregion once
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
    const booting = yield* run(on, {
      store: log,
      interpret: cellsOf(log, () => waking),
      onError,
    });
    const runtime = yield* booting.ready;
    waking = false;
    return runtime;
  });

/** Broken on purpose: it takes a missing part 1 as permission to import. */
const partOnly = () => {
  const cell = (cmd: Command, ctx?: unknown) =>
    Effect.gen(function* () {
      const answers = yield* answersOf(ctx);
      if ((yield* answers.kept(1)) !== undefined) return undefined;
      const result = yield* importNow(cmd);
      if (result._tag !== "notes_imported") return result;
      yield* answers.save(result, 1);
      return undefined;
    });
  return { import_notes: cell, import_notes_once: cell };
};

// The rest breaks the host on purpose and counts what happened.

const importId = "import-1";
const requested: Msg = {
  _tag: "import_requested",
  importId,
  sources: ["first", "second"],
};
type Drafts = { readonly first: string; readonly second: string };
const drafts: Drafts = { first: "buy milk", second: "call Ada" };
const blank: Drafts = { ...drafts, second: "" };
const edited: Drafts = { first: "buy bread", second: "call Bob" };

/** A stub notebook. Each import that works takes the next ids, from 7. */
function stubNotebook(sources: Drafts) {
  const stub = {
    sources,
    calls: 0,
    ids: [] as number[],
    importNotes: (names: readonly string[]) =>
      Effect.suspend(() => {
        stub.calls += 1;
        const texts = names.map(
          (name) => stub.sources[name as keyof Drafts] ?? "",
        );
        const empty = texts.indexOf("");
        if (empty !== -1)
          return Effect.fail({
            _tag: "blank",
            source: names[empty] ?? "",
          } as const);
        return Effect.succeed(
          texts.map((text) => {
            const id = 7 + stub.ids.length;
            stub.ids.push(id);
            return { id, text };
          }),
        );
      }),
  };
  return stub;
}
type Stub = ReturnType<typeof stubNotebook>;

const root = mkdtempSync(join(tmpdir(), "tea-import-once-"));
const folder = () => mkdtempSync(join(root, "journal-"));

type Options = {
  readonly snapshotEvery: number;
  readonly on?: typeof machine;
  readonly cellsOf?: typeof cells;
  /** The log never takes a delivery's confirmation. */
  readonly loseAck?: boolean;
  /** Refuse the reads that open the log, or those after the wake has written. */
  readonly refuse?: "opening" | "after opening";
};

/** One process: open the journal, send `msgs`, let the work settle, stop. */
async function activation(
  directory: string,
  stub: Stub,
  msgs: readonly Msg[],
  options: Options,
) {
  const file = fileJournal(directory);
  const refusal = (operation: "read" | "append") =>
    ({
      _tag: "journal_io",
      operation,
      message: `${operation} refused`,
      uncertain: operation === "append",
    }) as const;
  let reads = 0;
  let written = false;
  const errors: unknown[] = [];
  const journal: Journal = {
    ...file,
    read: async (stream, after) => {
      reads += 1;
      return options.refuse === (written ? "after opening" : "opening")
        ? refusal("read")
        : file.read(stream, after);
    },
    append: async (stream, records) => {
      written = true;
      return options.loseAck &&
        records.some((r) => JSON.parse(r).record._tag === "confirmed")
        ? refusal("append")
        : file.append(stream, records);
    },
  };
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const log = openLog(journal, options.snapshotEvery);
      const runtime = yield* open(
        log,
        (error) => errors.push(error),
        options.on,
        options.cellsOf,
      );
      const wakeReads = reads;
      for (const msg of msgs) yield* Effect.exit(runtime.dispatch(msg));
      yield* Effect.exit(runtime.idle());
      yield* Effect.exit(runtime.stop());
      const found = runtime.getState().imports[importId];
      return { wakeReads, liveReads: reads - wakeReads, found };
    }).pipe(
      Effect.provideService(Notebook, stub),
      Effect.scoped,
      Effect.result,
    ),
  );
  await file.close();
  if (!options.loseAck && !options.refuse) assert.deepEqual(errors, []);
  return outcome;
}

async function opened(...args: Parameters<typeof activation>) {
  const outcome = await activation(...args);
  if (Result.isFailure(outcome)) throw outcome.failure;
  return outcome.success;
}

async function onLog<A>(
  directory: string,
  use: (log: Log) => Promise<A>,
): Promise<A> {
  const file = fileJournal(directory);
  try {
    return await use(openLog(file, 1_000));
  } finally {
    await file.close();
  }
}
const history = (directory: string) => onLog(directory, (log) => log.readLog());
const owed = async (directory: string) =>
  logLedger(await history(directory)).surviving();

/** Lose the acknowledgement of the first import, and copy its journal. */
async function interrupted(
  stub: Stub,
  options: Options,
  before: readonly Msg[],
  behind: readonly Msg[],
) {
  const directory = folder();
  const { liveReads } = await opened(directory, stub, [...before, requested], {
    ...options,
    loseAck: true,
  });
  assert.equal(stub.calls, 1);
  const copy = folder();
  cpSync(directory, copy, { recursive: true });
  // Admitted behind the first answer, by a host that then ends too.
  await onLog(copy, async (log) => {
    for (const [i, msg] of behind.entries())
      await log.appendMessage({
        _tag: "message",
        id: `behind-${i}`,
        at: Date.now(),
        msg,
      });
  });
  assert.equal((await owed(copy)).length, 1);
  return { copy, liveReads };
}

/** What a case did, each count taken in its own place. */
async function measure(
  directory: string,
  stub: Stub,
  liveReads: number,
  { wakeReads, found }: Awaited<ReturnType<typeof opened>>,
) {
  const statuses = logUpdates(machine, await history(directory)).map(
    (step) => step.state.imports[importId]?.status,
  );
  assert.deepEqual(await owed(directory), []);
  return {
    calls: stub.calls,
    ids: stub.ids.join(),
    applied: statuses.filter(
      (status, i) => status === "imported" && statuses[i - 1] !== "imported",
    ).length,
    notes: found?.status === "imported" ? found.notes : found?.status,
    liveReads,
    wakeReads,
  };
}

/** Every case at one checkpoint cadence, after `before` earlier Msgs. */
async function cases(snapshotEvery: number, before: readonly Msg[]) {
  const recover = async (
    first: Omit<Options, "snapshotEvery">,
    behind: readonly Msg[],
    sources: Drafts,
    changed: Drafts,
    cellsOf = cells,
  ) => {
    const stub = stubNotebook(sources);
    const options = { ...first, snapshotEvery };
    const { copy, liveReads } = await interrupted(
      stub,
      options,
      before,
      behind,
    );
    stub.sources = changed;
    const woken = await opened(copy, stub, [], { snapshotEvery, cellsOf });
    return measure(copy, stub, liveReads, woken);
  };
  const old = { on: notebookMachine("import_notes") };
  const later: Msg[] = [{ _tag: "titled", title: "later" }];

  // A refusal that settled: a wake asks nothing, and a new request imports.
  const stub = stubNotebook(blank);
  const directory = folder();
  const options = { snapshotEvery };
  const first = await opened(directory, stub, [...before, requested], options);
  stub.sources = drafts;
  const woken = await opened(directory, stub, [], options);
  assert.equal(woken.found?.status, "rejected");
  assert.equal(stub.calls, 1);
  const again = await opened(directory, stub, [requested], options);

  // The old host applied the correction and ended: two equal old Cmds are owed.
  const twice = stubNotebook(blank);
  const { copy, liveReads } = await interrupted(
    twice,
    { ...old, snapshotEvery },
    before,
    [requested],
  );
  twice.sources = drafts;
  await activation(copy, twice, [], {
    ...old,
    snapshotEvery,
    refuse: "after opening",
  });
  assert.equal((await owed(copy)).length, 2);
  const settled = await opened(copy, twice, [], options);

  return {
    lost: await recover({}, [], drafts, edited),
    lostOld: await recover(old, [], drafts, edited),
    messageBehind: await recover({}, later, drafts, edited),
    // Refused, then corrected before the refusal was acknowledged: the wake
    // hands out both deliveries.
    corrected: await recover({}, [requested], blank, drafts),
    correctedOld: await recover(old, [requested], blank, drafts),
    correctedOldTwice: await measure(copy, twice, liveReads, settled),
    retried: await measure(directory, stub, first.liveReads, again),
    brokenOld: await recover(old, [], drafts, edited, partOnly),
    brokenMessageBehind: await recover({}, later, drafts, edited, partOnly),
    brokenCorrected: await recover({}, [requested], blank, drafts, partOnly),
  };
}

/** Refuse a read during the wake, check nothing was lost, then wake again. */
async function refused(refuse: NonNullable<Options["refuse"]>) {
  const stub = stubNotebook(drafts);
  // A checkpoint on every step and a Msg behind: part 1 is gone from the window.
  const every = { snapshotEvery: 1 };
  const behind: Msg[] = [{ _tag: "titled", title: "later" }];
  const { copy, liveReads } = await interrupted(stub, every, [], behind);
  stub.sources = edited;
  const [work, log] = [await owed(copy), await history(copy)];
  const outcome = await activation(copy, stub, [], { ...every, refuse });
  assert.ok(Result.isFailure(outcome));
  assert.equal(stub.calls, 1);
  assert.deepEqual(await owed(copy), work);
  if (refuse === "opening") assert.deepEqual(await history(copy), log);
  const woken = await opened(copy, stub, [], every);
  return {
    failure: outcome.failure,
    ...(await measure(copy, stub, liveReads, woken)),
  };
}

export const report = await (async () => {
  try {
    const drafting = Array.from(
      { length: 40 },
      (_, i): Msg => ({ _tag: "titled", title: `draft ${i + 1}` }),
    );
    return {
      everyStep: await cases(1, []),
      longTail: await cases(1_000, drafting),
      refusedOpening: await refused("opening"),
      refusedLookup: await refused("after opening"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();

const original = [
  { id: 7, text: "buy milk" },
  { id: 8, text: "call Ada" },
];
for (const rows of [report.everyStep, report.longTail]) {
  for (const [name, row] of Object.entries(rows)) {
    assert.deepEqual(row.notes, original, name);
    assert.equal(row.applied, 1, name);
    if (!name.startsWith("broken")) assert.equal(row.ids, "7,8", name);
  }
  for (const name of ["lost", "lostOld", "messageBehind"] as const)
    assert.equal(rows[name].calls, 1, name);
  // The refusal, and the one import that worked.
  for (const name of [
    "corrected",
    "correctedOld",
    "correctedOldTwice",
    "retried",
  ] as const)
    assert.equal(rows[name].calls, 2, name);
  // A first import reads no history.
  for (const name of ["lost", "messageBehind", "corrected", "retried"] as const)
    assert.equal(rows[name].liveReads, 0, name);
  // State looks right, and the notebook holds two notes nobody asked for.
  for (const name of ["brokenOld", "brokenCorrected"] as const)
    assert.equal(rows[name].ids, "7,8,9,10", name);
}
assert.equal(report.everyStep.brokenMessageBehind.ids, "7,8,9,10");
assert.equal(report.longTail.brokenMessageBehind.ids, "7,8");

for (const row of [report.refusedOpening, report.refusedLookup]) {
  assert.deepEqual(row.notes, original);
  assert.equal(row.ids, "7,8");
}
const { failure } = report.refusedOpening;
assert.ok(failure._tag === "StoreFailed" && failure.operation === "load");
assert.equal(report.refusedLookup.failure._tag, "StateUnread");

const columns = ["calls", "ids", "applied", "liveReads", "wakeReads"];
for (const cadence of ["everyStep", "longTail"] as const) {
  console.log(cadence);
  console.table(report[cadence], columns);
}
console.log("import-once: all checks passed");
