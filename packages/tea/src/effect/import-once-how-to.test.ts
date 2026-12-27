/**
 * `examples/import-once-with-a-saved-answer.ts`, the program its guide shows
 * and the package ships. Importing it runs its own short check. This breaks the
 * same host, cells and schemas in every other way, at both checkpoint cadences.
 * It lives under `src/effect/` because the program imports `effect`.
 */

import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Result } from "effect";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  activation,
  askedIn,
  type Command,
  carriedFrom,
  cells,
  drafts,
  edited,
  idsOf,
  importRequest,
  type Msg,
  machine,
  Notebook,
  notebookMachine,
  olderLog,
  open,
  opened,
  openLog,
  partOnly,
  type State,
  send,
  startFresh,
  statusOf,
  stubNotebook,
  unsupportedId,
} from "../../examples/import-once-with-a-saved-answer";
import { logLedger, logState, logUpdates } from "../index";
import { fileJournal } from "../node";
import type { Journal } from "../persistence";
import { recover } from "./index";

vi.hoisted(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "table").mockImplementation(() => {});
});
vi.restoreAllMocks();

type Stub = ReturnType<typeof stubNotebook>;
type Log = ReturnType<typeof openLog>;
type Options = Parameters<typeof activation>[3];
type Tag = Command["_tag"];

