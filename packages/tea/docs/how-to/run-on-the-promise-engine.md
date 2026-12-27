# Run a machine on the Promise engine

To run a `@kampus/tea` machine with handlers that return Promises, import `run`
from `@kampus/tea/promise`. The machine file imports only `@kampus/tea`, so the
same file also runs on the Effect engine. See
[Run a machine on the Effect engine](./run-on-the-effect-engine.md) for that
side; it uses this exact machine.

## 1. Write the machine once

The machine is plain data: `init`, `update`, the Cmds it emits and the Subs it
wants. It names no engine and holds no handler.

```ts
import { Cmd, defineMachine } from "@kampus/tea";
import { z } from "zod";

/** Look a user up by id. The handler returns an outcome; the engine mints the Msg. */
export const fetchUser = Cmd.define("fetch_user", {
  input: z.object({ id: z.string() }),
  ok: z.object({ name: z.string() }),
  err: ["not_found"],
});

export interface ProfileState {
  readonly status: "idle" | "loading" | "loaded" | "missing";
  readonly name: string | null;
}

export type ProfileMsg =
  | { readonly _tag: "look_up"; readonly id: string }
  | { readonly _tag: "clear" };

export const profile = defineMachine({
  types: { model: {} as ProfileState, msg: {} as ProfileMsg },
  cmds: [fetchUser],
  init: (loaded) => [loaded ?? { status: "idle", name: null }, []],
  update: {
    look_up: (s, m) => [
      { ...s, status: "loading", name: null },
      [fetchUser({ id: m.id })],
    ],
    fetch_user_ok: (s, m) => [
      { ...s, status: "loaded", name: m.value.name },
      [],
    ],
    fetch_user_err: (s) => [{ ...s, status: "missing", name: null }, []],
    clear: (s) => [{ ...s, status: "idle", name: null }, []],
  },
  // A miss clears itself after two seconds. Both engines ship `timer`.
  subs: [
    {
      _tag: "timer",
      deps: (s) =>
        s.status === "missing" ? { ms: 2_000, msg: { _tag: "clear" } } : null,
    },
  ],
});
```

Listing `fetchUser` in `cmds` is what gives `update` its `fetch_user_ok` and
`fetch_user_err` cells. You don't add them to `ProfileMsg`.

## 2. Hand `run` the handlers

```ts
import { run } from "@kampus/tea/promise";
import { profile } from "./profile-lookup";

/** Where names come from. Swap in your real client. */
export interface Directory {
  readonly nameOf: (id: string) => Promise<string | undefined>;
}

/** Boot the profile machine on the Promise engine. */
export function runProfile(directory: Directory) {
  return run(profile, {
    interpret: {
      fetch_user: async (cmd, { ok, err }) => {
        const name = await directory.nameOf(cmd.id);
        return name === undefined ? err({ _tag: "not_found" }) : ok({ name });
      },
    },
  });
}

/** Look one user up and read the state it settles in. */
export async function lookUp(directory: Directory, id: string) {
  const runtime = await runProfile(directory).ready;
  try {
    await runtime.dispatch({ _tag: "look_up", id });
    return runtime.getState();
  } finally {
    await runtime.stop();
  }
}
```

What each piece does:

- **`interpret`** has one handler per Cmd. A `Cmd.define`d handler gets `ok`
  and `err` on its second argument and returns what they build. The engine
  turns `ok(...)` into `fetch_user_ok` and `err(...)` into `fetch_user_err`.
- **Return a failure, don't throw it.** `err` only takes a tag the Cmd
  declares. A throw, or an `err` with a tag the Cmd does not declare, goes to
  `onError` and dispatches no Msg.
- **`driveToDone` rejects with the throw that stalled it.** To run a machine
  to its terminal State in one call, hand `run`'s handle to `driveToDone` from
  this same import. A handler's throw on a later hop, or any throw or contract
  breach of a `Cmd.define`d handler, has no caller to reject at, so it would go
  to `onError` and leave the drive with nothing to wait for. While
  `dispatch(start)` runs, the drive holds that throw and decides it at one stall
  check, when the dispatch quiesces. If the drive stalls, it rejects with the
  first held throw, the same object, in place of `DriveStalledError`, and every
  other held throw goes to `onError`, in order. If the drive resolves, or keeps
  waiting on a live Sub or Cmd, every held throw goes to `onError` at once. After
  that check nothing is held: a throw goes to `onError` as it happens, under its
  own phase. The cost is that a held throw is heard when `dispatch(start)`
  quiesces, not when it happens: a long start chain delays it (a throw on the
  second hop is heard after 303 ms instead of 2 ms when another hop runs for
  300 ms), and a start chain that never quiesces keeps it held until the drive
  ends some other way, such as the quiescence cap or an abort. A hand-written
  Cmd's throw on the first hop still rejects the drive at once. A failure that
  is not a handler's, such as a store that refuses a later save, still reaches
  `onError` and the drive stalls. A run you dispatch to yourself is unchanged.
