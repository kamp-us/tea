/**
 * The compile-and-run gate for step 8 of `docs/how-to/make-durable.md`: a cell
 * that says what a restart may do. The page shows the `recovery` region verbatim
 * (`../page-mirrors.ts` holds the row). The tests stop a run after the request
 * landed and before its answer came back, and start another on the same journal.
 */

// biome-ignore-all assist/source/organizeImports: the `#region` marker below
// pins an import block the page reproduces verbatim.

import { describe, expect, it } from "vitest";
import { defineMachine, logLedger } from "../../index";
import { memoryJournal } from "../../mem";
import { eventSourcedStore } from "../../persistence";
import { RecoveryUndeclaredError, run } from "../../promise";

// #region recovery
import { Cmd, Outcome } from "@kampus/tea";
import { recover } from "@kampus/tea/promise";
import { z } from "zod";

const chargeCard = Cmd.define("charge_card", {
  input: z.object({ order: z.string(), cents: z.number() }),
  ok: z.object({ receipt: z.string() }),
  err: ["declined"],
});

/**
 * Your payment service. It writes the order, the amount and its first answer
 * together, returns that answer again, and throws on another amount.
 */
interface Payments {
  charge(
    order: string,
    cents: number,
  ): Promise<{ receipt: string } | "declined">;
}

const chargeCell = (payments: Payments) =>
  recover(
    async (cmd: ReturnType<typeof chargeCard>) => {
      const answer = await payments.charge(cmd.order, cmd.cents);
      return answer === "declined"
        ? Outcome.err({ _tag: "declined" } as const)
        : Outcome.ok(answer);
    },
    { _tag: "receipt", key: (cmd) => cmd.order },
  );
// #endregion recovery

type State = { readonly paid: string | null };
type Msg =
  | { readonly _tag: "pay" }
  | ReturnType<typeof chargeCard.ok | typeof chargeCard.err>;
const shop = defineMachine({
  types: {
    model: {} as State,
    msg: {} as Msg,
    cmd: {} as ReturnType<typeof chargeCard>,
  },
  cmds: [chargeCard],
  init: (loaded) => [loaded ?? { paid: null }, []],
  update: {
    pay: (s) => [s, [chargeCard({ order: "order-7", cents: 500 })]],
    charge_card_ok: (_s, m) => [{ paid: m.value.receipt }, []],
    charge_card_err: (s) => [s, []],
  },
});
const storeOver = (journal: ReturnType<typeof memoryJournal>) =>
  eventSourcedStore(journal, {
    state: z.custom<State>(),
    message: z.custom<Msg>(),
    command: z.custom<ReturnType<typeof chargeCard>>(),
  });

describe("docs/how-to/make-durable.md, step 8", () => {
  it("a restart gets the first charge's receipt, and the card is charged once", async () => {
    const kept = new Map<string, string>();
    let asked = 0;
    let charged = () => {};
    const landed = new Promise<void>((resolve) => {
      charged = resolve;
    });
    const payments = (replies: boolean): Payments => ({
      charge: async (order) => {
        asked += 1;
        if (!kept.has(order)) kept.set(order, `receipt-${kept.size + 1}`);
        charged();
        if (!replies) await new Promise(() => {});
        return { receipt: kept.get(order) as string };
      },
    });
    const journal = memoryJournal();
    const first = await run(shop, {
      store: storeOver(journal),
      interpret: { charge_card: chargeCell(payments(false)) },
      disposeTimeoutMs: 0,
      onError: () => {},
    }).ready;
    void first.dispatch({ _tag: "pay" }).catch(() => {});
    await landed;
    await first.stop();

    const second = await run(shop, {
      store: storeOver(journal),
      interpret: { charge_card: chargeCell(payments(true)) },
    }).ready;
    await second.idle();
    expect(second.getState()).toEqual({ paid: "receipt-1" });
    expect({ asked, charges: kept.size }).toEqual({ asked: 2, charges: 1 });
    expect(logLedger(await storeOver(journal).readLog()).surviving()).toEqual(
      [],
    );
    await second.stop();
  });

  it("a bare cell is refused at start, before anything is sent", () => {
    const bare = {
      charge_card: async () => Outcome.ok({ receipt: "receipt-1" }),
    };
    expect(() =>
      run(shop, {
        store: storeOver(memoryJournal()),
        // @ts-expect-error the cell does not say what a restart may do
        interpret: bare,
      }),
    ).toThrow(RecoveryUndeclaredError);
  });
});
