/**
 * Reads the time and waits on it.
 *
 * @stability stable
 */
import { pad } from "./internal/pad";

/**
 * A point in time, in milliseconds.
 *
 * @stability stable
 * @category models
 */
export type Instant = number;

/**
 * The time now.
 *
 * @stability stable
 * @category constructors
 */
export function now(): Instant {
  return Date.now();
}

/**
 * The time between two instants.
 *
 * @stability stable
 * @category combinators
 */
export function between(from: Instant, to: Instant): number {
  return to - from;
}

/**
 * Writes an instant as text.
 *
 * @stability stable
 * @category formatting
 */
export function show(at: Instant): string {
  return pad(String(at));
}

/**
 * The first instant there is.
 *
 * @stability stable
 * @category constants
 */
export const EPOCH: Instant = 0;

/**
 * A clock that can be read.
 *
 * @stability stable
 * @category models
 */
export interface Clock {
  readonly read: () => Instant;
}
