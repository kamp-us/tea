import { type LoggedStore, logState } from "@kampus/tea";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore, type LogGuard } from "@kampus/tea/persistence";
import { run } from "@kampus/tea/promise";
import { z } from "zod";
import { downloader, type Msg, type State } from "./downloader";

// #region guard
/** Your lease: the one activation that may drive this run now. tea never reads it. */
export interface Lease {
  /** Make `token` the holder, in place of any other. */
  take(token: string): Promise<void>;
  holder(): Promise<string>;
}

export class LeaseLost extends Error {}

/** `token` names one activation and is never used again. */
export const heldBy = (lease: Lease, token: string): LogGuard => {
  const check = async () => {
    const holder = await lease.holder();
    if (holder !== token) throw new LeaseLost(`${holder} drives this run now`);
  };
  return async (operation) => {
    await check();
    const result = await operation();
    await check(); // the lease may have moved while the operation ran
    return result;
  };
};
// #endregion guard

const schemas = {
  state: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("idle") }),
    z.object({
      _tag: z.literal("downloading"),
      received: z.number(),
      total: z.number(),
    }),
    z.object({ _tag: z.literal("done"), total: z.number() }),
  ]),
  message: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("start"), total: z.number() }),
    z.object({ _tag: z.literal("chunk"), size: z.number() }),
  ]),
  command: z.never(),
};

// #region open
/** One activation: it takes the lease under a token of its own, then opens its own store. */
export async function openDownload(dir: string, lease: Lease) {
  const token = crypto.randomUUID();
  await lease.take(token);
  const store: LoggedStore<State, Msg, never> = eventSourcedStore(
    fileJournal(dir, { fenced: true }),
    { ...schemas, fenced: true, guard: heldBy(lease, token) },
  );
  return {
    boot: () =>
      run(downloader, {
        store,
        onError: (error, { phase }) => console.error(phase, error),
      }).ready,
    /** The State the log stands for now, read from the journal and guarded too. */
    inspect: () => logState(downloader, store),
  };
}
// #endregion open
