import { pad } from "./internal/pad";

/**
 * A queue of values.
 *
 * @stability stable
 * @category models
 */
export interface Queue<A> {
  readonly items: readonly A[];
}

/**
 * An empty queue.
 *
 * @stability stable
 * @category constructors
 */
export function empty<A>(): Queue<A> {
  return { items: [] };
}

/**
 * Adds a value at the end.
 *
 * @stability stable
 * @category combinators
 */
export function offer<A>(queue: Queue<A>, value: A): Queue<A> {
  return { items: [...queue.items, value] };
}

export function take<A>(queue: Queue<A>): A | undefined {
  return queue.items[0];
}

/**
 * How many values wait.
 *
 * @stability stable
 * @category getters
 */
export function size<A>(queue: Queue<A>): number {
  return queue.items.length;
}

/**
 * Writes a queue's size as text.
 *
 * @stability stable
 * @category formatting
 */
export function show<A>(queue: Queue<A>): string {
  return pad(String(size(queue)));
}
