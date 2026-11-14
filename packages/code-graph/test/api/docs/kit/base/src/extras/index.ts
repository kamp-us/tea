/**
 * Tools that did not earn a namespace.
 *
 * @stability experimental
 */
import type { Instant } from "../Clock";

/**
 * Does nothing.
 *
 * @stability experimental
 * @category constructors
 */
export function noop(): void {}

/**
 * Returns what it is given.
 *
 * @stability experimental
 * @category combinators
 */
export function identity<A>(value: A): A {
  return value;
}

/**
 * The instant a run began.
 *
 * @stability experimental
 */
export const STARTED: Instant = 0;

/**
 * Whether a value is there.
 *
 * @stability experimental
 * @category guards
 */
export function isDefined<A>(value: A | undefined): value is A {
  return value !== undefined;
}
