/** A read of a log's rows that starts at a checkpoint and holds a few frames, never the log. */
import type {
  EventSourcedOptions,
  LogMessage,
  LogRecord,
} from "../../../runtime-types";
import type { Journal, JournalRead } from "../../journal";
import {
  checkpointState,
  type DecodedAnchor,
  decodeAnchor,
  decodeFrame,
  frameAnchor,
  framePointer,
  integer,
} from "./codec";
import { fold, installAnchor } from "./projection";
import { isRefusal, type LogRefusal, refusalMessage } from "./refusals";

/** Frames read at once. A checkpoint frame holds a State, so a page stays small. */
const PAGE = 4;
const utf8 = new TextEncoder();

/** An admitted message not yet committed: where it is, and the bytes the journal holds for it. */
type Admitted = { readonly seq: number; readonly bytes: number };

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
  const decodeCheckpointState = (rawState: unknown) =>
    checkpointState(rawState, options.state);
  /**
   * The anchor of a checkpoint a fold can start at, held to the rules a wake adopts one by.
   * Damage in the frame itself is refused by the rows, which cross it from an earlier start.
   */
  const startOf = (record: string, at: number): DecodedAnchor<M, C> | null => {
    const frame = decodeFrame(record, options);
    if (frame._tag !== "ok" || frame.value.snapshot._tag !== "ok") return null;
    const { row, storedState, snapshot } = frame.value;
    const anchor = decodeAnchor(frameAnchor(record), options);
    if (anchor._tag !== "ok") return null;
    const before = installAnchor<S, M, C>(anchor.value, at - 1);
    const source = anchor.value.pending[0];
    if (
      isRefusal(before) ||
      source === undefined ||
      row.record._tag !== "applied" ||
      snapshot.value?.through !== source.seq
    )
      return null;
    const after = fold(
      before,
      [
        {
          row,
          bytes: 0,
          storedState,
          stored: null,
          snapshot: {
            ...snapshot.value,
            source: {
              admission: source,
              committed: row.record,
              appliedCount: anchor.value.applied + 1,
            },
          },
        },
      ],
      { decodeCheckpointState },
    );
    // As the full fold has it, a State the schema rejects is no State point (ADR 0049).
    return isRefusal(after) || after[0].snapshot === null ? null : anchor.value;
  };
  const checkpointBefore = async (head: number, fromStep: number) => {
    let at = (await linkAt(head)).pointer;
    while (at !== undefined) {
      const { applied } = await linkAt(at);
      if (applied !== undefined && applied < fromStep) {
        const record = await frameAt(at);
        const anchor = record === undefined ? null : startOf(record, at);
        if (anchor !== null) return { seq: at, anchor };
      }
      const earlier: number | undefined =
        at > 1 ? (await linkAt(at - 1)).pointer : undefined;
      at = earlier !== undefined && earlier < at ? earlier : undefined;
    }
    return null;
  };
  const missing = (seq: number) =>
    new Error(`The log's frame ${seq} is missing`);
  function* rowsOf(
    after: number,
    entries: JournalRead["entries"],
    admitted: Map<string, Admitted>,
  ): Generator<WindowRow<S, M, C>> {
    let next = after + 1;
    for (const entry of entries) {
      if (entry.seq > next) throw missing(next);
      const frame = decodeFrame(entry.record, options);
      if (frame._tag !== "ok")
        throw new Error(
          `The log's frame ${entry.seq} cannot be read: ${refusalMessage(frame)}`,
        );
      if (entry.seq !== next || frame.value.row.seq !== entry.seq)
        throw new Error(`The log's frame ${entry.seq} is out of order`);
      next += 1;
      const record = frame.value.row.record;
      const bytes = utf8.encode(entry.record).byteLength;
      let messageBytes = 0;
      let source: Admitted | undefined;
      if (record._tag === "message") {
        admitted.set(record.id, { seq: entry.seq, bytes });
        messageBytes = bytes;
      } else if (record._tag === "applied" || record._tag === "receipt") {
        source = admitted.get(record.sourceId);
        messageBytes = source?.bytes ?? 0;
        admitted.delete(record.sourceId);
      }
      const { snapshot } = frame.value;
      const refuse = (refusal: LogRefusal): never => {
        throw new Error(
          `The log's checkpoint at frame ${entry.seq} cannot be read: ${refusalMessage(refusal)}`,
        );
      };
      if (snapshot._tag !== "ok") return refuse(snapshot);
      // A checkpoint in the log holds the State after the message its own frame commits.
      if (snapshot.value !== null && snapshot.value.through !== source?.seq)
        return refuse({ _tag: "invalid_checkpoint_boundary" });
      const held =
        snapshot.value && decodeCheckpointState(snapshot.value.rawState);
      yield {
        seq: entry.seq,
        record,
        bytes,
        messageBytes,
        checkpoint:
          source !== undefined && held?._tag === "decoded"
            ? { through: source.seq, state: held.state }
            : null,
      };
    }
  }
  async function* pagesFrom(
    after: number,
    admitted: Map<string, Admitted>,
  ): AsyncGenerator<Iterable<WindowRow<S, M, C>>> {
    for (;;) {
      const from = after;
      const page = await operate(() => readOf(from, PAGE));
      if (page.entries.length === 0 && from < page.head)
        throw missing(from + 1);
      yield rowsOf(from, page.entries, admitted);
      after = page.entries.at(-1)?.seq ?? after;
      if (page.entries.length === 0 || after >= page.head) return;
    }
  }
  const check = () => operate(async () => {});
  const steps = async (fromStep: number) => {
    const head = (await readOf(Number.MAX_SAFE_INTEGER, 1)).head;
    if (head === 0) return null;
    const start = fromStep <= 1 ? null : await checkpointBefore(head, fromStep);
    const admitted = new Map<string, Admitted>();
    if (start === null)
      return {
        applied: 0,
        pending: [],
        pages: pagesFrom(0, admitted),
        check,
      };
    for (const { seq, record } of start.anchor.pending) {
      const frame = await frameAt(seq);
      if (frame === undefined) throw missing(seq);
      admitted.set(record.id, { seq, bytes: utf8.encode(frame).byteLength });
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
