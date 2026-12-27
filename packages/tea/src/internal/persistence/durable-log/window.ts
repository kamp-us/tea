/** A read of a log's rows that starts at a checkpoint and holds a few frames, never the log. */
import type {
  EventSourcedOptions,
  LogMessage,
  LogRecord,
} from "../../../runtime-types";
import type { Journal, JournalRead } from "../../journal";
import {
  type CheckpointMetadata,
  checkpointState,
  decodeAnchor,
  decodeFrame,
  frameAnchor,
  framePointer,
  integer,
} from "./codec";
import { refusalMessage } from "./refusals";

/** Frames read at once. A checkpoint frame holds a State, so a page stays small. */
const PAGE = 4;
const utf8 = new TextEncoder();

export type WindowRow<S, M, C> = {
  readonly seq: number;
  readonly record: LogRecord<S, M, C>;
  /** UTF-8 bytes the journal holds for this frame. */
  readonly bytes: number;
  /** UTF-8 bytes of the message frame this row admits or settles; 0 for any other row. */
  readonly messageBytes: number;
  /** The State a checkpoint on this frame holds, decoded; `null` when the schema rejects it. */
  readonly checkpoint: { readonly through: number; readonly state: S } | null;
};

/**
 * Rows from the newest usable checkpoint that starts at or before a step, in journal order.
 * `applied` steps came before the first row; `pending` messages were admitted before it
 * and are settled by it or by a row after it.
 */
export type StepWindow<S, M, C> = {
  readonly applied: number;
  readonly pending: readonly {
    readonly seq: number;
    readonly record: LogMessage<M>;
  }[];
  /** One store operation per page. Its rows are in memory, so using them holds nothing. */
  readonly pages: AsyncGenerator<Iterable<WindowRow<S, M, C>>>;
  /** Run the store's guard over nothing, before a step that needs no new page is given. */
  readonly check: () => Promise<void>;
};

/** The step counter a checkpoint frame's anchor holds: steps applied before that frame. */
function appliedBefore(anchor: unknown): number | undefined {
  if (typeof anchor !== "object" || anchor === null) return undefined;
  const applied = integer((anchor as { applied?: unknown }).applied);
  return applied._tag === "ok" ? applied.value : undefined;
}

/** What a store reads of its journal without reading the log. */
export type LogWindow<S, M, C> = {
  /** Rows from the newest usable checkpoint at or before a step; `null` for an empty log. */
  readonly steps: (fromStep: number) => Promise<StepWindow<S, M, C> | null>;
  /** The log's first frame, read alone; `null` when the log has no birth. */
  readonly birth: () => Promise<{
    readonly state: S;
    readonly provenance: unknown;
    readonly bytes: number;
  } | null>;
};

