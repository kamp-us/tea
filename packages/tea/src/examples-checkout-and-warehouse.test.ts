/**
 * `examples/checkout-and-warehouse-promise.ts` runs as its how-to page says, and
 * the page shows the file verbatim. `pnpm typecheck:consumers` compiles it
 * against the published specifiers.
 */

import { describe, expect, it } from "vitest";
import {
  type Checkout,
  openShop,
  placeFromRequest,
  shop,
} from "../examples/checkout-and-warehouse-promise";
import { expectPageMirrors, fileMirror } from "./docs/page-mirrors";
import { IdentityDropNotice, type RuntimeErrorPhase } from "./index";
import { run, type TellAnswer } from "./promise";

const PAGE = new URL(
  "../docs/how-to/run-on-the-promise-engine.md",
  import.meta.url,
);
const EXAMPLE = new URL(
  "../examples/checkout-and-warehouse-promise.ts",
  import.meta.url,
);

describe("examples/checkout-and-warehouse-promise.ts", () => {
  it("an order placed through the narrow callback comes back packed", async () => {
    const { shopRun, warehouseRun } = await openShop();
    const packed = new Promise((resolve) => {
      shopRun.observe((_msg, state) => {
        if (state._tag === "packed") resolve(state);
      });
    });

    expect(placeFromRequest(shopRun.send, { orderId: "o-1" })).toBe("queued");
    expect(await packed).toEqual({ _tag: "packed", orderId: "o-1" });
    expect(warehouseRun.getState()).toEqual({ packed: ["o-1"] });
    await Promise.all([shopRun.stop(), warehouseRun.stop()]);
  });

  it("a stopped warehouse is heard at the call, and the order is refused", async () => {
    const { shopRun, warehouseRun } = await openShop();
    await warehouseRun.stop();
    await shopRun.dispatch({ _tag: "place", orderId: "o-1" });
    expect(shopRun.getState()).toEqual({ _tag: "refused", orderId: "o-1" });
    await shopRun.stop();
  });

  it("a body that is not an order never reaches the run", () => {
    const sent: unknown[] = [];
    const checkout: Checkout = (msg) => {
      sent.push(msg);
      return "queued";
    };
    expect(placeFromRequest(checkout, { orderId: 7 })).toBe("invalid");
    expect(
      placeFromRequest(checkout, { _tag: "order_packed", orderId: "o-1" }),
    ).toBe("queued");
    // The host builds the Msg, so a tag in the body picks nothing.
    expect(sent).toEqual([{ _tag: "place", orderId: "o-1" }]);
  });

  it.each([
    { answer: "order_packed", ends: "packed" },
    { answer: "warehouse_closed", ends: "refused" },
  ] as const)("`dispatch` settles with the order still pending, and only that order's own $answer resolves it", async ({
    answer,
    ends,
  }) => {
    const asked: string[] = [];
    const heard: { error: unknown; phase: RuntimeErrorPhase }[] = [];
    const shopRun = await run(shop, {
      interpret: {
        // A warehouse that took the order and has not answered.
        ask_warehouse: async (cmd) => void asked.push(cmd.orderId),
      },
      onError: (error, { phase }) => void heard.push({ error, phase }),
    }).ready;
    const waiting = { _tag: "waiting", orderId: "o-1" };

    await shopRun.dispatch({ _tag: "place", orderId: "o-1" });
    expect(asked).toEqual(["o-1"]);
    expect(shopRun.getState()).toEqual(waiting);

    const other: TellAnswer = shopRun.send({ _tag: answer, orderId: "o-2" });
    expect(other).toBe("queued");
    await shopRun.idle();
    expect(shopRun.getState()).toEqual(waiting);
    expect(heard).toEqual([
      { error: expect.any(IdentityDropNotice), phase: "identity-drop" },
    ]);

    shopRun.send({ _tag: answer, orderId: "o-1" });
    await shopRun.idle();
    expect(shopRun.getState()).toEqual({ _tag: ends, orderId: "o-1" });
    expect(heard).toHaveLength(1);
    await shopRun.stop();
  });
});

describe("docs mirror the compiled example", () => {
  it("the page shows the file verbatim", async () => {
    await expectPageMirrors(PAGE, [fileMirror(EXAMPLE)]);
  });
});