- **A hand-written Cmd's handler returns Msgs.** It returns one Msg, a list of
  Msgs, or nothing. The engine dispatches a list in order, like Elm's
  `Cmd.batch`.
- **The built-in `timer` needs no runner.** `run` only asks for `subscribe`
  when the machine declares a Sub type the engine does not ship.
- **`dispatch` resolves after the step settles.** Here that includes the
  `fetch_user` call, so `getState()` already reads `loaded` or `missing`.
- **`stop()`** drains the queue, up to `disposeTimeoutMs` (5 seconds unless
  you set it), and stops every running Sub, the pending `timer` included. When
  a handler never returns, `stop()` gives up on it at that limit, reports a
  `DrainTimeoutNotice` to `onError`, then stops the Subs, runs the final save
  and returns. The handler is still running. What it returns later is dropped,
  and so are the Msgs queued behind it; the notice's `droppedMsgs` counts those
  per Msg type. No store call starts after `stop()`
  has returned, but a save or load already under way is not cancelled and can
  finish later. A [fenced store](./make-durable.md#4-refuse-a-second-writer-if-two-processes-can-reach-the-storage)
  refuses that late save. A custom plain store that waits before it writes takes it over
  what a newer run saved. Use a fenced store if you start a new run on the
  same store after a `stop()` that gave up.
- **`onError` hears what has no caller to reject at.** That is a failing Sub
  (`"sub"`), a failed final save (`"stop-save"`), or a Msg sent with `send`, by a
  Sub, or by a Cmd that failed (`"follow-up"`). A reducer's thrown object reaches
  `onError` once, under `"reduce"`, and a Sub runner that throws as it starts
  once, under `"sub"`, on both engines. Primitive reducer throws
  still reach both `"reduce"` and `"follow-up"` for Msgs with no caller.
  With no `onError` the default sink warns about a discard and rethrows the rest,
  which ends the process along with every other
  run in it. A host running several machines in one process passes a sink. A
  fenced store must be given one, or it does not compile. A fenced store typed
  plain `Store<S>` with no sink compiles, and `run` throws at once.

## 3. Swap a runner in a test

A `subscribe` entry with a built-in's name replaces it. To skip the two-second
wait in a test, fire the `timer` Msg at once:

```ts
run(profile, {
  interpret,
  subscribe: {
    timer: (sub, _ctx, dispatch) => {
      dispatch(sub.deps.msg);
      return () => {};
    },
  },
});
```

The machine does not change. Only the runner does.

## 4. Send to another machine without waiting

`dispatch` waits for the receiver's step and its handlers. A Cmd handler that
talks to another machine uses `send` instead. It is on the run `ready` gives,
puts one Msg on that run's line and returns at once. Here a shop asks a
warehouse to pack an order, and the warehouse sends its answer back. Save this
as `checkout-and-warehouse-promise.ts`.

```ts
import { defineMachine } from "@kampus/tea";
import { type Run, run, type TellAnswer } from "@kampus/tea/promise";
import { z } from "zod";

/** The shop: takes one order and waits for the warehouse to pack it. */
export type ShopState =
  | { readonly _tag: "browsing" }
  | { readonly _tag: "waiting"; readonly orderId: string }
  | { readonly _tag: "packed"; readonly orderId: string }
  | { readonly _tag: "refused"; readonly orderId: string };

export type ShopMsg =
  | { readonly _tag: "place"; readonly orderId: string }
  | { readonly _tag: "order_packed"; readonly orderId: string }
  | { readonly _tag: "warehouse_closed"; readonly orderId: string };

export type AskWarehouse = {
  readonly _tag: "ask_warehouse";
  readonly orderId: string;
};

export const shop = defineMachine({
  types: {
    model: {} as ShopState,
    msg: {} as ShopMsg,
    cmd: {} as AskWarehouse,
  },
  init: (loaded) => [loaded ?? { _tag: "browsing" }, []],
  update: {
    browsing: {
      place: (_s, m) => [
        { _tag: "waiting", orderId: m.orderId },
        [{ _tag: "ask_warehouse", orderId: m.orderId }],
      ],
    },
    waiting: {
      order_packed: (s) => [{ _tag: "packed", orderId: s.orderId }, []],
      warehouse_closed: (s) => [{ _tag: "refused", orderId: s.orderId }, []],
    },
    packed: {},
    refused: {},
  },
  // An answer to another order never reaches `update`. `place` starts an order,
  // so it is addressed to none.
  identity: {
    ofState: (s) => (s._tag === "browsing" ? undefined : s.orderId),
    ofMsg: (m) => (m._tag === "place" ? undefined : m.orderId),
  },
});

/** The warehouse: packs what it is asked to and reports each order back. */
export type WarehouseMsg = { readonly _tag: "pack"; readonly orderId: string };

export type ReportPacked = {
  readonly _tag: "report_packed";
  readonly orderId: string;
};

export const warehouse = defineMachine({
  types: {
    model: {} as { readonly packed: readonly string[] },
    msg: {} as WarehouseMsg,
    cmd: {} as ReportPacked,
  },
  init: (loaded) => [loaded ?? { packed: [] }, []],
  update: {
    pack: (s, m) => [
      { packed: [...s.packed, m.orderId] },
      [{ _tag: "report_packed", orderId: m.orderId }],
    ],
  },
});

/** Boot both. Each handler sends to the other run, and neither waits. */
export async function openShop() {
  const warehouseRun = await run(warehouse, {
    interpret: {
      report_packed: async (cmd) => {
        shopRun.send({ _tag: "order_packed", orderId: cmd.orderId });
      },
    },
  }).ready;
  const shopRun: Run<ShopState, ShopMsg> = await run(shop, {
    interpret: {
      ask_warehouse: async (cmd) => {
        const answer = warehouseRun.send({
          _tag: "pack",
          orderId: cmd.orderId,
        });
        // Not on the line, so no `order_packed` is coming. Say so.
        if (answer !== "queued")
          return { _tag: "warehouse_closed", orderId: cmd.orderId };
      },
    },
  }).ready;
  return { shopRun, warehouseRun };
}

/** What a checkout page is handed: it can place an order and send nothing else. */
export type Checkout = (msg: Extract<ShopMsg, { _tag: "place" }>) => TellAnswer;

const placeBody = z.object({ orderId: z.string().min(1) });

/** `send` does not check a Msg's shape, so the host checks what comes from outside. */
export function placeFromRequest(checkout: Checkout, body: unknown) {
  const parsed = placeBody.safeParse(body);
  if (!parsed.success) return "invalid";
  return checkout({ _tag: "place", orderId: parsed.data.orderId });
}
```

What to know about `send`:

- **It is only on the run `ready` gives.** Write
  `const worker = await run(machine, handlers).ready`, then `worker.send(msg)`.
  The handle straight from `run` has no `send`, with a store or without one.
- **It is bound to its run.** `const { send } = worker` and
  `{ ...worker }.send` both reach that run and read its own machine.
- **It answers where the Msg stands at the call.** `"stopped"` means the run is
  stopping or has stopped, and it comes first. `"no_cell"` means the run's
  current State has no cell for the Msg. `"queued"` means the Msg is on the
  line, not that it was handled. Msgs already on the line have not folded yet, so
  a Msg that only one of those makes acceptable answers `"no_cell"`.
- **What happens after `"queued"` is the receiver's.** A failed save or a throw
  reaches the receiver's `onError`, never the sender. Two sends from one sender
  fold in order.
- **A cell can be gone by the Msg's turn.** Send `close` and then a Msg only an
  open run takes, and both answer `"queued"`. The late one never changes the
  State. Without a logged store it is dropped without a word. With one, such as
  `eventSourcedStore`, the log records the refusal and the receiver's `onError`
  gets a `NoCellError` under `"follow-up"`. Pass an `onError` there: the default
  sink rethrows it, which ends the process.
- **A result is a Msg of its own.** `send` answers before the receiver starts,
  and the shop's `dispatch({ _tag: "place", orderId })` can settle while the
  order is still being packed. The machine that asked keeps the id in its State
  and declares it as its `identity`, as `shop` does above. An answer to another
  order still answers `"queued"`, but it is dropped before `update` runs, and
  `onError` gets an `IdentityDropNotice`. See
  [Ignore an answer that arrives too late](./ignore-a-late-answer.md). Making
  ids, deciding who may send, and retrying stay in your host.
- **Hand out a narrow callback, not the run.** `shopRun.send` fits `Checkout`,
  and an editor completes only `place` there. A reply you add to `ShopMsg` later
  does not reach the page.
- **Check what comes from outside.** The type stops a wrong Msg in your own code
  and nothing at run time. Validate a request body before you send it, as
  `placeFromRequest` does.
- **Two waiting `dispatch` calls into each other stop both machines.** tea has no
  lock-up detector, so use `send` there.

### Upgrade from `tell`

`tell` is gone from `@kampus/tea/promise`. The run knows its own machine, so
drop the first argument and call the run:

| Before | After |
|---|---|
| `tell(machine, worker, msg)` | `worker.send(msg)` |

The three answers and `TellAnswer` are unchanged. A handle cast past its type,
such as `{} as Run<S, M>`, used to throw tea's own "needs a run handle" error.
It has no `send` now, so the call throws JavaScript's `TypeError`, still at the
call. The Effect engine's `tell` is gone in the same release: see
[its upgrade](./run-many-machines.md#upgrade-from-tell).
