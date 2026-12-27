/** The answers a log keeps for a delivery it still owes, behind the checkpoint a store reads from. */
import type { DeliveryId } from "../../../pure/core";
import type { Journal, JournalEntry } from "../../journal";
import { framePointer, frameRecord, integer, settledBefore } from "./codec";
import type { Admission } from "./projection";
import { type Result, refusalMessage } from "./refusals";

/** Frames read at once. A checkpoint frame holds a State, so a page stays small. */
const PAGE = 4;

/** The delivery an answer's admission id names; `undefined` for any other id. */
export function answeredBy(inputId: string): DeliveryId | undefined {
  if (!inputId.startsWith('["answer",')) return undefined;
  try {
    const id = integer((JSON.parse(inputId) as unknown[])[1], 1);
    return id._tag === "ok" ? id.value : undefined;
  } catch {
    return undefined;
  }
}

type Settled = { readonly id: string; readonly seq: number };
type Link = {
  readonly high: DeliveryId;
  readonly earlier: number | undefined;
  readonly answers: readonly Settled[];
};
type Held<M> = {
  /** Nothing is missing between the delivery's own step and this checkpoint. */
  through: number;
  readonly found: Map<string, Admission<M>>;
};

/**
 * A checkpoint drops the messages settled before it, and a delivery can stay owed past
 * any number of them. Every checkpoint also lists the messages settled since the one
 * before, so the answers are found by going back along the checkpoints to the step that
 * issued the delivery, and then to each answer's own frame. The log is never read whole.
 *
 * `read` gives one page and is one operation of the store. `floor` is the checkpoint the
 * store reads from now: its frame, and the last delivery issued before it.
 */
