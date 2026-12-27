/**
 * A front desk that saves notes and sends texts, killed part way and started
 * again in a new Node process. `docs/how-to/restart-a-node-run.md` shows this
 * file whole, and `src/docs/how-to/restart-a-node-run.test.ts` runs it.
 */

// #region machine
import { Cmd, defineMachine, type Sub } from "@kampus/tea";
import { z } from "zod";

// `key` names the request itself, so it is the same before and after a restart.
const request = z.object({
  key: z.string(),
  to: z.enum(["notes", "phone"]),
  text: z.string(),
});
const stateSchema = z.object({
  open: z.boolean(),
  rings: z.number(),
  /** Each request's receipt, or `null` while there is no answer. */
  receipts: z.record(z.string(), z.string().nullable()),
});
/** Hand one request to a receiver, which answers with its receipt. */
const deliver = Cmd.define("deliver", {
  input: request,
  ok: z.string(),
  err: [],
  loggedCmd: {
    keep: (cmd) => cmd,
    // A new request has no receipt yet, so it runs. On a wake, an owed one whose
    // receipt is in State lost only its confirmation: `null` confirms it unrun.
    restore: (cmd, state) => {
      const receipt = stateSchema.safeParse(state).data?.receipts[cmd.key];
      return typeof receipt === "string" ? null : cmd;
    },
  },
});

const command = request.extend({ _tag: z.literal("deliver") });
/** Every Msg the log can hold: the desk's own, then the answers to `deliver`. */
const message = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("desk_opened") }),
  z.object({ _tag: z.literal("bell_rang") }),
  z.object({ _tag: z.literal("customer_asked"), request }),
  z.object({
    _tag: z.literal("deliver_ok"),
    cmd: command,
    value: z.string(),
    at: z.number(),
  }),
  z.object({
    _tag: z.literal("deliver_err"),
    cmd: command,
    error: z.object({
      _tag: z.literal("malformed_result"),
      issues: z.array(z.object({ path: z.string(), message: z.string() })),
    }),
    at: z.number(),
  }),
]);

type State = z.infer<typeof stateSchema>;
type OwnMsg = Exclude<z.infer<typeof message>, { cmd: unknown }>;
type Bell = Sub<"bell", { readonly desk: string }>;

const desk = defineMachine({
  types: { model: {} as State, msg: {} as OwnMsg, sub: {} as Bell },
  cmds: [deliver],
  init: (loaded) => [loaded ?? { open: false, rings: 0, receipts: {} }, []],
  update: {
    desk_opened: (s) => [{ ...s, open: true }, []],
    bell_rang: (s) => [{ ...s, rings: s.rings + 1 }, []],
    // The same key asked twice is one request.
    customer_asked: (s, { request }) =>
      Object.hasOwn(s.receipts, request.key)
        ? [s, []]
        : [
            { ...s, receipts: { ...s.receipts, [request.key]: null } },
            [deliver(request)],
          ],
    deliver_ok: (s, { cmd, value }) => [
      { ...s, receipts: { ...s.receipts, [cmd.key]: value } },
      [],
    ],
    // An answer that is no receipt says nothing, so the receipt stays unknown.
    deliver_err: (s) => [s, []],
  },
  // On whenever State says the desk is open, so a restart opens it again.
  subs: [{ _tag: "bell", deps: (s) => (s.open ? { desk: "front" } : null) }],
});

// #endregion machine

// #region receivers
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.RUN_DIR ?? "restart-data";

/** One line per event, in files of their own, so a restart cannot reset a count. */
type Tally = "handler-calls" | "listener-starts" | "receiver-writes";
const linesOf = (tally: Tally): string[] => {
  const file = join(dir, tally);
  return existsSync(file)
    ? readFileSync(file, "utf8").trimEnd().split("\n")
    : [];
};
const count = (tally: Tally, key: string) =>
  appendFileSync(join(dir, tally), `${key}\n`);

/** What goes wrong with one request on its way to the receiver. */
type Fault = "lost on the way" | "reply lost" | "process dies before the reply";

/** Stands in for two services outside this process. Swap in your real clients. */
const receivers = {
  /** Writes, and gives the receipt, or `null` when no reply came back. */
  async send(key: string, fault?: Fault): Promise<string | null> {
    if (fault === "lost on the way") return null;
    count("receiver-writes", key);
    if (fault === "process dies before the reply") process.exit(1);
    return fault === "reply lost" ? null : `receipt-${key}`;
  },
  /** The notes service can be asked about a key. The phone network cannot. */
  async findNote(key: string): Promise<string | null> {
    return linesOf("receiver-writes").includes(key) ? `receipt-${key}` : null;
  },
};

// #endregion receivers

