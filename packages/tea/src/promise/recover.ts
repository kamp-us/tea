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

/**
 * Say, on the cell, what a restart may do with this operation when no reply came
 * back. A run on a store that keeps a log asks for it on every cell; a run
 * without one ignores it.
 *
 * ```ts
 * interpret: {
 *   start_build: recover(
 *     async (cmd, { ok, err }) => builds.start(buildKey(cmd), cmd.commit, { ok, err }),
 *     { _tag: "receipt", key: buildKey },
 *   ),
 * }
 * ```
 */
export function recover<
  C,
  Ctx,
  Literal extends string | number | boolean,
  A extends Returned<Literal>,
  D,
  const Choice extends RecoveryChoice<
    C,
    (
      cmd: C,
      ctx: Ctx,
      signal: AbortSignal,
    ) => Promise<RecoveryAnswer<SettledAnswer<C, A>>>
  >,
>(
  handler: (cmd: C, ctx: Ctx, dispatch?: D) => Promise<A>,
  choice: Choice,
): ((cmd: C, ctx: Ctx, dispatch?: D) => Promise<NoInfer<A>>) &
  RecoveryDeclared<never> {
  return declareRecovery(handler, choice) as ReturnType<
    typeof recover<C, Ctx, Literal, A, D, Choice>
  >;
}
