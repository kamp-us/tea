/**
 * The search service the live-search tests answer by hand. Each call is held
 * until the test answers it, so a test picks the order of replies and counts
 * starts and cleanups. A cleanup aborts the signal, and an aborted read can
 * still be answered, as a service that ignores the abort would. Nothing here
 * imports the example: the shipped program compiles this folder, before `dist`.
 */

import type { Sub, Subscribe } from "../index";

/** One call the service holds. */
export interface HeldRead {
  readonly query: string;
  readonly signal: AbortSignal | undefined;
  readonly answer: (raw: unknown) => Promise<void>;
  readonly refuse: () => Promise<void>;
}

/** Let every queued Msg, save and handler that can run, run. */
export const quiet = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

export function heldService() {
  const reads: HeldRead[] = [];
  const find = (query: string, signal?: AbortSignal): Promise<unknown> =>
    new Promise((resolve, reject) => {
      reads.push({
        query,
        signal,
        answer: (raw) => {
          resolve(raw);
          return quiet();
        },
        refuse: () => {
          reject(new Error("503"));
          return quiet();
        },
      });
    });
  return {
    find,
    reads,
    /** The nth call, from 1. */
    read: (nth: number): HeldRead => {
      const read = reads[nth - 1];
      if (read === undefined) throw new Error(`no read ${nth} was started`);
      return read;
    },
    queries: () => reads.map((read) => read.query),
    cleanups: () => reads.filter((read) => read.signal?.aborted).length,
  };
}

/** `own`, with every Msg its `tag` runner hands to `dispatch` kept. */
export function countDispatches<
  M extends { _tag: string },
  U extends Sub,
  K extends U["_tag"],
>(tag: K, own: Subscribe<M, U, unknown>) {
  const dispatched: M[] = [];
  const open: Subscribe<M, U, unknown>[K] = (sub, ctx, dispatch) =>
    own[tag](sub, ctx, (msg) => {
      dispatched.push(msg);
      dispatch(msg);
    });
  return { subscribe: { ...own, [tag]: open }, dispatched };
}
