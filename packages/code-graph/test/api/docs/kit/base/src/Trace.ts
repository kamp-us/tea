// Generated from the tracing schema.
/* Not a doc block. */
/**
 * Spans that say where time went.
 *
 * @stability stable
 * @category tracing
 */
import type { Instant } from "./Clock";

/**
 * One measured stretch of work.
 *
 * @stability stable
 * @category models
 */
export interface Span {
  readonly name: string;
  readonly from: Instant;
}

/**
 * Opens a span.
 *
 * @stability stable
 * @category constructors
 */
export function open(name: string, from: Instant): Span {
  return { name, from };
}

/**
 * How long a span has run.
 *
 * @stability stable
 * @category getters
 */
export function elapsed(span: Span, now: Instant): number {
  return now - span.from;
}

/**
 * Renames a span.
 *
 * @stability stable
 * @category combinators
 */
export function rename(span: Span, name: string): Span {
  return { ...span, name };
}

/**
 * The span of the whole run.
 *
 * @stability stable
 * @category constants
 */
export const ROOT: Span = { name: "root", from: 0 };

/**
 * Options a span is opened with.
 *
 * @stability stable
 * @category namespaces
 */
export namespace Span {
  /**
   * Whether the span is sampled.
   *
   * @stability stable
   * @category models
   */
  export type Sampled = boolean;
}
