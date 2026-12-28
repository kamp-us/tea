/** Journal I/O boundary for the pure durable-log rules. */

import type { Cmd } from "../../pure/core";
import {
  type EventSourcedOptions,
  type FencedStore,
  type LoggedStore,
  type LogMessage,
  type LogRead,
  type LogRecord,
  type LogStep,
  type PersistedLogRecord,
  StoreConflictError,
  schemaMigrate,
} from "../../runtime-types";
import type {
  FencedJournal,
  Journal,
  JournalConflict,
  JournalEntry,
  JournalRead,
  JournalRefusal,
} from "../journal";
import { answeredBy, answerHistory } from "./durable-log/answer-history";
import {
  type CheckpointMetadata,
  checkpointState,
  type DecodedAnchor,
  type DecodedFrame,
  decodeAnchor,
  decodeCheckpoint,
  decodeFrame,
  encodeFrame,
  frameAnchor,
  framePointer,
  integer,
  retainedMessage,
  type StoredAnchor,
} from "./durable-log/codec";

import {
  type DurableView,
  durableView,
  durableViewOf,
  durableWindow,
  logStream,
  type ViewCapable,
  type WindowCapable,
} from "./durable-log/format";
import { decide, type Operation, response } from "./durable-log/operations";
import {
  type Admission,
  type Anchor,
  type Birth,
  type CheckpointBoundary,
  type CheckpointInput,
  emptyProjection,
  type FoldBoundary,
  type FoldInput,
  fold,
  installAnchor,
  installCheckpoint,
  type Projection,
  type SourceCommit,
} from "./durable-log/projection";
import {
  isRefusal,
  type LogRefusal,
  MessageRefusedError,
  type Result,
  refusalMessage,
} from "./durable-log/refusals";
import { logWindowOf } from "./durable-log/window";

type Recovery = "anchored" | "full";

/**
 * A host's own function around each operation of an `eventSourcedStore`: check a lease, open
 * a transaction, retry. It is called once per operation, whether the store answers from memory
 * (`Cmd.answers(ctx).kept`), reads the journal (`logState`, `logOwed`, `logStepCount`,
 * `logBirth`, `readLog`), writes, or repeats a save the log already keeps. Call `operation` and
 * return its result.
 *
 * - `logSteps` is many operations: one finds its start, one reads each page, and one that reads
 *   nothing comes before each step already in memory. None is held while a step is in use.
 * - What it throws reaches the caller as thrown, or as the `cause` of the engine's error. A
 *   throw before `operation` is called does no storage work.
 * - `operation` may be called again after it fails, to retry a write whose reply was lost.
 *   Read the lease again before every retry: an append with a lost reply is found by its
 *   bytes, and another writer that folded the same pending message wrote the same bytes.
 * - A `StoreConflictError` is final. Another writer moved the head, and every retry in that
 *   guard call is refused with the same error.
 * - It refuses a call after it succeeded, and then the whole operation fails: a guard that
 *   undid the write must throw. It refuses once the guard has settled, and the next
 *   operation waits for the last call to end.
 * - One store's operations run one at a time, so its guard is never entered twice at once.
 * - Do not call the guarded store from its own guard: it would wait for itself.
 *
 * @experimental
 */
export type LogGuard = <T>(operation: () => Promise<T>) => Promise<T>;

/** The size of a frame is its UTF-8 bytes, as a journal stores it. */
const utf8 = new TextEncoder();

/** A log store holds messages, not the current State (ADR 0049). */
const notHeld =
  "A log store holds the messages, not the current State: read it with logState(machine, store), run the machine over it and read the runtime's State, or fold the whole log with logUpdates(machine, log)";

