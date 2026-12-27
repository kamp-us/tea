/**
 * A def's own refusal of an owed Cmd it cannot run safely.
 *
 * A log can owe a Cmd whose record lacks what its def needs to decide whether to run it. Neither
 * answer of `loggedCmd.restore` fits: the Cmd would run on a guess, and `null` would confirm work
 * nobody settled. `restore` cannot throw instead. A wake reaches it after the waiting messages
 * are folded and written, and `logUpdates` reads a log through it. So the def says it here, and
 * the engine asks before a wake replays or writes anything.
 *
 * It is kept beside the def, not on it, so the public def types say nothing of it.
 */
import type { AnyCmdDef } from "../pure/core";

/** Why an owed Cmd cannot be run, and what to do about it, or `null` when it can. */
type OwedRefusal = (owed: unknown) => string | null;

const refusals = new WeakMap<AnyCmdDef, OwedRefusal>();

/** Give `def` its refusal, and return it. */
export function refusingOwed<D extends AnyCmdDef>(
  def: D,
  refusal: OwedRefusal,
): D {
  refusals.set(def, refusal);
  return def;
}

/** What the def that builds `cmd` refuses it for. A Cmd no def builds is never refused. */
export function owedRefusalOf(
  defs: readonly AnyCmdDef[],
  cmd: { readonly _tag: string },
): string | null {
  const def = defs.find((candidate) => candidate.cmdType === cmd._tag);
  return def === undefined ? null : (refusals.get(def)?.(cmd) ?? null);
}
