/**
 * @stability stable
 */
import { pad } from "./internal/pad";

/**
 * Turns a value into text and back.
 *
 * @stability stable
 * @category models
 */
export interface Codec<A> {
  readonly encode: (value: A) => string;
  readonly decode: (text: string) => A;
}

/**
 * A codec for numbers.
 *
 * @stability stable
 * @category constants
 */
export const number: Codec<number> = { encode: String, decode: Number };

/**
 * A codec for text.
 *
 * @stability stable
 * @category constants
 */
export const text: Codec<string> = { encode: pad, decode: (written) => written };

/**
 * Encodes a value.
 *
 * @stability stable
 * @category combinators
 */
export function encode<A>(codec: Codec<A>, value: A): string {
  return codec.encode(value);
}

/**
 * Decodes a value.
 *
 * @stability stable
 * @category combinators
 */
export function decode<A>(codec: Codec<A>, written: string): A {
  return codec.decode(written);
}

/**
 * Encodes and decodes again.
 *
 * @stability stable
 * @category combinators
 */
export function roundTrip<A>(codec: Codec<A>, value: A): A {
  return codec.decode(codec.encode(value));
}