const root = mkdtempSync(join(tmpdir(), "tea-import-once-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const folder = () => mkdtempSync(join(root, "journal-"));

const later: Msg = { _tag: "titled", title: "later" };
const blank = { ...drafts, second: "" };
const drafting = Array.from(
  { length: 40 },
  (_, i): Msg => ({ _tag: "titled", title: `draft ${i + 1}` }),
);
/** A checkpoint on every step, and a replay from a longer tail. */
const cadences = [
  { snapshotEvery: 1, before: [] as Msg[] },
  { snapshotEvery: 1_000, before: drafting },
];
const tags: Tag[] = ["import_notes", "import_notes_once"];
const original = [
  { id: 7, text: "buy milk" },
  { id: 8, text: "call Ada" },
];

const readRefused = {
  _tag: "journal_io",
  operation: "read",
  message: "read refused",
  uncertain: false,
} as const;
const refuseReads = (file: Journal): Journal => ({
  ...file,
  read: async () => readRefused,
});
/** Refuse the reads that follow the first write: the ones that ask State. */
const refuseLaterReads = (file: Journal): Journal => {
  let written = false;
  return {
    ...file,
    read: (stream, after) =>
      written ? Promise.resolve(readRefused) : file.read(stream, after),
    append: (stream, records) => {
      written = true;
      return file.append(stream, records);
    },
  };
};

/** The notebook's answer never reaches the log, as when the process ends there. */
const refuseAnswers = (file: Journal): Journal => ({
  ...file,
  append: (stream, records) =>
    records.some((r) => {
      const { record } = JSON.parse(r);
      return record.msg?._tag === "notes_imported";
    })
      ? Promise.reject(new Error("the process ended"))
      : file.append(stream, records),
});
/** The older host as it ends: its call never leaves, so nothing answers. */
const never = recover(
  (_: Command) => Effect.die(new Error("the process ended")),
  { _tag: "repeat" },
);
const unanswered = { import_notes: never, import_notes_once: never };

async function onLog<A>(
  directory: string,
  use: (log: Log) => Promise<A>,
  logOf = openLog,
): Promise<A> {
  const file = fileJournal(directory);
  try {
    return await use(logOf(file, 1_000));
  } finally {
    await file.close();
  }
}
const history = (directory: string) => onLog(directory, (log) => log.readLog());
const owed = async (directory: string) =>
  logLedger(await history(directory)).surviving();
const bytes = (directory: string) =>
  readdirSync(directory).map((name) =>
    readFileSync(join(directory, name), "utf8"),
  );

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
  expect(stub.calls).toBe(1);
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
  expect(await owed(copy)).toHaveLength(1);
  return { copy, liveReads };
}

/** What the notebook did and what State says, each counted in its own place. */
async function measured(
  directory: string,
  stub: Stub,
  importId: string,
  { state }: Awaited<ReturnType<typeof opened>>,
  left: readonly string[] = [],
) {
  const statuses = logUpdates(machine, await history(directory)).map((step) =>
    statusOf(step.state, importId),
  );
  const still = await owed(directory);
  expect(still.map(({ effect }) => effect.importId)).toEqual(left);
  // What a later process reads is what this one held.
  const read = await onLog(directory, (log) => logState(machine, log));
  expect(read).toEqual(state);
  const found = state.imports[importId];
  return {
    calls: stub.calls,
    ids: idsOf(stub),
    applied: statuses.filter(
      (status, i) => status === "imported" && statuses[i - 1] !== "imported",
    ).length,
    notes: found?.status === "imported" ? found.notes : found?.status,
  };
}

const runs = cadences.flatMap((cadence) =>
  // The last two are names every object inherits.
  ["import-1", "constructor", "toString"].map((importId) => ({
    ...cadence,
    importId,
  })),
);

describe.each(runs)("import $importId, a checkpoint every $snapshotEvery", ({
  importId,
  snapshotEvery,
  before,
}) => {
  const requested = importRequest(importId);
  const reordered = importRequest(importId, ["second", "first"]);
  const sent = [...before, requested];
  const once = { calls: 1, ids: "7,8", applied: 1, notes: original };

  const recover = async (
    tag: Tag,
    behind: readonly Msg[],
    [first, changed] = [drafts, edited],
    interpret?: Options["interpret"],
    left?: readonly string[],
  ) => {
    const stub = stubNotebook(first);
    const options = { snapshotEvery, on: notebookMachine(tag) };
    const { copy, liveReads } = await interrupted(stub, options, sent, behind);
    // A first import reads no history.
    if (tag === "import_notes_once") expect(liveReads).toBe(0);
    stub.sources = changed;
    const woken = await opened(copy, stub, [], { snapshotEvery, interpret });
    return measured(copy, stub, importId, woken, left);
  };

  it.each(tags)("%s: a lost acknowledgement repeats nothing", async (tag) => {
    expect(await recover(tag, [])).toEqual(once);
    // One more message, and a checkpoint can drop the saved answer.
    expect(await recover(tag, [later])).toEqual(once);
  });

  it.each(
    tags,
  )("%s: a refusal and its correction, both owed, import once", async (tag) => {
    expect(await recover(tag, [reordered], [blank, drafts])).toEqual({
      ...once,
      calls: 2,
      notes: [
        { id: 7, text: "call Ada" },
        { id: 8, text: "buy milk" },
      ],
    });
  });

  // The second was handed out by a host that ended, so it is never sent again
  // unseen: a person looks in the notebook, and settles it.
  it("two equal older Cmds, both owed, import once", async () => {
    const stub = stubNotebook(blank);
    const old = { snapshotEvery, on: notebookMachine("import_notes") };
    const { copy } = await interrupted(stub, old, sent, [requested]);
    stub.sources = drafts;
    // The older host applies the correction, and ends before it imports.
    await expect(
      activation(copy, stub, [], { ...old, interpret: unanswered }),
    ).rejects.toThrow("the process ended");
    expect(await owed(copy)).toHaveLength(2);
    const held = await activation(copy, stub, [], {
      snapshotEvery,
      interpret: cells,
    });
    if (Result.isFailure(held)) throw held.failure;
    expect(stub.calls).toBe(1);
    expect(statusOf(held.success.state, importId)).toBe("pending");
    const [left, ...more] = await owed(copy);
    if (left === undefined) throw new Error("the second one should be owed");
    expect(more).toEqual([]);
    expect(held.success.errors).toMatchObject([
      {
        _tag: "UnresolvedDeliveryNotice",
        key: importId,
        delivery: left.id,
        nextCheck: expect.stringContaining("look in the notebook"),
      },
    ]);
    // The stub counts its calls, so this one is known never to have arrived.
    await opened(
      copy,
      stub,
      [{ _tag: "import_rejected", importId, source: "second" }],
      { snapshotEvery, interpret: cells },
    );
    // State waits for it no longer, so the next open closes it.
    await opened(copy, stub, [], { snapshotEvery });
    expect(await owed(copy)).toEqual([]);
    expect(stub.calls).toBe(1);
    const woken = await opened(copy, stub, [requested], { snapshotEvery });
    expect(await measured(copy, stub, importId, woken)).toEqual({
      ...once,
      calls: 2,
    });
  });

  it.each(
    tags,
  )("%s: a settled refusal waits for a new request", async (tag) => {
    const stub = stubNotebook(blank);
    const directory = folder();
    const options = { snapshotEvery, on: notebookMachine(tag) };
    await opened(directory, stub, sent, options);
    stub.sources = drafts;
    const woken = await opened(directory, stub, [], options);
    expect(statusOf(woken.state, importId)).toBe("rejected");
    expect(stub.calls).toBe(1);
    const again = await opened(directory, stub, [requested], options);
    expect(await measured(directory, stub, importId, again)).toEqual({
      ...once,
      calls: 2,
    });
  });

  it("a stop before the answer is kept never imports again unseen", async () => {
    for (const tag of tags) {
      const stub = stubNotebook(drafts);
      const directory = folder();
      const options = { snapshotEvery, on: notebookMachine(tag) };
      // The notebook makes the notes, and the log keeps nothing of them.
      await activation(directory, stub, sent, {
        ...options,
        journalOf: refuseAnswers,
      });
      expect([stub.calls, idsOf(stub)]).toEqual([1, "7,8"]);
      expect(await owed(directory)).toHaveLength(1);
      stub.sources = edited;
      for (const _ of [1, 2]) {
        const woken = await opened(directory, stub, [], {
          ...options,
          interpret: cells,
        });
        expect(woken.errors).toMatchObject([
          { _tag: "UnresolvedDeliveryNotice", key: importId },
        ]);
        expect(statusOf(woken.state, importId)).toBe("pending");
        expect(stub.calls).toBe(1);
      }
      // The person who looked says what the notebook holds, and the next open
      // closes the delivery.
      await opened(
        directory,
        stub,
        [{ _tag: "notes_imported", importId, notes: [...stub.notes] }],
        { ...options, interpret: cells },
      );
      const settled = await opened(directory, stub, [], options);
      expect(await measured(directory, stub, importId, settled)).toEqual(once);
    }
  });

  it("control: trusting part 1 alone imports again", async () => {
    const twice = { ids: "7,8,9,10", applied: 1, notes: original };
    const lost: [typeof drafts, typeof drafts] = [drafts, edited];
    // tea keeps the first answer, and leaves the second import for a person.
    const owing = [importId];
    expect(await recover("import_notes", [], lost, partOnly, owing)).toEqual({
      ...twice,
      calls: 2,
    });
    const corrected = await recover(
      "import_notes_once",
      [requested],
      [blank, drafts],
      partOnly,
      snapshotEvery === 1 ? [] : owing,
    );
    expect(corrected).toEqual({ ...twice, calls: 3 });
    // The part is gone only where a checkpoint has passed it.
    const evicted = await recover("import_notes_once", [later], lost, partOnly);
    expect(evicted.calls).toBe(snapshotEvery === 1 ? 2 : 1);
  });
});

describe.each(tags)("%s: a pending import is not an edit queue", (tag) => {
  const changed = importRequest("import-1", ["second", "first"]);

  /** Send the changed request while the notebook still works on the first. */
  const editWhilePending = async (sources: typeof drafts) => {
    const stub = stubNotebook(sources);
    const directory = folder();
    const file = fileJournal(directory);
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const importNotes = stub.importNotes;
    stub.importNotes = (names) =>
      Effect.promise(() => held).pipe(Effect.andThen(importNotes(names)));
    const requests = async () =>
      (await history(directory)).records.filter(
        ({ record }) =>
          record._tag === "message" && record.msg._tag === "import_requested",
      ).length;
    await Effect.runPromise(
      Effect.gen(function* () {
        const log = openLog(file, 1);
        const runtime = yield* open(log, () => {}, notebookMachine(tag));
        const sent = [];
        for (const [i, msg] of [importRequest("import-1"), changed].entries()) {
          sent.push(yield* Effect.forkChild(send(runtime, msg)));
          yield* Effect.promise(() =>
            vi.waitFor(async () => expect(await requests()).toBe(i + 1)),
          );
        }
        expect(statusOf(runtime.getState(), "import-1")).toBe("pending");
        answer();
        for (const fiber of sent) yield* Fiber.join(fiber);
        yield* runtime.idle();
        yield* runtime.stop();
      }).pipe(Effect.provideService(Notebook, stub), Effect.scoped),
    );
    await file.close();
    stub.importNotes = importNotes;
    return { stub, directory };
  };

  it("the first request's sources are imported, once", async () => {
    const { stub, directory } = await editWhilePending(drafts);
    const woken = await opened(directory, stub, [], { snapshotEvery: 1 });
    expect(await measured(directory, stub, "import-1", woken)).toEqual({
      calls: 1,
      ids: "7,8",
      applied: 1,
      notes: original,
    });
  });

  it("after a refusal the changed request has to be sent again", async () => {
    const { stub, directory } = await editWhilePending(blank);
    stub.sources = drafts;
    const every = { snapshotEvery: 1 };
    const woken = await opened(directory, stub, [], every);
    expect(statusOf(woken.state, "import-1")).toBe("rejected");
    expect(stub.calls).toBe(1);
    const again = await opened(directory, stub, [changed], every);
    expect(await measured(directory, stub, "import-1", again)).toMatchObject({
      calls: 2,
      ids: "7,8",
      notes: [
        { id: 7, text: "call Ada" },
        { id: 8, text: "buy milk" },
      ],
    });
  });
});

it.each([
  {
    journalOf: refuseReads,
    failure: { _tag: "StoreFailed", operation: "load" },
  },
  { journalOf: refuseLaterReads, failure: { _tag: "StateUnread" } },
])("a refused read fails with $failure._tag and loses nothing", async ({
  journalOf,
  failure,
}) => {
  const stub = stubNotebook(drafts);
  const every = { snapshotEvery: 1 };
  const sent = [importRequest("import-1")];
  const { copy } = await interrupted(stub, every, sent, [later]);
  stub.sources = edited;
  const [work, was] = [await owed(copy), bytes(copy)];
  const outcome = await activation(copy, stub, [], { ...every, journalOf });
  if (!Result.isFailure(outcome)) throw new Error("the wake should fail");
  expect(outcome.failure).toMatchObject(failure);
  expect(stub.calls).toBe(1);
  expect(await owed(copy)).toEqual(work);
  if (journalOf === refuseReads) expect(bytes(copy)).toEqual(was);
  const woken = await opened(copy, stub, [], every);
  expect(await measured(copy, stub, "import-1", woken)).toMatchObject({
    calls: 1,
    ids: "7,8",
    notes: original,
  });
});

const everyTag = tags.flatMap((tag) =>
  cadences.map(({ snapshotEvery }) => ({ tag, snapshotEvery })),
);

it.each(
  everyTag,
)("$tag every $snapshotEvery: an unsupported id is refused before a call, and the run goes on", async ({
  tag,
  snapshotEvery,
}) => {
  const stub = stubNotebook(drafts);
  const directory = folder();
  const options = { snapshotEvery, on: notebookMachine(tag) };
  const asked = importRequest(unsupportedId);
  await opened(directory, stub, [asked], options);
  await opened(directory, stub, [asked], options);
  expect(stub.calls).toBe(0);
  const { records } = await history(directory);
  expect(records.map(({ record }) => record._tag)).toEqual(["birth"]);
  const msgs = [asked, importRequest("import-1")];
  const { state } = await opened(directory, stub, msgs, options);
  expect(stub.calls).toBe(1);
  expect(state.imports).toEqual({
    "import-1": { status: "imported", notes: original },
  });
});

it.each([
  ["second", { ...drafts, second: 8 }],
  // Real text, but not one of the notebook's own sources.
  ["ghost", Object.assign(Object.create({ ghost: "boo" }), drafts)],
  ["missing", drafts],
  [unsupportedId, drafts],
  ["constructor", drafts],
  ["toString", drafts],
])("source %s has no text of its own: refused before an id is given", async (source, sources) => {
  const stub = stubNotebook(sources);
  const directory = folder();
  const every = { snapshotEvery: 1 };
  const asked = importRequest("import-1", ["first", source]);
  const { state } = await opened(directory, stub, [asked], every);
  expect(state.imports["import-1"]).toEqual({ status: "rejected", source });
  expect(stub.notes).toEqual([]);
  stub.sources = drafts;
  await opened(directory, stub, [importRequest("import-1")], every);
  expect([stub.calls, idsOf(stub)]).toEqual([2, "7,8"]);
});

/** The one-time audit, as an operator runs it over a stopped host's journal. */
const audit = (directory: string, journalOf = (file: Journal) => file) =>
  onLog(
    directory,
    (log) => Effect.runPromise(Effect.result(askedIn(log))),
    (file, every) => olderLog(journalOf(file), every),
  );

/** The older log's own State, as an operator reads it before the move. */
const carry = (directory: string, decided?: ReadonlySet<string>) =>
  onLog(
    directory,
    (log) => Effect.runPromise(Effect.result(carriedFrom(log, decided))),
    olderLog,
  );
type Held = Effect.Error<ReturnType<typeof carriedFrom>>;
const waitingIn = (failure: Held) => {
  if (failure._tag !== "Unapplied") throw failure;
  return failure.waiting;
};

const start = async (
  directory: string,
  stub: Stub,
  asked: ReadonlySet<string>,
  renamed: string,
  checked: State,
  journalOf = (file: Journal) => file,
) => {
  const errors: unknown[] = [];
  const outcome = await onLog(
    directory,
    (log) =>
      Effect.runPromise(
        startFresh(log, (e) => errors.push(e), asked, renamed, checked).pipe(
          Effect.provideService(Notebook, stub),
          Effect.scoped,
          Effect.result,
        ),
      ),
    (file, every) => openLog(journalOf(file), every),
  );
  expect(errors).toEqual([]);
  return outcome;
};

describe.each(
  everyTag.flatMap((row) => [
    { ...row, owing: false },
    { ...row, owing: true },
  ]),
)("an older $tag log every $snapshotEvery, owing: $owing", ({
  tag,
  snapshotEvery,
  owing,
}) => {
  /** A log an older host was asked for the unsupported id in. */
  const damaged = async () => {
    const stub = stubNotebook(drafts);
    const old = folder();
    const options = {
      snapshotEvery,
      on: notebookMachine(tag),
      logOf: olderLog,
    };
    const first: Msg[] = [
      { _tag: "titled", title: "groceries" },
      importRequest("other"),
    ];
    await opened(old, stub, first, options);
    expect(await audit(old)).toEqual(Result.succeed(new Set(["other"])));
    const asked = [importRequest(unsupportedId)];
    await opened(old, stub, asked, { ...options, loseAck: owing });
    if (!owing) await opened(old, stub, [later], options);
    return { stub, old };
  };

  it("needs the audit: unaudited, it is refused or has lost the import", async () => {
    const { stub, old } = await damaged();
    const [calls, was] = [stub.calls, bytes(old)];
    const outcome = await activation(old, stub, [], { snapshotEvery });
    expect(stub.calls).toBe(calls);
    if (snapshotEvery === 1 && !owing) {
      expect(Result.isSuccess(outcome)).toBe(true);
      if (Result.isSuccess(outcome))
        expect(Object.keys(outcome.success.state.imports)).toEqual(["other"]);
      return;
    }
    if (!Result.isFailure(outcome)) throw new Error("it should be refused");
    expect(outcome.failure).toMatchObject({
      _tag: "StoreFailed",
      operation: "load",
    });
    expect(bytes(old)).toEqual(was);
  });

  it("moves to a fresh log with what the notebook holds", async () => {
    const { stub, old } = await damaged();
    const [calls, was] = [stub.calls, bytes(old)];
    const asked = new Set(["other", unsupportedId]);
    expect(await audit(old)).toEqual(Result.succeed(asked));

    const [other, made] = [stub.notes.slice(0, 2), stub.notes.slice(2)];
    // This stub counts its calls, so one call is proof it was never asked for
    // the second import. Finding no notes would not be.
    if (made.length === 0) expect(calls).toBe(1);
    expect(other).toEqual(original);
    const held = await carry(old);
    // A lost acknowledgement leaves an answer the older host never applied.
    const waiting = Result.isFailure(held) ? waitingIn(held.failure) : [];
    if (!owing) expect(waiting).toEqual([]);
    const carried = await carry(old, new Set(waiting.map(({ id }) => id)));
    if (Result.isFailure(carried)) throw carried.failure;
    const title = owing ? "groceries" : "later";
    expect(carried.success).toEqual({
      title,
      imports: { other: { status: "imported", notes: original } },
    });
    const settled: State = {
      ...carried.success,
      imports: {
        ...carried.success.imports,
        "import-1":
          made.length === 0
            ? { status: "rejected", source: "first" }
            : { status: "imported", notes: made },
      },
    };
    const fresh = folder();
    const moved = await start(fresh, stub, asked, "import-1", settled);
    expect(Result.isSuccess(moved)).toBe(true);
    expect(stub.calls).toBe(calls);

    // From here on it is an ordinary log.
    const every = { snapshotEvery };
    await opened(fresh, stub, [importRequest("import-1")], every);
    const { state } = await opened(fresh, stub, [], every);
    expect([stub.calls, idsOf(stub)]).toEqual([2, "7,8,9,10"]);
    expect(state).toEqual({
      title,
      imports: {
        other: { status: "imported", notes: original },
        "import-1": {
          status: "imported",
          notes: original.map(({ id, text }) => ({ id: id + 2, text })),
        },
      },
    });
    expect(bytes(old)).toEqual(was);
  });

  it("holds for an edit the older host logged and never applied", async () => {
    const { stub, old } = await damaged();
    const msg: Msg = { _tag: "titled", title: "weekly shop" };
    const append = (log: Log) =>
      log.appendMessage({ _tag: "message", id: "edit", at: Date.now(), msg });
    await onLog(old, append, olderLog);
    const [calls, was] = [stub.calls, bytes(old)];

    const held = await carry(old);
    if (!Result.isFailure(held)) throw new Error("it should hold");
    const waiting = waitingIn(held.failure);
    expect(waiting).toContainEqual({ id: "edit", msg });
    // Every message has to be named, not only some of them.
    const others = waiting.filter(({ id }) => id !== "edit");
    const some = await carry(old, new Set(others.map(({ id }) => id)));
    expect(some).toMatchObject({
      failure: { _tag: "Unapplied", waiting: [{ id: "edit", msg }] },
    });

    // Named, it is the reader's to apply: the State is still without it.
    const carried = await carry(old, new Set(waiting.map(({ id }) => id)));
    expect(carried).toMatchObject({
      success: { title: owing ? "groceries" : "later" },
    });
    expect(stub.calls).toBe(calls);
    expect(bytes(old)).toEqual(was);
  });
});

it.each([
  // The store takes an id again once its settlement has left the window.
  ["an id the log settled long ago", "edit"],
  ["an id the log never held", "fresh"],
])("carriedFrom holds for an unapplied edit under %s", async (_, id) => {
  const stub = stubNotebook(drafts);
  const old = folder();
  const options = { snapshotEvery: 2, logOf: olderLog };
  const append = async (messageId: string, title: string) => {
    const file = fileJournal(old);
    const { appended } = await olderLog(file, 2).appendMessage({
      _tag: "message",
      id: messageId,
      at: Date.now(),
      msg: { _tag: "titled", title },
    });
    await file.close();
    expect(appended).toBe(true);
  };
  await opened(old, stub, [], options);
  await append("edit", "old");
  const newer = Array.from(
    { length: 10 },
    (_, i): Msg => ({ _tag: "titled", title: `${i}` }),
  );
  await opened(old, stub, newer, options);
  expect(await carry(old)).toMatchObject({ success: { title: "9" } });

  await append(id, "new");
  const was = bytes(old);
  expect(await carry(old)).toMatchObject({
    failure: {
      _tag: "Unapplied",
      waiting: [{ id, msg: { _tag: "titled", title: "new" } }],
    },
  });
  // Once decided, the State is still without it.
  expect(await carry(old, new Set([id]))).toMatchObject({
    success: { title: "9" },
  });
  expect(bytes(old)).toEqual(was);
  expect(stub.calls).toBe(0);
});

describe("startFresh writes nothing until everything is settled", () => {
  const stub = stubNotebook(drafts);
  const asked = new Set(["other", unsupportedId]);
  const other = { status: "imported", notes: original } as const;
  const rejected = { status: "rejected", source: "first" } as const;
  const settled: State = {
    title: "",
    imports: { other, "import-1": rejected },
  };
  const damagedState: State = {
    title: "",
    imports: { ...settled.imports, [unsupportedId]: rejected },
  };

  it.each([
    ["no outcome", "import-1", { other }, ["import-1"]],
    [
      "a pending import",
      "import-1",
      { other, "import-1": { status: "pending" } as const },
      ["import-1"],
    ],
    ["nothing at all", "import-1", {}, ["other", "import-1"]],
  ])("%s: Unsettled, naming each id", async (_, renamed, imports, ids) => {
    const fresh = folder();
    const checked: State = { title: "", imports };
    const outcome = await start(fresh, stub, asked, renamed, checked);
    expect(outcome).toMatchObject({ failure: { _tag: "Unsettled", ids } });
    expect(bytes(fresh)).toEqual([]);
  });

  it.each([
    ["an id the older log used", "other", settled],
    ["the unsupported id", unsupportedId, settled],
    ["a State that still holds it", "import-1", damagedState],
  ])("%s: RenameConflict", async (_, renamed, checked) => {
    const fresh = folder();
    const outcome = await start(fresh, stub, asked, renamed, checked);
    expect(outcome).toMatchObject({
      failure: { _tag: "RenameConflict", renamed },
    });
    expect(bytes(fresh)).toEqual([]);
  });

  it("a journal that holds a log: TargetNotEmpty, and it is left alone", async () => {
    const used = folder();
    await opened(used, stubNotebook(drafts), [later], { snapshotEvery: 1 });
    const was = bytes(used);
    const outcome = await start(used, stub, asked, "import-1", settled);
    expect(outcome).toMatchObject({ failure: { _tag: "TargetNotEmpty" } });
    expect(bytes(used)).toEqual(was);
  });

  it("a refused read: StateUnread, with what the journal said", async () => {
    const fresh = folder();
    const outcome = await start(
      fresh,
      stub,
      asked,
      "import-1",
      settled,
      refuseReads,
    );
    expect(outcome).toMatchObject({
      failure: { _tag: "StateUnread", cause: { cause: readRefused } },
    });
    expect(bytes(fresh)).toEqual([]);
  });

  afterAll(() => expect(stub.calls).toBe(0));
});

it.each([
  true,
  false,
])("startFresh loses the first write's acknowledgement, landed: %s", async (landed) => {
  const stub = stubNotebook(drafts);
  const fresh = folder();
  const asked = new Set(["other"]);
  const checked: State = {
    title: "moved",
    imports: { other: { status: "imported", notes: original } },
  };
  const file = fileJournal(fresh);
  const lost = startFresh(
    openLog(
      {
        ...file,
        append: async (stream, records) => {
          if (landed) await file.append(stream, records);
          return {
            _tag: "journal_io",
            operation: "append",
            message: "acknowledgement lost",
            uncertain: true,
          };
        },
      },
      1,
    ),
    () => {},
    asked,
    "import-1",
    checked,
  );
  const outcome = await Effect.runPromise(
    lost.pipe(
      Effect.provideService(Notebook, stub),
      Effect.scoped,
      Effect.result,
    ),
  );
  await file.close();
  expect(outcome).toMatchObject({
    failure: { _tag: "StoreFailed", operation: "save" },
  });

  // Inspect the same journal: reading it says which of the two happened.
  const was = bytes(fresh);
  const found = await onLog(fresh, (log) => logState(machine, log));
  expect(found).toEqual(landed ? checked : null);
  expect(bytes(fresh)).toEqual(was);

  const again = await start(fresh, stub, asked, "import-1", checked);
  if (landed) {
    expect(again).toMatchObject({ failure: { _tag: "TargetNotEmpty" } });
    expect(bytes(fresh)).toEqual(was);
  } else expect(Result.isSuccess(again)).toBe(true);

  // Either way one log was created, once, and it opens as usual.
  const { records } = await history(fresh);
  expect(records.map(({ record }) => record._tag)).toEqual(["birth"]);
  const { state } = await opened(fresh, stub, [importRequest("other")], {
    snapshotEvery: 1,
  });
  expect(state).toEqual(checked);
  expect(stub.calls).toBe(0);
});

describe("the audit refuses a log it cannot read whole", () => {
  const older = async () => {
    const directory = folder();
    const asked = [importRequest(unsupportedId)];
    await opened(directory, stubNotebook(drafts), asked, {
      snapshotEvery: 1,
      logOf: olderLog,
      loseAck: true,
    });
    return directory;
  };

  it("a refused read", async () => {
    const directory = await older();
    expect(await audit(directory, refuseReads)).toMatchObject({
      failure: { _tag: "StateUnread", cause: { cause: readRefused } },
    });
  });

  // Each edit changes one part of the journal's own bytes.
  it.each([
    [
      "a message of another shape",
      '\\"sources\\":[\\"first\\",\\"second\\"]}}',
      '\\"sources\\":5}}',
    ],
    [
      "a message with no import id",
      '\\"importId\\":\\"__proto__\\",\\"sources\\"',
      '\\"sources\\"',
    ],
    [
      "a message nobody knows",
      '\\"_tag\\":\\"import_requested\\"',
      '\\"_tag\\":\\"import_everything\\"',
    ],
    [
      "a Cmd nobody knows",
      '\\"_tag\\":\\"import_notes_once\\"',
      '\\"_tag\\":\\"import_later\\"',
    ],
    [
      "a checkpoint of another shape",
      '\\"state\\":{\\"title\\":\\"\\",\\"imports\\":{\\"__proto__\\"',
      '\\"state\\":{\\"title\\":7,\\"imports\\":{\\"__proto__\\"',
    ],
    ["a cut record", '\\"seq\\":3', '\\"se'],
  ])("%s", async (_, from, to) => {
    const directory = await older();
    const [name = ""] = readdirSync(directory);
    const text = readFileSync(join(directory, name), "utf8");
    expect(text).toContain(from);
    writeFileSync(join(directory, name), text.replace(from, to));
    const was = bytes(directory);
    expect(await audit(directory)).toMatchObject({
      failure: { _tag: "StateUnread" },
    });
    expect(bytes(directory)).toEqual(was);
  });
});
