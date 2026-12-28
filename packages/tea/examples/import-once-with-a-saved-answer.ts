/**
 * An Effect host that imports two notes into a notebook, loses the log's
 * acknowledgement, and recovers without importing them again. The guide,
 * `docs/how-to/import-once-with-a-saved-answer.md`, says how to run it, and
 * `src/effect/import-once-how-to.test.ts` breaks this host in every other way.
 *
 * Everything is local: a stub notebook and file journals in a temporary folder.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineMachine, logLedger, logState } from "@kampus/tea";
import {
  Cmd,
  recover,
  run,
  UnresolvedDeliveryNotice,
} from "@kampus/tea/effect";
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

/** Everything a log holds, with each import id read by `importId`. */
const schemas = (importId: z.ZodString) => {
  const request = { importId, sources: z.array(z.string()) };
  return {
    state: z.object({
      title: z.string(),
      imports: z
        .custom<object>(
          (raw) =>
            typeof raw === "object" &&
            raw !== null &&
            Object.keys(raw).every((id) => importId.safeParse(id).success),
        )
        .pipe(z.record(importId, importState)),
    }),
    message: z.discriminatedUnion("_tag", [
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
    ]),
    command: z.discriminatedUnion("_tag", [
      // Older logs can still owe this one. Nothing issues it any more.
      z.object({ _tag: z.literal("import_notes"), ...request }),
      z.object({ _tag: z.literal("import_notes_once"), ...request }),
    ]),
  };
};
const current = schemas(
  z.string().refine((id) => id !== unsupportedId, {
    error: `an import cannot be named ${unsupportedId}`,
  }),
);
/** What an older host wrote: the same records, with any string as an id. */
const older = schemas(z.string());
// #endregion ids

type Note = z.infer<typeof note>;
type State = z.infer<typeof current.state>;
type Msg = z.infer<typeof current.message>;
type Command = z.infer<typeof current.command>;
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
      // Only a new import or a rejected one starts work. A pending one ignores a
      // new request, even with other sources: it is not an edit queue.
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
  eventSourcedStore(journal, { ...current, snapshotEvery });
type Log = ReturnType<typeof openLog>;

const unread = (cause: unknown) => ({ _tag: "StateUnread", cause }) as const;

