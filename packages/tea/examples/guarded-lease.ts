import { type LoggedStore, logState } from "@kampus/tea";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore, type LogGuard } from "@kampus/tea/persistence";
import { run } from "@kampus/tea/promise";
import { z } from "zod";
import { downloader, type Msg, type State } from "./downloader";

// #region guard
/** Your lease: who may drive this run now. tea never reads it. */
export interface Lease {
  holder(): Promise<string>;
}

export class LeaseLost extends Error {}

export const heldBy =
  (lease: Lease, me: string): LogGuard =>
  async (operation) => {
    const holder = await lease.holder();
    if (holder !== me) throw new LeaseLost(`${holder} drives this run now`);
    return operation();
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
export function openDownload(dir: string, lease: Lease, me: string) {
  const store: LoggedStore<State, Msg, never> = eventSourcedStore(
    fileJournal(dir, { fenced: true }),
    { ...schemas, fenced: true, guard: heldBy(lease, me) },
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