export function createLogStore<S, M extends { _tag: string }, C extends Cmd>(
  journal: Journal,
  options: EventSourcedOptions<S, M, C> & {
    readonly fenced?: boolean;
    readonly guard?: LogGuard;
  },
  recovery: Recovery = "anchored",
) {
  type Row = PersistedLogRecord<LogRecord<S, M, C>>;
  type SourcePlace = {
    readonly admission: number;
    readonly commit: number | null;
    readonly appliedCount: number | null;
  };
  type ReadModel = {
    rows: Map<number, Row>;
    admissions: Map<number, SourcePlace>;
    settled: Map<string, number>;
    places: Map<string, SourcePlace>;
    appliedCount: number;
    /** A frame of protocol 4 was read or written: the log holds Cmds in their kept form. */
    kept: boolean;
  };
  const emptyModel = (): ReadModel => ({
    rows: new Map(),
    admissions: new Map(),
    settled: new Map(),
    places: new Map(),
    appliedCount: 0,
    kept: false,
  });
  // Checkpoints copy bytes from storage, never already transformed program values.
  type Stored = { pending: Map<number, unknown>; owed: Map<number, unknown> };
  const emptyStored = (): Stored => ({ pending: new Map(), owed: new Map() });
  const key = logStream(options.key);
  const legacyCheckpointKey = JSON.stringify([
    options.key ?? "default",
    "checkpoint",
  ]);
  const every = options.snapshotEvery ?? 100;
  if (!Number.isSafeInteger(every) || every < 1)
    throw new Error("snapshotEvery must be a positive safe integer");
  const everyBytes = options.snapshotEveryBytes ?? 3_000_000;
  if (!Number.isSafeInteger(everyBytes) || everyBytes < 1)
    throw new Error("snapshotEveryBytes must be a positive safe integer");
  const checkpoints = recovery === "full" ? new Map<number, S>() : undefined;
  let projection: Projection<S, M, C> = emptyProjection();
  let readModel = emptyModel();
  let stored = emptyStored();
  let checkpointWanted = false;
  let checkpointAt = 0;
  let expected: number | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const { guard } = options;
  /** The append that failed in this slot, the head it expected, and whether it can have landed. */
  let unsettled:
    | {
        readonly after: number;
        readonly batch: readonly string[];
        readonly uncertain: boolean;
      }
    | undefined;
  /**
   * Before a guard runs a failed operation again: the journal holds what it held before the
   * failed append, or that and an append whose outcome was unknown. Any other head is a
   * rival's, and is never adopted. Equal bytes alone prove nothing: a rival's wake folds the
   * same pending message to the same frame.
   */
  const recoverOwnAppend = async (): Promise<void> => {
    if (unsettled === undefined) return;
    const { after, batch, uncertain } = unsettled;
    const { head, entries } = await readOf(key, after);
    const landed =
      uncertain &&
      head === after + batch.length &&
      batch.every((bytes, i) => entries[i]?.record === bytes);
    if (head === after || landed) {
      await read();
      if (expected === head) {
        unsettled = undefined;
        return;
      }
      loaded = false;
    }
    edge({ _tag: "journal_conflict", expected: after, head });
  };
  const guarded = async <T>(use: () => Promise<T>): Promise<T> => {
    if (guard === undefined) return use();
    unsettled = undefined;
    let settled = false;
    let succeeded = false;
    let again: Error | undefined;
    let conflict: StoreConflictError | undefined;
    let running: Promise<unknown> = Promise.resolve();
    try {
      const result = await guard(() => {
        if (settled)
          return Promise.reject(
            new Error("A log store's guard ran its operation after it settled"),
          );
        const next = running.then(async () => {
          if (succeeded) {
            again = new Error(
              "A log store's guard ran its operation again after it succeeded",
            );
            throw again;
          }
          // Another writer moved the log. That is final: the same refusal answers every retry.
          if (conflict !== undefined) throw conflict;
          try {
            await recoverOwnAppend();
            const value = await use();
            succeeded = true;
            return value;
          } catch (error) {
            if (error instanceof StoreConflictError) conflict = error;
            throw error;
          }
        });
        running = next.catch(() => {});
        return next;
      });
      // It may have undone the first success, so that result is not passed on either.
      if (again !== undefined) throw again;
      return result;
    } finally {
      // The slot stays taken until the work the guard started is over, even when it gave up.
      settled = true;
      await running;
    }
  };
  const serial = <T>(use: () => Promise<T>): Promise<T> => {
    const next = tail.then(async () => {
      const head = expected;
      try {
        return await guarded(use);
      } catch (error) {
        // The guard may have undone what its operation read or wrote (a rolled-back transaction).
        if (guard !== undefined && expected !== head) loaded = false;
        throw error;
      }
    });
    tail = next.catch(() => {});
    return next;
  };
  /** A read that never touches the writer's view: guarded in its slot, and free without a guard. */
  const inspect = <T>(use: () => Promise<T>): Promise<T> =>
    guard === undefined ? use() : serial(use);
  let loaded = false;

  const requireValue = <T>(result: Result<T>): T => {
    if (result._tag !== "ok") throw new Error(refusalMessage(result));
    return result.value;
  };
  const requireVerb = <T>(result: T | LogRefusal): T => {
    if (isRefusal(result)) throw new Error(refusalMessage(result));
    return result;
  };
  const indexPlace = (id: string, place: SourcePlace): void => {
    readModel.places.set(id, place);
    readModel.admissions.set(place.admission, place);
  };
  const admissionAt = (seq: number): Admission<M> | null => {
    const row = readModel.rows.get(seq);
    return row?.record._tag === "message"
      ? { seq: row.seq, record: row.record }
      : null;
  };
  const admittedAs = (id: string): Admission<M> | null => {
    const place = readModel.places.get(id);
    return (
      (place === undefined ? null : admissionAt(place.admission)) ??
      history.find(id)
    );
  };
  const sourceCommitAt = (seq: number | null): SourceCommit<S, M, C> | null => {
    const record = seq === null ? undefined : readModel.rows.get(seq)?.record;
    return record?._tag === "applied" || record?._tag === "receipt"
      ? record
      : null;
  };
  const checkpointSource = (through: number): CheckpointBoundary<S, M, C> => {
    const admission = admissionAt(through);
    if (admission === null) return null;
    const place = readModel.admissions.get(through);
    return place === undefined
      ? null
      : {
          admission,
          committed: sourceCommitAt(place.commit),
          appliedCount: place.appliedCount,
        };
  };
  const boundary: FoldBoundary<S> = {
    decodeCheckpointState: (rawState) =>
      checkpointState(rawState, options.state),
  };
  const checkpointInput = (
    metadata: CheckpointMetadata | null,
  ): CheckpointInput<S, M, C> | null =>
    metadata === null
      ? null
      : { ...metadata, source: checkpointSource(metadata.through) };

  const settledAfter = (): readonly (readonly [string, number])[] => {
    const closed = [...readModel.places].flatMap(([id, place]) =>
      place.commit === null ? [] : [[id, place.commit] as const],
    );
    return [...readModel.settled, ...closed].slice(
      -Math.max(every, closed.length),
    );
  };

  const indexRecord = (
    row: Row,
    storedRecord: Readonly<Record<string, unknown>>,
  ): Admission<M> | null => {
    type Cases = {
      [K in LogRecord<S, M, C>["_tag"]]: (
        record: Extract<LogRecord<S, M, C>, { _tag: K }>,
      ) => Admission<M> | null;
    };
    const commitment = (record: SourceCommit<S, M, C>): null => {
      const place = readModel.places.get(record.sourceId);
      if (place !== undefined)
        indexPlace(record.sourceId, {
          ...place,
          commit: row.seq,
          appliedCount: readModel.appliedCount,
        });
      return null;
    };
    const keepWork = (record: { readonly owed: readonly { id: number }[] }) => {
      const written = storedRecord.owed as readonly unknown[];
      record.owed.forEach(({ id }, i) => {
        stored.owed.set(id, written[i]);
      });
    };
    const index = {
      birth: (record) => {
        keepWork(record);
        return null;
      },
      message: (record) => {
        const previous = readModel.places.get(record.id);
        indexPlace(record.id, {
          admission: row.seq,
          commit: null,
          appliedCount: null,
        });
        stored.pending.set(row.seq, storedRecord);
        return previous === undefined || previous.commit !== null
          ? null
          : admissionAt(previous.admission);
      },
      applied: (record) => {
        readModel.appliedCount += 1;
        keepWork(record);
        return commitment(record);
      },
      receipt: commitment,
      confirmed: () => null,
    } satisfies Cases;
    const previous = index[row.record._tag](row.record as never);
    readModel.rows.set(row.seq, row);
    return previous;
  };
  const add = (
    frame: DecodedFrame<S, M, C>,
    bytes: number,
  ): FoldInput<S, M, C> => {
    if (frame.protocol === 4) readModel.kept = true;
    const input = {
      row: frame.row,
      bytes,
      storedState: frame.storedState,
      stored: indexRecord(frame.row, frame.storedRecord),
    };
    if (frame.snapshot._tag !== "ok")
      return { ...input, snapshot: null, checkpointRefusal: frame.snapshot };
    return { ...input, snapshot: checkpointInput(frame.snapshot.value) };
  };
  const apply = (inputs: Iterable<FoldInput<S, M, C> | LogRefusal>): void => {
    [projection] = requireVerb(
      fold(projection, inputs, boundary, ({ through, state }) => {
        checkpoints?.set(through, state);
      }),
    );
  };
  const acceptLegacyCheckpoint = (bytes: string): void => {
    const checkpoint = checkpointInput(requireValue(decodeCheckpoint(bytes)));
    const next = requireVerb(
      installCheckpoint(projection, checkpoint, boundary),
    );
    // Full reads retain older sibling checkpoints for history as well.
    if (checkpoints !== undefined && checkpoint !== null) {
      const historical =
        next === projection &&
        checkpoint.through < (projection.snapshot?.through ?? 0)
          ? requireVerb(
              installCheckpoint(
                { ...projection, snapshot: null },
                checkpoint,
                boundary,
              ),
            )
          : next;
      if (historical !== projection && historical.snapshot !== null)
        checkpoints.set(historical.snapshot.through, historical.snapshot.state);
    }
    projection = next;
  };
  const edge = (refusal: JournalRefusal | JournalConflict): never => {
    if (refusal._tag === "journal_conflict") {
      const error = new StoreConflictError(refusal.expected, refusal.head);
      Object.assign(error, { cause: refusal, uncertain: false });
      throw error;
    }
    throw new Error(refusal.message, { cause: refusal });
  };
  const accept = (entries: readonly JournalEntry[]): void => {
    function* inputs(): Generator<FoldInput<S, M, C> | LogRefusal> {
      for (const entry of entries) {
        const frame = decodeFrame(entry.record, options);
        if (frame._tag !== "ok") {
          yield frame;
          return;
        }
        if (frame.value.row.seq !== entry.seq) {
          yield { _tag: "invalid_ordering" };
          return;
        }
        yield add(frame.value, utf8.encode(entry.record).byteLength);
      }
    }
    apply(inputs());
  };
  const resetModel = (): void => {
    projection = emptyProjection();
    readModel = emptyModel();
    stored = emptyStored();
    floor = { at: 0, high: 0 };
    checkpoints?.clear();
  };
  const trim = (
    through: number,
    keep: ReadonlySet<number>,
    { settled, high }: StoredAnchor,
  ): void => {
    history.dropped(
      (function* () {
        for (const { admission } of readModel.places.values()) {
          const row = admissionAt(admission);
          if (admission < through && row !== null) yield row;
        }
      })(),
      through,
      high,
    );
    floor = { at: through, high };
    readModel.settled = new Map(settled.map(({ id, seq }) => [id, seq]));
    const gone = (seq: number) => seq < through && !keep.has(seq);
    for (const seq of readModel.rows.keys())
      if (gone(seq)) readModel.rows.delete(seq);
    for (const [id, place] of readModel.places)
      if (gone(place.admission)) readModel.places.delete(id);
    for (const seq of readModel.admissions.keys())
      if (gone(seq)) readModel.admissions.delete(seq);
    for (const seq of stored.pending.keys())
      if (gone(seq)) stored.pending.delete(seq);
    const owed = new Set(projection.owed.map(({ id }) => id));
    for (const id of stored.owed.keys())
      if (!owed.has(id)) stored.owed.delete(id);
  };
  const install = (a: DecodedAnchor<M, C>, version: number): void => {
    projection = requireVerb(installAnchor<S, M, C>(a, version));
    floor = { at: version + 1, high: a.high };
    readModel.appliedCount = a.applied;
    readModel.settled = new Map(a.settled.map(({ id, seq }) => [id, seq]));
    a.pending.forEach((admission, i) => {
      readModel.rows.set(admission.seq, admission);
      indexPlace(admission.record.id, {
        admission: admission.seq,
        commit: null,
        appliedCount: null,
      });
      stored.pending.set(admission.seq, a.stored.pending[i]?.record);
    });
    a.owed.forEach(({ id }, i) => {
      stored.owed.set(id, a.stored.owed[i]);
    });
  };
  const adopt = (entries: readonly JournalEntry[]): boolean => {
    const entry = entries[0];
    const raw = entry === undefined ? undefined : frameAnchor(entry.record);
    if (entry === undefined || raw === undefined) return false;
    try {
      install(requireValue(decodeAnchor(raw, options)), entry.seq - 1);
      accept(entries);
      // The anchor starts with no State; the checkpoint's own State must decode.
      if (
        readModel.rows.get(entry.seq)?.record._tag === "applied" &&
        projection.snapshot !== null
      ) {
        checkpointAt = entry.seq;
        return true;
      }
    } catch {}
    resetModel();
    return false;
  };
  const readOf = async (
    stream: string,
    after: number,
  ): Promise<JournalRead> => {
    const result = await journal.read(stream, after);
    if (result._tag !== "read") edge(result);
    return result as JournalRead;
  };
  /** The checkpoint this view starts at, or 0 for one that holds the log from its birth. */
  let floor = { at: 0, high: 0 };
  const history = answerHistory<M>({
    journal,
    read: (after, limit) =>
      inspect(async () => {
        const result = await journal.read(key, after, limit);
        if (result._tag !== "read") return edge(result);
        return result.entries;
      }),
    decode: (entry) => {
      const { row } = requireValue(decodeFrame(entry.record, options));
      if (row.record._tag !== "message" || row.seq !== entry.seq)
        throw new Error(`The log's frame ${entry.seq} is out of order`);
      return { seq: row.seq, record: row.record };
    },
    floor: () => floor,
    owed: () => new Set(projection.owed.map(({ id }) => id)),
  });
  const read = async (): Promise<void> => {
    if (loaded) return;
    try {
      resetModel();
      checkpointAt = 0;
      let window: JournalRead | undefined;
      if (recovery === "anchored") {
        const head = await readOf(key, Number.MAX_SAFE_INTEGER);
        if (head.head === 0) window = head;
        else {
          const newest = await readOf(key, head.head - 1);
          const at = framePointer(newest.entries.at(-1)?.record);
          if (at !== undefined && at <= newest.head) {
            const from =
              at === newest.head ? newest : await readOf(key, at - 1);
            if (adopt(from.entries)) window = from;
          }
        }
      }
      if (window === undefined || projection.version === 0) {
        window ??= await readOf(key, 0);
        accept(window.entries);
        const legacy = await readOf(legacyCheckpointKey, 0);
        for (const entry of legacy.entries)
          acceptLegacyCheckpoint(entry.record);
      }
      expected = window.head;
      loaded = true;
    } catch (error) {
      loaded = false;
      throw error;
    }
  };

  type Input =
    | LogStep<S, M, C>
    | Omit<Extract<Operation<S, M, C>, { _tag: "checkpoint" }>, "requested">
    | Extract<Operation<S, M, C>, { _tag: "confirm_effect" }>
    | Omit<
        Extract<Operation<S, M, C>, { _tag: "append_message" }>,
        "stored" | "settled"
      >;
  const appendOf = (message: LogMessage<M>) => ({
    _tag: "append_message" as const,
    message,
    stored: admittedAs(message.id),
    settled: readModel.settled.has(message.id),
  });
  const policy = { snapshotEvery: every, snapshotEveryBytes: everyBytes };
  const operation = async (input: Input): Promise<Operation<S, M, C>> => {
    type Cases = {
      [K in Input["_tag"]]: (
        input: Extract<Input, { _tag: K }>,
      ) => Operation<S, M, C> | Promise<Operation<S, M, C>>;
    };
    const sourceCommit = async (
      sourceId: string,
    ): Promise<SourceCommit<S, M, C> | null> => {
      const place = readModel.places.get(sourceId);
      const seq =
        place === undefined ? readModel.settled.get(sourceId) : place.commit;
      if (seq === undefined || seq === null) return null;
      const retained = sourceCommitAt(seq);
      if (retained !== null) return retained;
      const read = await readOf(key, seq - 1);
      const entry = read.entries[0];
      if (entry?.seq !== seq)
        throw new Error("A retained commitment is missing");
      const record = requireValue(decodeFrame(entry.record, options)).row
        .record;
      if (
        (record._tag !== "applied" && record._tag !== "receipt") ||
        record.sourceId !== sourceId
      )
        throw new Error("Invalid retained commitment");
      return record;
    };
    const facts = {
      append_message: (op) => appendOf(op.message),
      birth: (step) => {
        const record = readModel.rows.get(1)?.record;
        const committed: Birth<S, M, C> | null =
          record?._tag === "birth" ? record : null;
        return {
          _tag: "birth",
          step,
          committed,
          provenance: options.provenance,
        };
      },
      applied: async (step) => ({
        _tag: "applied",
        step,
        committed: await sourceCommit(step.sourceId),
        manual: checkpointWanted,
      }),
      receipt: async (step) => ({
        _tag: "receipt",
        step,
        committed: await sourceCommit(step.sourceId),
      }),
      confirm_effect: (op) => ({
        _tag: "confirm_effect",
        id: requireValue(integer(op.id, 1)),
      }),
      checkpoint: () => ({ _tag: "checkpoint", requested: checkpointWanted }),
    } satisfies Cases;
    return facts[input._tag](input as never);
  };
  const storedAnchor = (anchor: Anchor): StoredAnchor => {
    const form = (map: ReadonlyMap<number, unknown>, id: number): unknown => {
      if (!map.has(id))
        throw new Error("A checkpoint's stored form is missing");
      return map.get(id);
    };
    return {
      applied: anchor.applied,
      baseline: anchor.baseline,
      through: anchor.through,
      high: anchor.high,
      pending: anchor.pending.map((seq) => ({
        seq,
        record: form(stored.pending, seq),
      })),
      owed: anchor.owed.map((id) => form(stored.owed, id)),
      settled: settledAfter().map(([id, seq]) => ({ id, seq })),
    };
  };
  const mutate = async <K extends Input["_tag"]>(
    input: Input & { readonly _tag: K },
  ) => {
    await read();
    const before = projection;
    const op = (await operation(input)) as Operation<S, M, C> & {
      readonly _tag: K;
    };
    const [, writes] = requireVerb(decide(projection, op, policy));
    const prepareResponse = (row: Row | null) => {
      const reply = structuredClone(
        requireVerb(response<S, M, C, K>(before, op, row, writes)),
      );
      // A step whose frame holds the latest checkpoint answers with the State a wake
      // decodes there, so live continues from it (ADR 0049); a repeat answers alike.
      // Only an applied step's frame carries a checkpoint, whatever the repeat asks.
      const source =
        "sourceId" in input && typeof input.sourceId === "string"
          ? readModel.places.get(input.sourceId)
          : undefined;
      if (
        source !== undefined &&
        projection.snapshot !== null &&
        projection.snapshot.through === source.admission
      )
        Object.assign(reply as object, {
          state: structuredClone(projection.snapshot.state),
        });
      return reply;
    };
    const requireFrame = <T>(result: Result<T>): T => {
      if (result._tag !== "ok" && input._tag === "append_message")
        throw new MessageRefusedError(refusalMessage(result));
      return requireValue(result);
    };
    let writeStarted = false;
    let uncertain = true;
    let batch: [string, ...string[]] | undefined;
    const after = projection.version;
    try {
      let newest = checkpointAt;
      let stamped: StoredAnchor | undefined;
      // A log that holds a kept Cmd stays protocol 4 (see `encodeFrame`).
      const kept = readModel.kept || ("kept" in input && input.kept === true);
      const frames = writes.map((write, i) => {
        const seq = projection.version + 1 + i;
        if (write.checkpoint !== null) {
          newest = seq;
          stamped = storedAnchor(write.checkpoint.anchor);
        }
        return requireFrame(
          encodeFrame(
            write.record,
            seq,
            write.checkpoint === null || stamped === undefined
              ? null
              : {
                  through: write.checkpoint.through,
                  anchor: stamped,
                  state: write.checkpoint.state,
                },
            newest === 0 ? null : newest,
            options,
            kept,
          ),
        );
      });
      const first = frames[0];
      if (!first) return prepareResponse(null);
      // Refuse an unbuildable response before starting the append.
      prepareResponse(first.row);
      batch = [first.bytes, ...frames.slice(1).map((frame) => frame.bytes)];
      writeStarted = true;
      const ack =
        options.fenced === true
          ? await (journal as FencedJournal).appendFenced(
              key,
              batch,
              expected ?? 0,
            )
          : await journal.append(key, batch);
      if (ack._tag === "journal_io") uncertain = ack.uncertain;
      if (ack._tag !== "appended") edge(ack);
      if (ack._tag !== "appended") throw new Error("unreachable");
      expected = ack.head;
      accept(ack.entries);
      const written = readModel.rows.get(ack.head) ?? null;
      const checkpoint = writes.find(
        (write) => write.checkpoint !== null,
      )?.checkpoint;
      if (checkpoint && stamped) {
        checkpointWanted = false;
        checkpointAt = newest;
        if (recovery === "anchored")
          trim(newest, new Set(checkpoint.anchor.pending), stamped);
      }
      return prepareResponse(written);
    } catch (error) {
      if (guard !== undefined && batch !== undefined)
        unsettled = { after, batch, uncertain };
      if (writeStarted) loaded = false;
      throw error;
    }
  };

  /**
   * Run `use` over all the log keeps for the delivery this id answers. The one owner of an
   * answer behind a checkpoint: every read, decision and write that meets one goes through
   * here, whoever looked before. `use` runs first over what is in view, and only an answer
   * it does not find there (`missing`) is looked for further back.
   */
  const recalling = async <T>(
    inputId: string,
    use: () => Promise<T>,
    missing: (found: T) => boolean,
  ): Promise<T> => {
    const found = await use();
    const delivery = missing(found) ? answeredBy(inputId) : undefined;
    if (delivery === undefined || !history.lost(delivery)) return found;
    await history.load(delivery);
    return use();
  };
  // Keep these reads in the same serial slot as mutations, so preview and write share the index.
  const reads = durableViewOf<S, M, C>((use) =>
    serial(async () => {
      await read();
      return use({
        projection,
        admitted: (id) => admittedAs(id)?.record ?? null,
      });
    }),
  );
  const view: DurableView<S, M, C> = {
    ...reads,
    admitted: (inputId) =>
      recalling(
        inputId,
        () => reads.admitted(inputId),
        (found) => found === null,
      ),
    // Still owed as far as the view goes: a first reply behind a checkpoint decides otherwise.
    answer: (id, inputId) =>
      recalling(
        inputId,
        () => reads.answer(id, inputId),
        (decision) => decision._tag === "owed",
      ),
    // Inspect in a fresh anchored view without invalidating the writer's fence.
    // The guard runs once, here, and in the writer's slot, so it never overlaps itself.
    retained: (msg) => {
      const read = retainedMessage(options.message, msg);
      return read._tag === "ok" ? structuredClone(read.value) : undefined;
    },
    recoverCurrent: () =>
      inspect(() =>
        createLogStore(journal, { ...options, guard: undefined }).store[
          durableView
        ].recover(),
      ),
    ...(guard === undefined
      ? {}
      : {
          check: () => serial(async () => {}),
          keeps: (message: LogMessage<M>) => {
            if (!loaded) return false;
            const verb = decide(projection, appendOf(message), policy);
            return !isRefusal(verb) && verb[1].length === 0;
          },
        }),
  };
  const readFull = async (): Promise<LogRead<S, M, C>> => {
    await read();
    return {
      version: projection.version,
      records: [...readModel.rows.values()],
      snapshot: projection.snapshot,
      ...(checkpoints === undefined
        ? {}
        : {
            checkpoints: [...checkpoints]
              .sort(([a], [b]) => a - b)
              .map(([through, state]) => ({ through, state })),
          }),
      timers: projection.timers,
    };
  };
  const store: LoggedStore<S, M, C> &
    ViewCapable<S, M, C> &
    WindowCapable<S, M, C> = {
    [durableView]: view,
    [durableWindow]: logWindowOf(journal, key, options, inspect),
    logged: true,
    async load() {
      throw new Error(notHeld);
    },
    async save() {
      throw new Error("Logged State can only change through commitStep");
    },
    migrate: schemaMigrate(options.state),
    readLog() {
      return serial(async () =>
        structuredClone(
          await createLogStore(journal, options, "full").readFull(),
        ),
      );
    },
    async appendMessage(message) {
      // An answer meets the first one, however old that is, before anything is written.
      if (answeredBy(message.id) !== undefined)
        await recalling(
          message.id,
          async () => {
            if (!loaded) await serial(read);
            return admittedAs(message.id);
          },
          (found) => found === null,
        );
      return serial(() => mutate({ _tag: "append_message", message }));
    },
    async commitStep(step) {
      return serial(() => mutate(step));
    },
    async confirmEffect(id) {
      return serial(() => mutate({ _tag: "confirm_effect", id }));
    },
    async checkpoint() {
      return serial(async () => {
        const requested = await mutate({ _tag: "checkpoint" });
        if (requested) checkpointWanted = true;
        return requested;
      });
    },
  };
  return {
    store:
      options.fenced === true
        ? Object.assign(store, {
            fenced: true as const,
            async loadFenced() {
              throw new Error(notHeld);
            },
            async saveFenced() {
              throw new Error(
                "Logged State can only change through commitStep",
              );
            },
          })
        : store,
    readFull,
    held: () => ({
      records: readModel.rows.size,
      places: readModel.places.size,
      settled: readModel.settled.size,
    }),
    // Fixture inspection uses the production recovery path.
    inspect: (seed?: {
      entries: readonly JournalEntry[];
      checkpoint?: string;
    }) => {
      if (seed) {
        try {
          if (!loaded) {
            resetModel();
            checkpointAt = 0;
            const at = framePointer(seed.entries.at(-1)?.record);
            if (
              recovery !== "anchored" ||
              at === undefined ||
              !adopt(seed.entries.slice(at - 1))
            ) {
              accept(seed.entries);
              if (seed.checkpoint) acceptLegacyCheckpoint(seed.checkpoint);
            }
            loaded = true;
            expected = projection.version;
          } else
            accept(
              seed.entries.filter((entry) => entry.seq > projection.version),
            );
        } catch (error) {
          loaded = false;
          throw error;
        }
      }
      return structuredClone({
        projection,
        readModel: {
          records: [...readModel.rows.values()],
          places: readModel.places,
          admissions: readModel.admissions,
          settled: readModel.settled,
          appliedCount: readModel.appliedCount,
        },
      });
    },
  };
}

