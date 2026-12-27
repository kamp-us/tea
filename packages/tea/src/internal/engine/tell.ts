/**
 * What a ready run's `send` calls on both engines (ADR 0053), so what each answer
 * means cannot drift between them. It reads the machine's accepted Msgs for the
 * loop, which holds the gate and the State but not the cell table.
 */

import { acceptedTypes } from "../../pure/core";
import { type Postable, post, type TellAnswer } from "./loop";

/** Hand `msg` to `run`, the one `send` is bound to. `machine` is what it runs. */
export function tellRun<S, M extends { _tag: string }>(
  machine: Parameters<typeof acceptedTypes>[0],
  run: Postable<S, M>,
  msg: M,
): TellAnswer {
  return run[post](msg, (state) =>
    acceptedTypes(machine, state).includes(msg._tag),
  );
}
