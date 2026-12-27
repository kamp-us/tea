// Needs Node 22.13 or later for `node:sqlite`. Any SQL client fits `RowPort`.
import { DatabaseSync } from "node:sqlite";
import { defineMachine, NoCellError, refuse } from "@kampus/tea";
import { type RowPort, rowStore } from "@kampus/tea/persistence";
import { run } from "@kampus/tea/promise";

type Ticket =
  | { readonly _tag: "open" }
  | { readonly _tag: "claimed"; readonly by: string };
type TicketMsg = { readonly _tag: "worker_claimed"; readonly by: string };

const ticket = defineMachine({
  types: { model: {} as Ticket, msg: {} as TicketMsg },
  init: (loaded) => [loaded ?? { _tag: "open" }, []],
  update: {
    open: { worker_claimed: (_s, m) => [{ _tag: "claimed", by: m.by }, []] },
    claimed: {},
  },
});

const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE ticket (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, claimed_by TEXT, revision INTEGER NOT NULL
)`);
db.exec("INSERT INTO ticket VALUES ('t1', 'open', NULL, 1)");
const show = (label: string) =>
  console.log(label, JSON.stringify(db.prepare("SELECT * FROM ticket").all()));

/** One table and one row id. Each method is one SQL statement. */
const port = (id: string): RowPort => ({
  read: async () => {
    const row = db.prepare("SELECT * FROM ticket WHERE id = ?").get(id);
    return row === undefined ? null : { row, revision: Number(row.revision) };
  },
  insert: async (c) =>
    db
      .prepare("INSERT INTO ticket VALUES (?, ?, ?, 1) ON CONFLICT DO NOTHING")
      .run(id, String(c.status), c.claimed_by as string | null).changes === 1,
  update: async (c, expected) =>
    db
      .prepare(
        "UPDATE ticket SET status = ?, claimed_by = ?, revision = ? WHERE id = ? AND revision = ?",
      )
      .run(
        String(c.status),
        c.claimed_by as string | null,
        expected + 1,
        id,
        expected,
      ).changes === 1,
  remove: async () => {
    db.prepare("DELETE FROM ticket WHERE id = ?").run(id);
  },
});

const store = rowStore<Ticket>(port("t1"), {
  parse: (raw) => {
    const row = raw as { status: unknown; claimed_by: unknown };
    if (row.status === "open") return { _tag: "open" };
    return row.status === "claimed" && typeof row.claimed_by === "string"
      ? { _tag: "claimed", by: row.claimed_by }
      : refuse("not a ticket row");
  },
  encode: (s) => ({
    status: s._tag,
    claimed_by: s._tag === "claimed" ? s.by : null,
  }),
  // Required. Without it: "Property 'fenced' is missing in type".
  fenced: true,
});

/** One request: load the row, apply one Msg, save the row. */
async function claim(by: string): Promise<void> {
  const failures: unknown[] = [];
  const onError = (error: unknown) => void failures.push(error);
  const rt = await run(ticket, { store, boot: "restored", onError }).ready;
  try {
    await rt.dispatch({ _tag: "worker_claimed", by });
  } finally {
    await rt.stop();
  }
  if (failures.length > 0) throw new AggregateError(failures, "claim failed");
}

show("before");
await claim("w1");
show("after ");
await claim("w2").catch((error: unknown) => {
  if (!(error instanceof NoCellError)) throw error;
  console.log("w2 refused: the ticket is already claimed");
});
show("still ");

// Prints:
// before [{"id":"t1","status":"open","claimed_by":null,"revision":1}]
// after  [{"id":"t1","status":"claimed","claimed_by":"w1","revision":2}]
// w2 refused: the ticket is already claimed
// still  [{"id":"t1","status":"claimed","claimed_by":"w1","revision":2}]