export function answerHistory<M>(source: {
  readonly journal: Pick<Journal, "ranged">;
  readonly read: (
    after: number,
    limit: number,
  ) => Promise<readonly JournalEntry[]>;
  readonly decode: (entry: JournalEntry) => Admission<M>;
  readonly floor: () => { readonly at: number; readonly high: DeliveryId };
  readonly owed: () => ReadonlySet<DeliveryId>;
}) {
  const { floor, owed } = source;
  const held = new Map<DeliveryId, Held<M>>();
  // A frame never changes once written, so two deliveries share one walk.
  const links = new Map<number, Link>();

  const need = <T>(seq: number, result: Result<T>): T => {
    if (result._tag !== "ok")
      throw new Error(
        `The log's frame ${seq} cannot be read: ${refusalMessage(result)}`,
      );
    return result.value;
  };
  /** The frames after `after`, exactly `limit` of them. */
  const pages = () => {
    // A driver that is not `ranged` answers any read with the rest of the log, so what it
    // gave is used again, and each further read goes back twice as far as is needed.
    let start = floor().at;
    let rest: readonly JournalEntry[] = [];
    return async (after: number, limit: number) => {
      let entries: readonly JournalEntry[];
      if (source.journal.ranged === true)
        entries = await source.read(after, limit);
      else {
        if (rest.length === 0 || after < start) {
          start = Math.max(0, after - (floor().at - after));
          rest = await source.read(start, Number.POSITIVE_INFINITY);
        }
        entries = rest.slice(after - start, after - start + limit);
      }
      for (let i = 0; i < limit; i++)
        if (entries[i]?.seq !== after + 1 + i)
          throw new Error(`The log's frame ${after + 1 + i} is missing`);
      return entries;
    };
  };
  type Read = ReturnType<typeof pages>;

  const linkAt = async (read: Read, at: number): Promise<Link> => {
    const known = links.get(at);
    if (known !== undefined) return known;
    const [before, frame] = (await read(at - 2, 2)) as [
      JournalEntry,
      JournalEntry,
    ];
    need(at - 1, frameRecord(before.record));
    const { high, settled } = need(at, settledBefore(frame.record));
    const earlier = framePointer(before.record);
    if (earlier !== undefined && earlier >= at)
      throw new Error(`The log's checkpoint at frame ${at} is out of order`);
    const live = owed();
    const link = {
      high,
      earlier,
      answers: settled.filter(({ id }) => {
        const delivery = answeredBy(id);
        return delivery !== undefined && live.has(delivery);
      }),
    };
    links.set(at, link);
    return link;
  };

  /** Where the delivery's answers were settled, newest first. */
  const settledAnswers = async (
    read: Read,
    delivery: DeliveryId,
    from: number,
    until: number,
  ): Promise<readonly Settled[]> => {
    const found = new Map<string, Settled>();
    let at: number | undefined = from;
    while (at !== undefined && at > until) {
      const link: Link = await linkAt(read, at);
      // The delivery is younger than this checkpoint, so nothing before it answers it.
      if (link.high < delivery) break;
      for (const entry of link.answers)
        if (answeredBy(entry.id) === delivery)
          found.set(`${entry.seq} ${entry.id}`, entry);
      at = link.earlier;
    }
    return [...found.values()].sort((a, b) => b.seq - a.seq);
  };

  /** Go back from each commit to its message, over any frame once at most. */
  const admissions = async (
    read: Read,
    settled: readonly Settled[],
    keep: (admission: Admission<M>) => void,
  ): Promise<void> => {
    const open = new Set<string>();
    let next = 0;
    let cursor = Number.POSITIVE_INFINITY;
    while (open.size > 0 || next < settled.length) {
      if (open.size === 0)
        cursor = Math.min(cursor, (settled[next] as Settled).seq);
      const after = Math.max(0, cursor - 1 - PAGE);
      if (cursor <= 1)
        throw new Error("The log's message for a settled answer is missing");
      const entries = await read(after, cursor - 1 - after);
      for (const entry of [...entries].reverse()) {
        for (
          let settledAt = settled[next];
          settledAt !== undefined && settledAt.seq > entry.seq;
          settledAt = settled[++next]
        )
          open.add(settledAt.id);
        if (open.size === 0) continue;
        const { _tag, id } = need(entry.seq, frameRecord(entry.record));
        if (_tag !== "message" || !open.delete(id as string)) continue;
        keep(source.decode(entry));
      }
      cursor = after + 1;
    }
  };

  const put = (into: Held<M>, admission: Admission<M>): void => {
    const { id } = admission.record;
    // The first answer stands.
    const known = into.found.get(id);
    if (known === undefined || admission.seq < known.seq)
      into.found.set(id, admission);
  };

  return {
    find: (inputId: string): Admission<M> | null => {
      if (held.size === 0) return null;
      const delivery = answeredBy(inputId);
      return delivery === undefined
        ? null
        : (held.get(delivery)?.found.get(inputId) ?? null);
    },
    /** Whether an answer to it can be out of the store's view. */
    lost: (delivery: DeliveryId): boolean =>
      delivery <= floor().high &&
      (held.get(delivery)?.through ?? 0) < floor().at &&
      owed().has(delivery),
    /** Bring back what checkpoints dropped of its answers, unless that is done already. */
    async load(delivery: DeliveryId): Promise<void> {
      const mine = held.get(delivery) ?? { through: 0, found: new Map() };
      held.set(delivery, mine);
      // A checkpoint written meanwhile moves the floor, and leaves a short way to go.
      while (this.lost(delivery)) {
        const from = floor().at;
        const read = pages();
        const settled = await settledAnswers(
          read,
          delivery,
          from,
          mine.through,
        );
        await admissions(read, settled, (admission) => put(mine, admission));
        mine.through = Math.max(mine.through, from);
      }
    },
    /**
     * A checkpoint at `at` drops these, and `high` is the last delivery issued before it.
     * What was complete up to the last one stays so, and work issued since then is
     * complete from its start, so a call still out never has its answers read back.
     */
    dropped(
      admissions: Iterable<Admission<M>>,
      at: number,
      high: DeliveryId,
    ): void {
      const live = owed();
      for (const id of held.keys()) if (!live.has(id)) held.delete(id);
      for (const id of live)
        if (id > floor().high && id <= high && !held.has(id))
          held.set(id, { through: at, found: new Map() });
      if (held.size === 0) links.clear();
      if (held.size === 0) return;
      for (const admission of admissions) {
        const delivery = answeredBy(admission.record.id);
        const mine = delivery === undefined ? undefined : held.get(delivery);
        if (mine !== undefined) put(mine, admission);
      }
      for (const mine of held.values())
        if (mine.through >= floor().at) mine.through = at;
    },
  };
}
