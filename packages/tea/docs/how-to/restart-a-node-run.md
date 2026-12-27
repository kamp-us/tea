# Restart a Node run without repeating a write

Your Node process died part way through some work. You want to see where the run
stopped, start it again, and not write anything twice.

Keep the run in a log with `fileJournal`. After a restart, `logState` reads its
[State](../glossary.md#model) and `logLedger` lists the work not yet
confirmed. Both only read. `run` is the call that acts: it starts the
[Sub](../glossary.md#sub) runners, then hands that work to your
[handler](../glossary.md#handler) again.

**Limits, before you start:**

- `fileJournal` is `experimental`, although `@kampus/tea/node` is `stable`: it can
  change in any release, so the install below pins an exact version.
  `eventSourcedStore` and `loggedCmd` are `experimental` too.
- One process at a time may run a log. A plain `fileJournal(dir)` takes no lock,
  and two writers can corrupt the history. If a second one can start, pass
  `{ fenced: true }` to both `fileJournal` and `eventSourcedStore`, with an
  `onError` for `run`. That protects only log writes: before its next one is refused,
  a stale process can start a new outside action, and a request it already sent
  still lands. Receivers must fence stale owners or deduplicate by key.
- The log survives a killed process. It makes no promise about a power cut.

## Set up

You need Node 22.6.0 or newer. In an empty directory:

```sh
npm init -y
npm pkg set type=module
npm install --save-exact @kampus/tea zod
npm install --save-dev typescript @types/node @types/ws
```

`@types/ws` is there for the compiler alone: `@kampus/tea/node`'s types name `ws`,
its optional WebSocket package, and without it `tsc` reports TS2307. You do not
need `ws` itself, because this run opens no WebSocket.

Write a `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "es2023",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["*.ts"]
}
```

The three blocks below are one file, `restart.ts`, in order.

## 1. Describe the run

A front desk takes requests and hands each one to a receiver. It also listens for
a bell while it is open. The request's `key` is saved in the log with it, so a new
process asks about the same request by the same name.

```ts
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
```

## 2. Stand in for the receivers

These are stubs, so nothing leaves your machine. They keep what they wrote in a
file of their own, as another service would.

```ts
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

/**
 * Stands in for two services outside this process. Swap in your real clients, and
 * have each check its reply: one that is no receipt is no reply, so give `null`.
 */
const receivers = {
  /** Writes, and gives the receipt, or `null` when no reply came back. */
  async send(key: string, fault?: Fault): Promise<string | null> {
    if (fault === "lost on the way") return null;
    count("receiver-writes", key);
    if (fault === "process dies before the reply") process.exit(1);
    return fault === "reply lost" ? null : `receipt-${key}`;
  },
  /**
   * The notes service can be asked about a key. The phone network cannot. `null`
   * says that no earlier request can land any more: this one is written before
   * its process can end, or never. A real service has to promise that itself.
   */
  async findNote(key: string): Promise<string | null> {
    return linesOf("receiver-writes").includes(key) ? `receipt-${key}` : null;
  },
};
```

## 3. Read, then act

`inspect` and `wake` read the same log through the same machine. The log already holds
what is owed, so you keep no second list of pending work.

```ts
import { logLedger, logState, logUpdates, Outcome, owed } from "@kampus/tea";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore } from "@kampus/tea/persistence";
import { recover, run, UnresolvedDeliveryNotice } from "@kampus/tea/promise";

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
  return state;
}

/** Start the run's handler and listener. This is the call that acts. */
function activate(store: Store, faults: Readonly<Record<string, Fault>> = {}) {
  return run(desk, {
    store,
    interpret: {
      deliver: recover(
        async ({ key }: ReturnType<typeof deliver>) => {
          count("handler-calls", key);
          const receipt = await receivers.send(key, faults[key]);
          // No reply is not a failure. Leave it owed rather than guess.
          return receipt === null ? owed() : Outcome.ok(receipt);
        },
        {
          // Owed before this process started: it may already be written, so a
          // wake asks first, and calls the handler only on `cannot_land`.
          _tag: "query",
          key: ({ key }) => key,
          withinMs: 5_000,
          ask: async ({ key, to }) => {
            if (to === "phone")
              return {
                _tag: "unknown",
                why: "cannot be looked up, so not sent again",
              };
            const receipt = await receivers.findNote(key);
            if (receipt === null) {
              console.log(`  ${key}: not there, so written now`);
              return { _tag: "cannot_land" };
            }
            console.log(
              `  ${key}: already written, so only its receipt is kept`,
            );
            return { _tag: "settled", answer: Outcome.ok(receipt) };
          },
        },
      ),
    },
    subscribe: {
      bell: (sub, _ctx, dispatch) => {
        count("listener-starts", sub.deps.desk);
        console.log("  bell: listening, and someone rings at once");
        dispatch({ _tag: "bell_rang" });
        return () => {};
      },
    },
    onError: (error) => {
      if (error instanceof UnresolvedDeliveryNotice) {
        console.log(`  ${error.key}: ${error.why}`);
        return;
      }
      console.error(error);
      process.exitCode = 1;
    },
  }).ready;
}

const commands: Record<string, () => Promise<void>> = {
  /** Process 1: four requests, and the process dies inside the last one. */
  async start() {
    const { store } = openLog();
    if ((await logState(desk, store)) !== null)
      throw new Error(`${dir} already holds a run: use inspect or wake`);
    const rt = await activate(store, {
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
    const state = await inspect(store, "before the wake");
    if (state === null) throw new Error(`${dir} holds no run: use start`);
    console.log("wake:");
    const rt = await activate(store);
    await rt.idle(); // let the answers reach the log
    await rt.stop();
    await inspect(store, "after the wake");
    await journal.close();
  },
};

const chosen = commands[process.argv[2] ?? ""];
if (chosen) await chosen();
else console.log("usage: restart.ts start | inspect | wake");
```

The log takes an answer in steps: it logs the answer, applies it to State, then
confirms the request. A process can die between them, so a request can be owed
although its receipt is already logged. `loggedCmd.restore` in step 1 catches
that: `run` applies every logged answer first, then asks `restore` about each owed
request, and `null` confirms it without calling the handler.

With no receipt, the log cannot tell "never sent" from "sent, and the reply was
lost". So the cell declares a
[`query`](./make-durable.md#8-say-what-a-restart-may-do-with-unanswered-work): a wake
calls `ask`, not the handler, and goes by what the receiver can tell it:

| What the log holds | What the receiver says | What the wake does |
| --- | --- | --- |
| Confirmed | Not asked | Nothing |
| Owed, receipt logged | Not asked | Confirms it, calls no handler |
| Owed, no receipt | It has the key | Keeps that receipt, writes nothing |
| Owed, no receipt | It does not have the key, and no earlier request can still land | Calls the handler, which writes it |
| Owed, no receipt | It cannot be asked | Leaves it owed, writes nothing |

**"Not found" is not enough on its own.** Here a request is written before its process can
end, or never, so a missing key can no longer land. If yours can still arrive late, answer
`unknown`, or use a receiver that keeps each key with its first reply and
declare a `receipt`.

**Check your receiver's replies.** This stub gives a receipt or `null`, and nothing else. In
a real client, treat a reply you cannot read as no reply: give `null` from `send`, and answer
`unknown` from `ask`. The request then stays owed under its `key`. If the handler returned it
instead, `deliver_err` would settle the request with no receipt, although the write
may have landed.

**A request that was logged and not yet applied is not owed.** The process can die after
`customer_asked` reaches the log and before the step that issues its `deliver`. `inspect`
does not list it, and nobody has sent it. The wake applies it and calls the handler once, as
a first send, without asking the receiver. So even a text is sent then.

## 4. Run it in three processes

Check the types, then start the run in a temporary directory:

```sh
npx tsc
export RUN_DIR="$(mktemp -d)"
node --experimental-strip-types restart.ts start
```

It prints this and exits with status 1, because the process dies inside its last
request:

```text
  bell: listening, and someone rings at once
  asked for note-1
  asked for note-2
  asked for note-3
  asked for text-1
```

**Look, without acting.** A new process reads the log twice:

```sh
node --experimental-strip-types restart.ts inspect
```

```text
first look:
  state     {"open":true,"rings":1,"receipts":{"note-1":"receipt-note-1","note-2":null,"note-3":null,"text-1":null}}
  owed      note-2, note-3, text-1
  so far    4 commands, 4 handler calls, 1 listener starts, 3 receiver writes
second look:
  state     {"open":true,"rings":1,"receipts":{"note-1":"receipt-note-1","note-2":null,"note-3":null,"text-1":null}}
  owed      note-2, note-3, text-1
  so far    4 commands, 4 handler calls, 1 listener starts, 3 receiver writes
journal unchanged: true
```

`note-1` is confirmed. The other three look alike in State, but `note-2` and
`text-1` were written and `note-3` was not. A missing reply can mean the write
happened. The two looks match, no handler or listener started, and the journal
did not change.

**Wake it.** This is the first command that acts:

```sh
node --experimental-strip-types restart.ts wake
```

```text
before the wake:
  state     {"open":true,"rings":1,"receipts":{"note-1":"receipt-note-1","note-2":null,"note-3":null,"text-1":null}}
  owed      note-2, note-3, text-1
  so far    4 commands, 4 handler calls, 1 listener starts, 3 receiver writes
wake:
  bell: listening, and someone rings at once
  note-2: already written, so only its receipt is kept
  note-3: not there, so written now
  text-1: cannot be looked up, so not sent again
after the wake:
  state     {"open":true,"rings":2,"receipts":{"note-1":"receipt-note-1","note-2":"receipt-note-2","note-3":"receipt-note-3","text-1":null}}
  owed      text-1
  so far    4 commands, 5 handler calls, 2 listener starts, 4 receiver writes
```

- The bell's listener starts promptly, before any owed work is handed out. Its
  first Msg is folded while `text-1` is still owed.
- One handler call made one receiver write, for `note-3`. The other two were only asked about.
- `text-1` stays owed, and `onError` hears why. Every later wake asks again and sends nothing.
  Once a person has checked the phone, record the answer as
  [Hand long work to an external owner](./make-durable.md#6-hand-long-work-to-an-external-owner)
  shows, with `{ answerTo: id }`.

The program counts commands, handler calls and receiver writes apart, because a
second write of `note-2` would leave State exactly as it is here. It throws
`written twice` if any key is written again.

The engine runs handlers one at a time. Keep a handler short, or return `owed()`,
so it does not hold up what the listener hears.

Delete the run when you are done:

```sh
rm -r "$RUN_DIR"
```

## If the store does not type-check

A journal keeps ordered text. It is not a [Store](../glossary.md#store), so
passing it straight to `run` is refused:

```diff
-    store,
+    store: fileJournal(join(dir, "journal")),
```

```text
restart.ts(168,5): error TS2322: Type 'Journal' is not assignable to type 'Store<{ open: boolean; rings: number; receipts: Record<string, string | null>; }> | UnfencedStore<{ open: boolean; rings: number; receipts: Record<string, string | null>; }> | undefined'.
```

Wrap it as `openLog` does: `eventSourcedStore(journal, { state, message, command })`.
The three schemas check every record when it is read back.

## Further reading

- [What durability actually promises](../explanation/durability-model.md#effects-are-at-least-once):
  why owed work is handed out again.
- [`fileJournal`](../reference/node.md#fileJournal) and
  [`eventSourcedStore`](../reference/persistence.md#eventSourcedStore) in the reference.
