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