/**
 * Plain journal-backed stores require one active writer per stream throughout the loaded activation; concurrent plain writers can corrupt history.
 *
 * Build an engine-facing durable log from opaque journal storage and schemas.
 * Opt into fencing explicitly with a FencedJournal and `{ fenced: true }`.
 * A `guard` runs around every operation, those answered from memory included; pass one
 * instead of wrapping the store's methods. See {@link LogGuard}.
 * The caller owns the journal and closes it after the activation ends.
 *
 * @experimental
 */
export function eventSourcedStore<S, M extends { _tag: string }, C extends Cmd>(
  journal: FencedJournal,
  options: EventSourcedOptions<S, M, C> & {
    readonly fenced: true;
    readonly guard?: LogGuard;
  },
): LoggedStore<S, M, C> & FencedStore<S>;
export function eventSourcedStore<S, M extends { _tag: string }, C extends Cmd>(
  journal: Journal,
  options: EventSourcedOptions<S, M, C> & {
    readonly fenced?: false;
    readonly guard?: LogGuard;
  },
): LoggedStore<S, M, C>;
export function eventSourcedStore<S, M extends { _tag: string }, C extends Cmd>(
  journal: Journal,
  options: EventSourcedOptions<S, M, C> & {
    readonly fenced?: boolean;
    readonly guard?: LogGuard;
  },
): LoggedStore<S, M, C> | (LoggedStore<S, M, C> & FencedStore<S>) {
  return createLogStore(journal, options).store;
}