// #region awaited
/** Whether the import still waits for this very delivery. Reads the journal. */
const awaited = (log: Log, importId: string | undefined, delivery: number) =>
  Effect.tryPromise({
    try: async () => {
      const s = await logState(machine, log);
      if (importId === undefined) return true;
      if (statusOf(s, importId) !== "pending") return false;
      // A refused request and its correction can both be owed. The newest counts.
      const owed = logLedger(await log.readLog()).surviving();
      const newest = owed.filter((o) => o.effect.importId === importId).at(-1);
      return newest?.id === delivery;
    },
    catch: unread,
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

// #region once
type Importer = (
  cmd: Command,
  ctx?: unknown,
) => Effect.Effect<Msg | undefined, never, Notebook>;

/** Import, and put the notes on the log as answer part 1. */
const importOnce: Importer = (cmd, ctx) =>
  Effect.gen(function* () {
    const answers = yield* answersOf(ctx);
    // `hold` never calls this again. The check is for the day the notebook
    // keeps each request, and you declare a `receipt` instead.
    if ((yield* answers.kept(1)) !== undefined) return undefined;
    const result = yield* importNow(cmd);
    // A refusal is an ordinary answer: part 1 only ever holds the notes.
    if (result._tag !== "notes_imported") return result;
    yield* answers.save(result, 1);
    return undefined;
  });

/** As the older host did: import, and return an ordinary answer. */
const importAnswered: Importer = (cmd) => importNow(cmd);

/** The notebook keeps no request, so a second one makes the notes again. */
const neverAgain = {
  _tag: "hold",
  key: (cmd: Command) => cmd.importId,
  check: "look in the notebook for this import's notes, then settle it",
} as const;

const cells = {
  import_notes: recover(importAnswered, neverAgain),
  import_notes_once: recover(importOnce, neverAgain),
};
// #endregion once

// #region open
/** Open the log and close what it already answers, then take new Msgs. */
const open = (
  log: Log,
  onError: (error: unknown) => void,
  on = machine,
  interpret = cells,
) =>
  Effect.gen(function* () {
    // What the wake found owed. None of it has been sent again.
    const held: UnresolvedDeliveryNotice[] = [];
    let waking = true;
    const booting = yield* run(on, {
      store: log,
      interpret,
      onError: (error) => {
        if (waking && error instanceof UnresolvedDeliveryNotice)
          held.push(error);
        else onError(error);
      },
    });
    const runtime = yield* booting.ready;
    waking = false;
    // Once every answer on the log is in State, State can say which of these
    // only lost their confirmation. The others are for a person.
    if (held.length > 0) yield* runtime.idle();
    for (const notice of held)
      if (yield* awaited(log, notice.key, notice.delivery)) onError(notice);
      else
        yield* Effect.tryPromise({
          try: () => log.confirmEffect(notice.delivery),
          catch: (cause) => ({ _tag: "Unconfirmed", cause }) as const,
        });
    return runtime;
  });

/** Send a Msg the log can hold. The store refuses any other and ends the run. */
const send = (runtime: Effect.Success<ReturnType<typeof open>>, msg: Msg) =>
  Effect.gen(function* () {
    const read = current.message.safeParse(msg);
    if (!read.success)
      return yield* Effect.fail({
        _tag: "UnsupportedMsg",
        cause: read.error,
      } as const);
    return yield* runtime.dispatch(msg);
  });
// #endregion open

// #region migrate
/** Reads a log an older host wrote, through the same schemas. */
const olderLog = (journal: Journal, snapshotEvery: number): Log =>
  eventSourcedStore(journal, {
    ...older,
    // A log store skips a checkpoint its schema refuses. A throw stops the read.
    state: {
      safeParse: (raw) => ({ success: true, data: older.state.parse(raw) }),
    },
    snapshotEvery,
  });

/** The whole log, every record checked, or a `StateUnread` with the cause. */
const historyOf = (log: Log) =>
  Effect.tryPromise({ try: () => log.readLog(), catch: unread });

/** Every import id the whole log was asked for. This only reads. */
const askedIn = (log: Log) =>
  historyOf(log).pipe(
    Effect.map(
      ({ records }) =>
        new Set(
          records.flatMap(({ record }) =>
            record._tag === "message" && record.msg._tag === "import_requested"
              ? [record.msg.importId]
              : [],
          ),
        ),
    ),
  );

/**
 * The older log's own State to carry over, without the unsupported id. It only
 * reads, and fails while a logged Msg was never applied, until its id is in
 * `decided`: you have chosen what that Msg does to the State. The older host
 * must stay stopped, so that an id you decided on cannot come back.
 */
const carriedFrom = (log: Log, decided: ReadonlySet<string> = new Set()) =>
  Effect.gen(function* () {
    const { records } = yield* historyOf(log);
    // In log order: an id can come back after its first message was settled.
    const pending = new Map<string, Msg>();
    for (const { record } of records)
      if (record._tag === "message") pending.set(record.id, record.msg);
      else if (record._tag === "applied" || record._tag === "receipt")
        pending.delete(record.sourceId);
    const waiting = [...pending]
      .filter(([id]) => !decided.has(id))
      .map(([id, msg]) => ({ id, msg }));
    if (waiting.length > 0)
      return yield* Effect.fail({
        _tag: "Unapplied",
        waiting,
        message: "decide what each of these messages does to the State",
      } as const);
    const held = yield* Effect.tryPromise({
      try: () => logState(machine, log),
      catch: unread,
    });
    const { imports, ...rest } = held ?? { title: "", imports: {} };
    const kept = Object.entries(imports).filter(([id]) => id !== unsupportedId);
    return { ...rest, imports: Object.fromEntries(kept) } satisfies State;
  });

/**
 * Start an empty log from the State you checked against the notebook, with the
 * unsupported id as `renamed`. Its own refusals write nothing. A `StoreFailed`
 * leaves open whether the log was created: inspect it before anything else.
 */
const startFresh = (
  log: Log,
  onError: (error: unknown) => void,
  asked: ReadonlySet<string>,
  renamed: string,
  checked: State,
) =>
  Effect.gen(function* () {
    if (
      renamed === unsupportedId ||
      asked.has(renamed) ||
      Object.hasOwn(checked.imports, unsupportedId)
    )
      return yield* Effect.fail({
        _tag: "RenameConflict",
        renamed,
        message: `give ${unsupportedId} an id the older log never asked for`,
      } as const);
    const ids = [...asked].map((id) => (id === unsupportedId ? renamed : id));
    const unsettled = [
      ...new Set([...ids, ...Object.keys(checked.imports)]),
    ].filter((id) => {
      const status = statusOf(checked, id);
      return status !== "imported" && status !== "rejected";
    });
    if (unsettled.length > 0)
      return yield* Effect.fail({
        _tag: "Unsettled",
        ids: unsettled,
        message: "find out how each of these imports ended, then start again",
      } as const);
    if ((yield* historyOf(log)).records.length > 0)
      return yield* Effect.fail({
        _tag: "TargetNotEmpty",
        message: "this journal already holds a log: inspect it first",
      } as const);
    const first = notebookMachine("import_notes_once", checked);
    const runtime = yield* open(log, onError, first);
    yield* runtime.stop();
  });
// #endregion migrate

/**
 * Broken on purpose: it says the notebook keeps a receipt, which it does not,
 * so a missing part 1 is taken as permission to import.
 */
const claimsReceipt = {
  _tag: "receipt",
  key: (cmd: Command) => cmd.importId,
} as const;
const partOnly = {
  import_notes: recover(importOnce, claimsReceipt),
  import_notes_once: recover(importOnce, claimsReceipt),
};

// The rest is a stub notebook, one process, and the crash.

const importRequest = (
  importId: string,
  sources = ["first", "second"],
): Msg => ({
  _tag: "import_requested",
  importId,
  sources,
});
type Drafts = Readonly<Record<string, unknown>>;
const drafts: Drafts = { first: "buy milk", second: "call Ada" };
const edited: Drafts = { first: "buy bread", second: "call Bob" };

/** A stub notebook. Each import that works takes the next ids, from 7. */
function stubNotebook(sources: Drafts) {
  const stub = {
    sources,
    calls: 0,
    /** Every note it ever made. */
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

type Options = {
  readonly snapshotEvery: number;
  readonly on?: typeof machine;
  /** Cells of another host. What it reports is then not checked here. */
  readonly interpret?: typeof cells;
  readonly logOf?: (journal: Journal, snapshotEvery: number) => Log;
  /** The log never takes a delivery's confirmation. */
  readonly loseAck?: boolean;
  /** Stands between the log and its file, to fail in some other way. */
  readonly journalOf?: (file: Journal) => Journal;
};

/** One process: open the journal, send `msgs`, let the work settle, stop. */
async function activation(
  directory: string,
  stub: Stub,
  msgs: readonly Msg[],
  options: Options,
) {
  const file = fileJournal(directory);
  const inner = options.journalOf?.(file) ?? file;
  let reads = 0;
  const errors: unknown[] = [];
  const journal: Journal = {
    ...inner,
    read: (stream, after) => {
      reads += 1;
      return inner.read(stream, after);
    },
    append: async (stream, records) =>
      options.loseAck &&
      records.some((r) => JSON.parse(r).record._tag === "confirmed")
        ? {
            _tag: "journal_io",
            operation: "append",
            message: "append refused",
            uncertain: true,
          }
        : inner.append(stream, records),
  };
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const log = (options.logOf ?? openLog)(journal, options.snapshotEvery);
      const runtime = yield* open(
        log,
        (error) => errors.push(error),
        options.on,
        options.interpret,
      );
      const wakeReads = reads;
      // An older host sent whatever it was given.
      const older = options.logOf !== undefined;
      for (const msg of msgs)
        yield* Effect.exit(older ? runtime.dispatch(msg) : send(runtime, msg));
      yield* Effect.exit(runtime.idle());
      yield* Effect.exit(runtime.stop());
      const state = runtime.getState();
      return { wakeReads, liveReads: reads - wakeReads, state, errors };
    }).pipe(
      Effect.provideService(Notebook, stub),
      Effect.scoped,
      Effect.result,
    ),
  );
  await file.close();
  if (!options.loseAck && !options.journalOf && !options.interpret)
    assert.deepEqual(errors, []);
  return outcome;
}

async function opened(...args: Parameters<typeof activation>) {
  const outcome = await activation(...args);
  if (Result.isFailure(outcome)) throw outcome.failure;
  return outcome.success;
}

/** Import, lose the acknowledgement, change the drafts, and wake. */
async function crashAndWake(
  directory: string,
  importTag: Command["_tag"],
  interpret?: typeof cells,
) {
  const stub = stubNotebook(drafts);
  const every = { snapshotEvery: 1 };
  const first = await opened(directory, stub, [importRequest("import-1")], {
    ...every,
    on: notebookMachine(importTag),
    loseAck: true,
  });
  stub.sources = edited;
  // A copy of the journal is all the next process has.
  const copy = `${directory}-copy`;
  cpSync(directory, copy, { recursive: true });
  const woken = await opened(copy, stub, [], { ...every, interpret });
  assert.deepEqual(woken.state.imports["import-1"], {
    status: "imported",
    notes: [
      { id: 7, text: "buy milk" },
      { id: 8, text: "call Ada" },
    ],
  });
  return {
    calls: stub.calls,
    ids: idsOf(stub),
    liveReads: first.liveReads,
    wakeReads: woken.wakeReads,
  };
}

const root = mkdtempSync(join(tmpdir(), "tea-import-once-"));
try {
  const saved = await crashAndWake(join(root, "saved"), "import_notes_once");
  const old = await crashAndWake(join(root, "old"), "import_notes");
  const broken = await crashAndWake(
    join(root, "broken"),
    "import_notes",
    partOnly,
  );
  console.table({
    "saved answer": saved,
    "older Cmd": old,
    "broken: claims a receipt": broken,
  });
  assert.equal(saved.calls, 1);
  assert.equal(saved.liveReads, 0);
  assert.equal(old.calls, 1);
  // State looks right, and the notebook holds two notes nobody asked for.
  assert.equal(broken.calls, 2);
  assert.equal(broken.ids, "7,8,9,10");
  console.log("import-once: all checks passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}

// For the test beside the library's own.
export {
  activation,
  askedIn,
  carriedFrom,
  cells,
  type Command,
  drafts,
  edited,
  idsOf,
  importRequest,
  machine,
  type Msg,
  type Note,
  Notebook,
  notebookMachine,
  olderLog,
  open,
  opened,
  openLog,
  partOnly,
  send,
  type State,
  startFresh,
  statusOf,
  stubNotebook,
  unsupportedId,
};
