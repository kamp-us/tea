/**
 * A clock that stands still.
 *
 * @stability experimental
 * @category constructors
 */
export function fixedClock(at: number): () => number {
  return () => at;
}

/**
 * A queue that drops everything.
 *
 * @stability experimental
 * @category constructors
 */
export function droppingQueue(): readonly never[] {
  return [];
}

export function fakeCache(): ReadonlyMap<string, never> {
  return new Map();
}

/**
 * A policy that fails at once.
 *
 * @stability experimental
 * @category constants
 */
export const FAIL_FAST = { times: 0, wait: 0 };
