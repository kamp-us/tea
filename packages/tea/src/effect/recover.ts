import type { Effect } from "effect";
import {
  declareRecovery,
  type RecoveryAnswer,
  type RecoveryChoice,
  type RecoveryDeclared,
  type Returned,
  type SettledAnswer,
} from "../internal/engine/recovery";

export {
  type RecoveryAnswer,
  type RecoveryChoice,
  type RecoveryDeclared,
  RecoveryUndeclaredError,
  UnresolvedDeliveryNotice,
} from "../internal/engine/recovery";

/** The services a choice's `ask` reads; none for a choice that asks nothing. */
type AskServices<Choice> = Choice extends {
  readonly ask: (cmd: never) => Effect.Effect<unknown, unknown, infer R>;
}
  ? R
  : never;

/**
 * The Effect engine's `recover`: the Promise engine's, with `ask` an Effect. The
 * services `ask` reads join the handler's, so the run asks its caller for both.
 * An `ask` that fails, dies or runs past `withinMs` leaves the operation owed.
 */
export function recover<
  C,
  Literal extends string | number | boolean,
  A extends Returned<Literal>,
  E,
  R,
  // Inferred whole, so a choice that asks nothing adds no services.
  const Choice extends RecoveryChoice<
    C,
    (
      cmd: C,
    ) => Effect.Effect<RecoveryAnswer<SettledAnswer<C, A>>, unknown, unknown>
  >,
>(
  handler: (cmd: C, ctx?: unknown) => Effect.Effect<A, E, R>,
  choice: Choice,
): ((
  cmd: C,
  ctx?: unknown,
) => Effect.Effect<NoInfer<A>, E, R | AskServices<Choice>>) &
  RecoveryDeclared<never> {
  return declareRecovery(handler, choice) as ReturnType<
    typeof recover<C, Literal, A, E, R, Choice>
  >;
}
