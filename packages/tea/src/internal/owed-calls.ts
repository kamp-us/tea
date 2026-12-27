/**
 * What an agent says of the model calls a log owes: which it refuses to run, and which its State
 * still waits on.
 *
 * A log can owe a call whose record lacks what says whether to run it. Neither answer of
 * `loggedCmd.restore` fits: the call would run on a guess, and `null` would confirm work nobody
 * settled. `restore` cannot throw instead. A wake reaches it after the waiting messages are
 * folded and written, and `logUpdates` reads a log through it. So the engine asks `refusal` before
 * a wake replays or writes anything.
 *
 * An agent makes two model calls, and only its brain call has a def: its summary is a plain Cmd in
 * every log (ADR 0050), so it has no `restore` to ask. The brain def carries this one value for
 * both, under a key every copy of tea agrees on: an app can hold two installs and run an agent
 * built by one on the engine of the other, and a registry in this module would be empty in the
 * engine's copy. The key is not enumerable and not in the public def types.
 */
import type { AnyCmdDef } from "../pure/core";

/** A Cmd that is not one of the agent's model calls is never refused, and always awaited. */
export interface OwedCalls {
  /** Why the owed Cmd cannot be run, and what to do about it, or `null` when it can. */
  readonly refusal: (owed: { readonly _tag: string }) => string | null;
  /** Whether `state` still waits on the owed Cmd. */
  readonly awaited: (
    owed: { readonly _tag: string },
    state: unknown,
  ) => boolean;
}

// `Symbol.for`, never `Symbol`: two copies of this module must read the same key.
const owedCalls = Symbol.for("~kampus/tea/owedCalls");

/** Give `def` what its agent says of its model calls, and return it. */
export function carryingOwedCalls<D extends AnyCmdDef>(
  def: D,
  calls: OwedCalls,
): D {
  return Object.defineProperty(def, owedCalls, { value: calls });
}

/** What the agent whose brain def is among `defs` says of its model calls, if there is one. */
export function owedCallsOf(defs: readonly AnyCmdDef[]): OwedCalls | undefined {
  const brain = defs.find((def) => owedCalls in def) as
    | { readonly [owedCalls]: OwedCalls }
    | undefined;
  return brain?.[owedCalls];
}
