/**
 * A cache of values by key.
 *
 * @stability stable
 * @category models
 */
export interface Cache<A> {
  readonly entries: ReadonlyMap<string, A>;
}

/**
 * An empty cache.
 *
 * @stability stable
 * @category constructors
 */
export function empty<A>(): Cache<A> {
  return { entries: new Map() };
}

/**
 * Reads a value.
 *
 * @stability stable
 * @category getters
 */
export function get<A>(cache: Cache<A>, key: string): A | undefined {
  return cache.entries.get(key);
}

/**
 * Stores a value.
 *
 * @stability stable
 * @category combinators
 */
export function set<A>(cache: Cache<A>, key: string, value: A): Cache<A> {
  return { entries: new Map(cache.entries).set(key, value) };
}

/**
 * How many values it holds.
 *
 * @stability stable
 * @category getters
 */
export function size<A>(cache: Cache<A>): number {
  return cache.entries.size;
}

/**
 * The most entries a cache keeps.
 *
 * @stability stable
 * @category constants
 */
export const LIMIT = 100;