/** `operate` runs one read as one operation of the store: in its slot, inside its guard. */
export function logWindowOf<S, M, C>(
  journal: Journal,
  key: string,
  options: EventSourcedOptions<S, M, C>,
  operate: <T>(use: () => Promise<T>) => Promise<T>,
): LogWindow<S, M, C> {
  const readOf = async (after: number, limit: number): Promise<JournalRead> => {
    const result = await journal.read(key, after, limit);
    if (result._tag !== "read")
      throw new Error(result.message, { cause: result });
    return { ...result, entries: result.entries.slice(0, limit) };
  };
  const frameAt = async (seq: number): Promise<string | undefined> => {
    const entry = (await readOf(seq - 1, 1)).entries[0];
    return entry?.seq === seq ? entry.record : undefined;
  };
  // A frame never changes once written, so what the walk learns of one is kept for the next read.
  const links = new Map<
    number,
    {
      readonly pointer: number | undefined;
      readonly applied: number | undefined;
    }
  >();
  const linkAt = async (seq: number) => {
    const known = links.get(seq);
    if (known !== undefined) return known;
    const record = await frameAt(seq);
    const link = {
      pointer: framePointer(record),
      applied: appliedBefore(
        record === undefined ? undefined : frameAnchor(record),
      ),
    };
    if (record !== undefined) links.set(seq, link);
    return link;
  };
  /** As the full fold has it, a State the schema rejects is no State point (ADR 0049). */
  const statePoint = (snapshot: CheckpointMetadata | null) => {
    if (snapshot === null) return null;
    const held = checkpointState(snapshot.rawState, options.state);
    return held._tag === "decoded"
      ? { through: snapshot.through, state: held.state }
      : null;
  };
  /** Whether a fold can start at this frame. Damage is refused by the rows, which cross it. */
  const startsFold = (record: string): boolean => {
    const frame = decodeFrame(record, options);
    return (
      frame._tag === "ok" &&
      frame.value.snapshot._tag === "ok" &&
      statePoint(frame.value.snapshot.value) !== null
    );
  };
  const checkpointBefore = async (head: number, fromStep: number) => {
    let at = (await linkAt(head)).pointer;
    while (at !== undefined) {
      const { applied } = await linkAt(at);
      if (applied !== undefined && applied < fromStep) {
        const record = await frameAt(at);
        if (record !== undefined && startsFold(record)) {
          const anchor = decodeAnchor(frameAnchor(record), options);
          if (anchor._tag === "ok") return { seq: at, anchor: anchor.value };
        }
      }
      const earlier: number | undefined =
        at > 1 ? (await linkAt(at - 1)).pointer : undefined;
      at = earlier !== undefined && earlier < at ? earlier : undefined;
    }
    return null;
  };
  function* rowsOf(
    entries: JournalRead["entries"],
    admitted: Map<string, number>,
  ): Generator<WindowRow<S, M, C>> {
    for (const entry of entries) {
      const frame = decodeFrame(entry.record, options);
      if (frame._tag !== "ok")
        throw new Error(
          `The log's frame ${entry.seq} cannot be read: ${refusalMessage(frame)}`,
        );
      if (frame.value.row.seq !== entry.seq)
        throw new Error(`The log's frame ${entry.seq} is out of order`);
      const record = frame.value.row.record;
      const bytes = utf8.encode(entry.record).byteLength;
      let messageBytes = 0;
      if (record._tag === "message") {
        admitted.set(record.id, bytes);
        messageBytes = bytes;
      } else if (record._tag === "applied" || record._tag === "receipt") {
        messageBytes = admitted.get(record.sourceId) ?? 0;
        admitted.delete(record.sourceId);
      }
      const snapshot = frame.value.snapshot;
      if (snapshot._tag !== "ok")
        throw new Error(
          `The log's checkpoint at frame ${entry.seq} cannot be read: ${refusalMessage(snapshot)}`,
        );
      yield {
        seq: entry.seq,
        record,
        bytes,
        messageBytes,
        checkpoint: statePoint(snapshot.value),
      };
    }
  }
  async function* pagesFrom(
    after: number,
    admitted: Map<string, number>,
  ): AsyncGenerator<Iterable<WindowRow<S, M, C>>> {
    for (;;) {
      const from = after;
      const page = await operate(() => readOf(from, PAGE));
      yield rowsOf(page.entries, admitted);
      after = page.entries.at(-1)?.seq ?? after;
      if (page.entries.length === 0 || after >= page.head) return;
    }
  }
  const check = () => operate(async () => {});
  const steps = async (fromStep: number) => {
    const head = (await readOf(Number.MAX_SAFE_INTEGER, 1)).head;
    if (head === 0) return null;
    const start = fromStep <= 1 ? null : await checkpointBefore(head, fromStep);
    const admitted = new Map<string, number>();
    if (start === null)
      return {
        applied: 0,
        pending: [],
        pages: pagesFrom(0, admitted),
        check,
      };
    for (const { seq, record } of start.anchor.pending) {
      const frame = await frameAt(seq);
      admitted.set(
        record.id,
        frame === undefined ? 0 : utf8.encode(frame).byteLength,
      );
    }
    return {
      applied: start.anchor.applied,
      pending: start.anchor.pending,
      pages: pagesFrom(start.seq - 1, admitted),
      check,
    };
  };
  const birth = async () => {
    const entry = (await readOf(0, 1)).entries[0];
    if (entry === undefined) return null;
    const frame = decodeFrame(entry.record, options);
    if (frame._tag !== "ok")
      throw new Error(
        `The log's frame ${entry.seq} cannot be read: ${refusalMessage(frame)}`,
      );
    const record = frame.value.row.record;
    return record._tag === "birth"
      ? {
          state: record.state,
          provenance: record.provenance,
          bytes: utf8.encode(entry.record).byteLength,
        }
      : null;
  };
  return {
    steps: (fromStep) => operate(() => steps(fromStep)),
    birth: () => operate(birth),
  };
}
