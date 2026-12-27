/**
 * An Effect host that imports two notes into a notebook, loses the log's
 * acknowledgement, and recovers without importing them again. The guide,
 * `docs/how-to/import-once-with-a-saved-answer.md`, says how to run it.
 *
 * Everything is local: a stub notebook and file journals in a temporary folder.
 */
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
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
// #region ids
/** The one key `z.record` drops from State without an error. */
const unsupportedId = "__proto__";
const importId = z.string().refine((id) => id !== unsupportedId, {
  error: `an import cannot be named ${unsupportedId}`,
});
const state = z.object({
  title: z.string(),
  imports: z
    .custom<object>(
      (raw) =>
        typeof raw === "object" &&
        raw !== null &&
        !Object.hasOwn(raw, unsupportedId),
    )
    .pipe(z.record(importId, importState)),
});
// #endregion ids
const request = { importId, sources: z.array(z.string()) };
const message = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("import_requested"), ...request }),
  z.object({
    _tag: z.literal("notes_imported"),
    importId,
    notes: z.array(note),
  }),
  z.object({
    _tag: z.literal("import_rejected"),
    importId,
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

/** The import State holds under this id, and never a property it inherits. */
const statusOf = (s: State | null, importId: string) =>
  s !== null && Object.hasOwn(s.imports, importId)
    ? s.imports[importId]?.status
    : undefined;

const put = (s: State, importId: string, next: Import): State => ({
  ...s,
  imports: { ...s.imports, [importId]: next },
});

const notebookMachine = (
  importTag: Command["_tag"],
  start: State = { title: "", imports: {} },
) =>
  defineMachine({
    types: { model: {} as State, msg: {} as Msg, cmd: {} as Command },
    init: (loaded) => [loaded ?? start, []],
    update: {
      // Only a new import or a rejected one starts work.
      import_requested: (s, { importId, sources }) => {
        const status = statusOf(s, importId);
        return status === "pending" || status === "imported"
          ? [s, []]
          : [
              put(s, importId, { status: "pending" }),
              [{ _tag: importTag, importId, sources }],
            ];
      },
      // Only a pending import takes a result.
      notes_imported: (s, { importId, notes }) => [
        statusOf(s, importId) === "pending"
          ? put(s, importId, { status: "imported", notes })
          : s,
        [],
      ],
      import_rejected: (s, { importId, source }) => [
        statusOf(s, importId) === "pending"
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
      { readonly _tag: "unreadable"; readonly source: string }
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
      if (statusOf(s, importId) !== "pending") return false;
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

// #region open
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

/** Send a Msg the log can hold. The store refuses any other and ends the run. */
const send = (runtime: Effect.Success<ReturnType<typeof open>>, msg: Msg) =>
  Effect.gen(function* () {
    const read = message.safeParse(msg);
    if (!read.success)
      return yield* Effect.fail({
        _tag: "UnsupportedMsg",
        cause: read.error,
      } as const);
    return yield* runtime.dispatch(msg);
  });
// #endregion open

// #region migrate
/** Reads a log an older host wrote, whatever ids it holds. */
const olderLog = (journal: Journal, snapshotEvery: number): Log =>
  eventSourcedStore(journal, {
    state: z.object({
      title: z.string(),
      imports: z.record(z.string(), importState),
    }),
    message: { safeParse: (data) => ({ success: true, data: data as Msg }) },
    command: {
      safeParse: (data) => ({ success: true, data: data as Command }),
    },
    snapshotEvery,
  });

/** Every import id the whole log was asked for. This only reads. */
const askedIn = async (log: Log) => {
  const { records } = await log.readLog();
  return new Set(
    records.flatMap(({ record }) =>
      record._tag === "message" && record.msg._tag === "import_requested"
        ? [record.msg.importId]
        : [],
    ),
  );
};

/**
 * Start an empty log from the State you checked against the notebook, with the
 * unsupported id as `renamed`. It refuses while any import is unsettled.
 */
const startFresh = (
  log: Log,
  onError: (error: unknown) => void,
  asked: ReadonlySet<string>,
  renamed: string,
  checked: State,
) =>
  Effect.gen(function* () {
    const ids = [...asked].map((id) => (id === unsupportedId ? renamed : id));
    const unsettled = [...ids, ...Object.keys(checked.imports)].filter((id) => {
      const status = statusOf(checked, id);
      return status !== "imported" && status !== "rejected";
    });
    const { records } = yield* Effect.promise(() => log.readLog());
    if (unsettled.length > 0 || asked.has(renamed) || records.length > 0)
      return yield* Effect.fail({ _tag: "NotReady", unsettled } as const);
    const first = notebookMachine("import_notes_once", checked);
    const runtime = yield* open(log, onError, first);
    yield* runtime.stop();
  });
// #endregion migrate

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

const importRequest = (
  importId: string,
  sources = ["first", "second"],
): Msg => ({
  _tag: "import_requested",
  importId,
  sources,
});
const later: Msg = { _tag: "titled", title: "later" };
type Drafts = Readonly<Record<string, unknown>>;
const drafts: Drafts = { first: "buy milk", second: "call Ada" };
const blank: Drafts = { ...drafts, second: "" };
const edited: Drafts = { first: "buy bread", second: "call Bob" };

/** A stub notebook. Each import that works takes the next ids, from 7. */
function stubNotebook(sources: Drafts) {
  const stub = {
    sources,
    calls: 0,
    /** Every note it ever made: the record a migration is checked against. */
    notes: [] as Note[],
    importNotes: (names: readonly string[]) =>
      Effect.suspend(() => {
        stub.calls += 1;
        const texts: string[] = [];
        // Read every source before giving out an id. A name can also match a
        // property every object inherits, such as `toString`.
        for (const source of names) {
          const text = Object.hasOwn(stub.sources, source)
            ? stub.sources[source]
            : undefined;
          if (typeof text !== "string" || text === "")
            return Effect.fail({ _tag: "unreadable", source } as const);
          texts.push(text);
        }
        return Effect.succeed(
          texts.map((text) => {
            const made = { id: 7 + stub.notes.length, text };
            stub.notes.push(made);
            return made;
          }),
        );
      }),
  };
  return stub;
}
type Stub = ReturnType<typeof stubNotebook>;
const idsOf = (stub: Stub) => stub.notes.map(({ id }) => id).join();

const root = mkdtempSync(join(tmpdir(), "tea-import-once-"));
const folder = () => mkdtempSync(join(root, "journal-"));

type Options = {
  readonly snapshotEvery: number;
  readonly on?: typeof machine;
  readonly cellsOf?: typeof cells;
  readonly logOf?: (journal: Journal, snapshotEvery: number) => Log;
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
      const log = (options.logOf ?? openLog)(journal, options.snapshotEvery);
      const runtime = yield* open(
        log,
        (error) => errors.push(error),
        options.on,
        options.cellsOf,
      );
      const wakeReads = reads;
      // An older host sent whatever it was given.
      const older = options.logOf !== undefined;
      for (const msg of msgs)
        yield* Effect.exit(older ? runtime.dispatch(msg) : send(runtime, msg));
      yield* Effect.exit(runtime.idle());
      yield* Effect.exit(runtime.stop());
      const state = runtime.getState();
      return { wakeReads, liveReads: reads - wakeReads, state };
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
  sent: readonly Msg[],
  behind: readonly Msg[],
) {
  const directory = folder();
  const { liveReads } = await opened(directory, stub, sent, {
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
  importId: string,
  liveReads: number,
  { wakeReads, state }: Awaited<ReturnType<typeof opened>>,
) {
  const statuses = logUpdates(machine, await history(directory)).map((step) =>
    statusOf(step.state, importId),
  );
  assert.deepEqual(await owed(directory), []);
  // What a later process reads is what this one held.
  const read = await onLog(directory, (log) => logState(machine, log));
  assert.deepEqual(read, state);
  const found = state.imports[importId];
  return {
    calls: stub.calls,
    ids: idsOf(stub),
    applied: statuses.filter(
      (status, i) => status === "imported" && statuses[i - 1] !== "imported",
    ).length,
    notes: found?.status === "imported" ? found.notes : found?.status,
    liveReads,
    wakeReads,
  };
}

/** Every case for one import id at one checkpoint cadence, after `before`. */
async function cases(
  importId: string,
  snapshotEvery: number,
  before: readonly Msg[],
) {
  const requested = importRequest(importId);
  const reordered = importRequest(importId, ["second", "first"]);
  const sent = [...before, requested];
  const recover = async (
    first: Omit<Options, "snapshotEvery">,
    behind: readonly Msg[],
    sources: Drafts,
    changed: Drafts,
    cellsOf = cells,
  ) => {
    const stub = stubNotebook(sources);
    const options = { ...first, snapshotEvery };
    const { copy, liveReads } = await interrupted(stub, options, sent, behind);
    stub.sources = changed;
    const woken = await opened(copy, stub, [], { snapshotEvery, cellsOf });
    return measure(copy, stub, importId, liveReads, woken);
  };
  const old = { on: notebookMachine("import_notes") };

  // A refusal that settled: a wake asks nothing, and a new request imports.
  const stub = stubNotebook(blank);
  const directory = folder();
  const options = { snapshotEvery };
  const first = await opened(directory, stub, sent, options);
  stub.sources = drafts;
  const woken = await opened(directory, stub, [], options);
  assert.equal(statusOf(woken.state, importId), "rejected");
  assert.equal(stub.calls, 1);
  const again = await opened(directory, stub, [requested], options);

  // The old host applied the correction and ended: two equal old Cmds are owed.
  const twice = stubNotebook(blank);
  const { copy, liveReads } = await interrupted(
    twice,
    { ...old, snapshotEvery },
    sent,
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
    messageBehind: await recover({}, [later], drafts, edited),
    // Refused, then corrected before the refusal was acknowledged: the wake
    // hands out both deliveries.
    corrected: await recover({}, [reordered], blank, drafts),
    correctedOld: await recover(old, [reordered], blank, drafts),
    correctedOldTwice: await measure(copy, twice, importId, liveReads, settled),
    retried: await measure(directory, stub, importId, first.liveReads, again),
    brokenOld: await recover(old, [], drafts, edited, partOnly),
    brokenMessageBehind: await recover({}, [later], drafts, edited, partOnly),
    brokenCorrected: await recover({}, [requested], blank, drafts, partOnly),
  };
}

/** Refuse a read during the wake, check nothing was lost, then wake again. */
async function refused(refuse: NonNullable<Options["refuse"]>) {
  const stub = stubNotebook(drafts);
  // A checkpoint on every step and a Msg behind: part 1 is gone from the window.
  const every = { snapshotEvery: 1 };
  const importId = "import-1";
  const sent = [importRequest(importId)];
  const { copy, liveReads } = await interrupted(stub, every, sent, [later]);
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
    ...(await measure(copy, stub, importId, liveReads, woken)),
  };
}

const bytes = (directory: string) =>
  readdirSync(directory).map((name) =>
    readFileSync(join(directory, name), "utf8"),
  );

/** A log an older host damaged: audited, then moved to a fresh one. */
async function migrated(
  importTag: Command["_tag"],
  snapshotEvery: number,
  owing: boolean,
) {
  const stub = stubNotebook(drafts);
  const old = folder();
  const older = {
    snapshotEvery,
    on: notebookMachine(importTag),
    logOf: olderLog,
  };
  const audit = async () => {
    const file = fileJournal(old);
    const asked = await askedIn(olderLog(file, snapshotEvery));
    await file.close();
    return asked;
  };
  await opened(old, stub, [importRequest("other")], older);
  assert.deepEqual(await audit(), new Set(["other"]));
  const requested = importRequest(unsupportedId);
  await opened(old, stub, [requested], { ...older, loseAck: owing });
  if (!owing) await opened(old, stub, [later], older);

  const [calls, before] = [stub.calls, bytes(old)];
  const asked = await audit();
  assert.deepEqual(asked, new Set(["other", unsupportedId]));

  // Why the audit comes first: with a checkpoint on every step, a log that owes
  // nothing opens as if it had never been asked for this import.
  const copy = folder();
  cpSync(old, copy, { recursive: true });
  const unaudited = await activation(copy, stub, [], { snapshotEvery });
  if (Result.isFailure(unaudited)) {
    const { failure } = unaudited;
    assert.ok(failure._tag === "StoreFailed" && failure.operation === "load");
    assert.deepEqual(bytes(copy), before);
  } else {
    assert.deepEqual(Object.keys(unaudited.success.state.imports), ["other"]);
  }

  // The notebook says what was made: two notes for `other`, then any for this.
  const [other, made] = [stub.notes.slice(0, 2), stub.notes.slice(2)];
  const settled: State = {
    title: "moved",
    imports: {
      other: { status: "imported", notes: other },
      "import-1":
        made.length === 0
          ? { status: "rejected", source: "first" }
          : { status: "imported", notes: made },
    },
  };
  const fresh = folder();
  const errors: unknown[] = [];
  const start = async (checked: State) => {
    const file = fileJournal(fresh);
    const log = openLog(file, snapshotEvery);
    const outcome = await Effect.runPromise(
      startFresh(log, (e) => errors.push(e), asked, "import-1", checked).pipe(
        Effect.provideService(Notebook, stub),
        Effect.scoped,
        Effect.result,
      ),
    );
    await file.close();
    return outcome;
  };
  // An import nobody has looked up yet is refused, not guessed at.
  const { other: known } = settled.imports;
  for (const imports of [
    { ...(known && { other: known }) },
    { ...settled.imports, "import-1": { status: "pending" } as const },
  ]) {
    const refusal = await start({ ...settled, imports });
    assert.ok(Result.isFailure(refusal));
    assert.deepEqual((await history(fresh)).records, []);
  }
  assert.ok(Result.isSuccess(await start(settled)));
  assert.deepEqual(errors, []);
  assert.equal(stub.calls, calls);
  assert.deepEqual(bytes(old), before);

  // From here on it is an ordinary log.
  const options = { snapshotEvery };
  await opened(fresh, stub, [importRequest("import-1")], options);
  const { state } = await opened(fresh, stub, [], options);
  return {
    openedUnaudited: Result.isSuccess(unaudited),
    // One call for `other`, and one for this import, before or after the move.
    calls: stub.calls,
    ids: idsOf(stub),
    state,
  };
}

/** An unsupported id sent now: refused, and the run goes on. */
async function unsupported(importTag: Command["_tag"], snapshotEvery: number) {
  const stub = stubNotebook(drafts);
  const directory = folder();
  const options = { snapshotEvery, on: notebookMachine(importTag) };
  const asked = importRequest(unsupportedId);
  await opened(directory, stub, [asked], options);
  await opened(directory, stub, [asked], options);
  assert.equal(stub.calls, 0);
  assert.equal((await history(directory)).records.length, 1);
  const msgs = [asked, importRequest("import-1")];
  const { state } = await opened(directory, stub, msgs, options);
  return { calls: stub.calls, ids: idsOf(stub), state };
}

/** A source with no text of its own: refused before an id is given out. */
async function unreadable(source: string, sources: Drafts) {
  const stub = stubNotebook(sources);
  const directory = folder();
  const every = { snapshotEvery: 1 };
  const asked = importRequest("import-1", ["first", source]);
  const { state } = await opened(directory, stub, [asked], every);
  assert.deepEqual(state.imports["import-1"], { status: "rejected", source });
  assert.deepEqual(stub.notes, []);
  stub.sources = drafts;
  const corrected = [importRequest("import-1")];
  const again = await opened(directory, stub, corrected, every);
  return { calls: stub.calls, ids: idsOf(stub), state: again.state };
}

const tags = ["import_notes", "import_notes_once"] as const;
/** Ids that every object also inherits as property names. */
const inherited = ["constructor", "toString"];

export const report = await (async () => {
  try {
    const drafting = Array.from(
      { length: 40 },
      (_, i): Msg => ({ _tag: "titled", title: `draft ${i + 1}` }),
    );
    const other = [];
    for (const id of inherited)
      other.push(await cases(id, 1, []), await cases(id, 1_000, drafting));
    const migratedLogs = [];
    const unsupportedIds = [];
    for (const tag of tags)
      for (const every of [1, 1_000]) {
        unsupportedIds.push(await unsupported(tag, every));
        for (const owing of [false, true])
          migratedLogs.push(await migrated(tag, every, owing));
      }
    const unreadableSources = [
      await unreadable("second", { ...drafts, second: 8 }),
    ];
    // Real text, but the notebook's own sources do not hold it.
    const ghost = Object.assign(Object.create({ ghost: "boo" }), drafts);
    unreadableSources.push(await unreadable("ghost", ghost));
    for (const name of ["missing", unsupportedId, ...inherited])
      unreadableSources.push(await unreadable(name, drafts));
    return {
      everyStep: await cases("import-1", 1, []),
      longTail: await cases("import-1", 1_000, drafting),
      inheritedNames: other,
      unsupportedIds,
      migratedLogs,
      unreadableSources,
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
// The corrected request listed its sources the other way round.
const reordered = [
  { id: 7, text: "call Ada" },
  { id: 8, text: "buy milk" },
];
for (const rows of [
  report.everyStep,
  report.longTail,
  ...report.inheritedNames,
]) {
  for (const [name, row] of Object.entries(rows)) {
    const turned = name === "corrected" || name === "correctedOld";
    assert.deepEqual(row.notes, turned ? reordered : original, name);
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

for (const { calls, ids, state } of report.unsupportedIds) {
  assert.deepEqual([calls, ids], [1, "7,8"]);
  assert.deepEqual(state.imports["import-1"], {
    status: "imported",
    notes: original,
  });
}
assert.ok(report.migratedLogs.some((row) => row.openedUnaudited));
for (const { calls, ids, state } of report.migratedLogs) {
  assert.deepEqual([calls, ids], [2, "7,8,9,10"]);
  assert.deepEqual(state.imports, {
    other: { status: "imported", notes: original },
    "import-1": {
      status: "imported",
      notes: original.map(({ id, text }) => ({ id: id + 2, text })),
    },
  });
}
for (const { calls, ids, state } of report.unreadableSources) {
  assert.deepEqual([calls, ids], [2, "7,8"]);
  assert.equal(statusOf(state, "import-1"), "imported");
}

const columns = ["calls", "ids", "applied", "liveReads", "wakeReads"];
for (const cadence of ["everyStep", "longTail"] as const) {
  console.log(cadence);
  console.table(report[cadence], columns);
}
console.log("import-once: all checks passed");
