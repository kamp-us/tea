/** `docs/how-to/guard-a-logged-store.md` runs: its blocks are `examples/guarded-lease.ts`. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type Lease,
  LeaseLost,
  openDownload,
} from "../../../examples/guarded-lease";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tea-guarded-lease-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function memoryLease() {
  let holder = "";
  let moveAfter = Number.POSITIVE_INFINITY;
  const lease: Lease = {
    take: async (token) => {
      holder = token;
    },
    holder: async () => {
      if (moveAfter === 0) holder = "another activation";
      moveAfter -= 1;
      return holder;
    },
  };
  return {
    lease,
    /** The next check passes, and the lease moves before the one after it. */
    moveDuringNext: () => {
      moveAfter = 1;
    },
  };
}
const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error) => error,
  );

it("an activation that lost the lease can neither read nor write, even after its worker takes the run back", async () => {
  const { lease } = memoryLease();
  const a1 = await openDownload(dir, lease);
  const first = await a1.boot();
  await first.dispatch({ _tag: "start", total: 3 }, { id: "start" });

  const b1 = await openDownload(dir, lease);
  const second = await b1.boot();
  await second.dispatch({ _tag: "chunk", size: 1 });
  await second.stop();

  // The first worker again: a new activation, so a new token.
  const a2 = await openDownload(dir, lease);
  expect(await a2.inspect()).toEqual({
    _tag: "downloading",
    received: 1,
    total: 3,
  });
  expect(await failure(a1.inspect())).toBeInstanceOf(LeaseLost);
  for (const id of ["start", "new"]) {
    const error = await failure(
      first.dispatch({ _tag: "start", total: 9 }, { id }),
    );
    expect((error as Error).cause).toBeInstanceOf(LeaseLost);
  }
});

it("a lease that moves during a read keeps its result from being returned", async () => {
  const { lease, moveDuringNext } = memoryLease();
  const a = await openDownload(dir, lease);
  await (await a.boot()).stop();
  moveDuringNext();
  expect(await failure(a.inspect())).toBeInstanceOf(LeaseLost);
});

it("a lease that moves during a write refuses the caller, and the write stays for the next owner", async () => {
  const { lease, moveDuringNext } = memoryLease();
  const onError = vi.spyOn(console, "error").mockImplementation(() => {});
  const a = await openDownload(dir, lease);
  const first = await a.boot();
  moveDuringNext();
  const error = await failure(first.dispatch({ _tag: "start", total: 3 }));
  expect((error as Error).cause).toBeInstanceOf(LeaseLost);

  const next = await (await openDownload(dir, lease)).boot();
  expect(next.getState()).toEqual({
    _tag: "downloading",
    received: 0,
    total: 3,
  });
  await next.stop();
  onError.mockRestore();
});
