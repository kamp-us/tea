/// <reference types="@cloudflare/workers-types" />
import { defineMachine, type Migrated, refuse } from "@kampus/tea";
import { doStore } from "@kampus/tea/do";
import { run } from "@kampus/tea/promise";
import { deadline } from "@kampus/tea/resilience";

type Invoice =
  | { readonly _tag: "draft" }
  | { readonly _tag: "sent"; readonly dueAt: number }
  | { readonly _tag: "overdue" };
type InvoiceMsg =
  | { readonly _tag: "user_sent"; readonly dueAt: number }
  | deadline.Exceeded;

// One selector: the machine's Sub and the object's alarm both read it.
const deadlinesFor = (s: Invoice) =>
  s._tag === "sent" ? [deadline.sub("payment", s.dueAt)] : [];

const invoice = defineMachine({
  types: {
    model: {} as Invoice,
    msg: {} as InvoiceMsg,
    sub: {} as deadline.Subs,
  },
  init: (loaded) => [loaded ?? { _tag: "draft" }, []],
  update: {
    draft: { user_sent: (_s, m) => [{ _tag: "sent", dueAt: m.dueAt }, []] },
    sent: { deadline_exceeded: (_s) => [{ _tag: "overdue" }, []] },
    overdue: {},
  },
  subs: [deadline.subs(deadlinesFor)],
});

const parse = (raw: unknown): Migrated<Invoice> => {
  if (raw === null) return null;
  return typeof raw === "object" && "_tag" in raw
    ? (raw as Invoice)
    : refuse("not a saved invoice");
};

/** Your Durable Object calls this from `fetch` and from `alarm`. */
async function call(
  storage: DurableObjectStorage,
  now: number,
  msg?: InvoiceMsg,
): Promise<Invoice> {
  const rt = await run(invoice, {
    store: doStore(storage, parse),
    boot: "restored",
    // No in-process timer: the object may be evicted, so the alarm wakes it.
    subscribe: { deadline: deadline.subscribeWith(() => () => {}) },
  }).ready;
  try {
    for (const d of deadlinesFor(rt.getState()))
      if (d.atMs <= now) await rt.dispatch(deadline.exceeded(d.id, d.atMs));
    if (msg !== undefined) await rt.dispatch(msg);
  } finally {
    await rt.stop();
  }
  const [next] = deadlinesFor(rt.getState());
  if (next === undefined) await storage.deleteAlarm();
  else await storage.setAlarm(next.atMs);
  return rt.getState();
}

// A stand-in for `ctx.storage`, so this file runs in Node.
const cells = new Map<string, unknown>();
let alarm: number | null = null;
const storage = {
  get: async (key: string) => cells.get(key),
  put: async (key: string, value: unknown) => void cells.set(key, value),
  setAlarm: async (at: number) => {
    alarm = at;
  },
  deleteAlarm: async () => {
    alarm = null;
  },
} as unknown as DurableObjectStorage;

const sent = await call(storage, 0, { _tag: "user_sent", dueAt: 1_000 });
console.log(`${sent._tag}, alarm at ${alarm}`);
// The first run has stopped. The alarm fires and a new run loads the State.
const late = await call(storage, 1_000);
console.log(`${late._tag}, alarm at ${alarm}`);

// Prints:
// sent, alarm at 1000
// overdue, alarm at null