// #region commands
import {
  deliveryIdOf,
  logLedger,
  logState,
  logUpdates,
  owed,
} from "@kampus/tea";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore } from "@kampus/tea/persistence";
import { run } from "@kampus/tea/promise";

/** Open the one log. It takes no lock: run one process at a time. */
function openLog() {
  const journal = fileJournal(join(dir, "journal"));
  const store = eventSourcedStore(journal, {
    state: stateSchema,
    message,
    command,
  });
  return { journal, store };
}
type Store = ReturnType<typeof openLog>["store"];

/** Read the stored run. Nothing here starts a handler or a listener. */
async function inspect(store: Store, title: string) {
  const state = await logState(desk, store);
  const log = await store.readLog();
  const surviving = logLedger(log).surviving();
  const cmds = logUpdates(desk, log).flatMap((step) => step.cmds);
  const writes = linesOf("receiver-writes");
  console.log(`${title}:`);
  console.log(`  state     ${JSON.stringify(state)}`);
  console.log(
    `  owed      ${surviving.map((d) => d.effect.key).join(", ") || "nothing"}`,
  );
  console.log(
    `  so far    ${cmds.length} commands, ${linesOf("handler-calls").length} handler calls, ` +
      `${linesOf("listener-starts").length} listener starts, ${writes.length} receiver writes`,
  );
  // State looks the same after a second write, so the receiver's own count decides.
  const twice = writes.filter((key, i) => writes.indexOf(key) !== i);
  if (twice.length > 0) throw new Error(`written twice: ${twice.join(", ")}`);
  return { state, surviving };
}

/** Start the run's handler and listener. This is the call that acts. */
function activate(
  store: Store,
  tried: ReadonlySet<number>,
  faults: Readonly<Record<string, Fault>> = {},
) {
  return run(desk, {
    store,
    interpret: {
      deliver: async ({ key, to }, ctx) => {
        count("handler-calls", key);
        const id = deliveryIdOf(ctx);
        // Owed before this process started: it may already be written.
        if (id !== undefined && tried.has(id)) {
          if (to === "phone") {
            console.log(`  ${key}: cannot be looked up, so not sent again`);
            return owed();
          }
          const receipt = await receivers.findNote(key);
          if (receipt !== null) {
            console.log(
              `  ${key}: already written, so only its receipt is kept`,
            );
            return ctx.ok(receipt);
          }
          console.log(`  ${key}: not there, so written now`);
        }
        const receipt = await receivers.send(key, faults[key]);
        // No reply is not a failure. Leave it owed rather than guess.
        return receipt === null ? owed() : ctx.ok(receipt);
      },
    },
    subscribe: {
      bell: (sub, _ctx, dispatch) => {
        count("listener-starts", sub.deps.desk);
        console.log("  bell: listening, and someone rings at once");
        dispatch({ _tag: "bell_rang" });
        return () => {};
      },
    },
  }).ready;
}

const commands: Record<string, () => Promise<void>> = {
  /** Process 1: four requests, and the process dies inside the last one. */
  async start() {
    const { store } = openLog();
    if ((await logState(desk, store)) !== null)
      throw new Error(`${dir} already holds a run: use inspect or wake`);
    const rt = await activate(store, new Set(), {
      "note-2": "reply lost",
      "note-3": "lost on the way",
      "text-1": "process dies before the reply",
    });
    await rt.dispatch({ _tag: "desk_opened" });
    for (const [key, to] of [
      ["note-1", "notes"],
      ["note-2", "notes"],
      ["note-3", "notes"],
      ["text-1", "phone"],
    ] as const) {
      console.log(`  asked for ${key}`);
      const request = { key, to, text: `hello from ${key}` };
      await rt.dispatch({ _tag: "customer_asked", request });
    }
  },

  /** Process 2: look twice, and change nothing. */
  async inspect() {
    const { journal, store } = openLog();
    const bytes = () =>
      readdirSync(join(dir, "journal")).map((name) =>
        readFileSync(join(dir, "journal", name), "utf8"),
      );
    const before = JSON.stringify(bytes());
    await inspect(store, "first look");
    await inspect(store, "second look");
    console.log(`journal unchanged: ${JSON.stringify(bytes()) === before}`);
    await journal.close();
  },

  /** Process 3: the first one that acts. */
  async wake() {
    const { journal, store } = openLog();
    const { state, surviving } = await inspect(store, "before the wake");
    if (state === null) throw new Error(`${dir} holds no run: use start`);
    console.log("wake:");
    const rt = await activate(store, new Set(surviving.map((d) => d.id)));
    await rt.idle(); // let the answers reach the log
    await rt.stop();
    await inspect(store, "after the wake");
    await journal.close();
  },
};

const chosen = commands[process.argv[2] ?? ""];
if (chosen) await chosen();
else console.log("usage: restart.ts start | inspect | wake");
// #endregion commands
