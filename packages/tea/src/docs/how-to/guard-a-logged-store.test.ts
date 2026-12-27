/** `docs/how-to/guard-a-logged-store.md` runs: its blocks are `examples/guarded-lease.ts`. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LeaseLost, openDownload } from "../../../examples/guarded-lease";

it("the host that lost the lease can neither read nor write, and a fresh reader sees the new holder's work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tea-guarded-lease-"));
  try {
    let holder = "a";
    const lease = { holder: async () => holder };
    const a = openDownload(dir, lease, "a");
    const first = await a.boot();
    await first.dispatch({ _tag: "start", total: 3 }, { id: "start" });
    holder = "b";
    const b = openDownload(dir, lease, "b");
    const second = await b.boot();
    await second.dispatch({ _tag: "chunk", size: 1 });

    await expect(a.inspect()).rejects.toBeInstanceOf(LeaseLost);
    for (const id of ["start", "new"]) {
      const error = await first
        .dispatch({ _tag: "start", total: 9 }, { id })
        .catch((thrown: unknown) => thrown);
      expect((error as Error).cause).toBeInstanceOf(LeaseLost);
    }
    expect(await openDownload(dir, lease, "b").inspect()).toEqual({
      _tag: "downloading",
      received: 1,
      total: 3,
    });
    await second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
