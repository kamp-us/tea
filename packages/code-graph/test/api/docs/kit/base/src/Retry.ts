/**
 * Runs a step again after it fails.
 *
 * @stability stable
 */

/**
 * How often and how long to wait.
 *
 * @stability stable
 * @category models
 */
export interface Policy {
  readonly times: number;
  readonly wait: number;
}

/**
 * A policy that never retries.
 *
 * @stability stable
 * @category constants
 */
export const never: Policy = { times: 0, wait: 0 };

/**
 * Retries a fixed number of times.
 *
 * @stability stable
 * @category constructors
 */
export function times(count: number): Policy {
  return { times: count, wait: 0 };
}

/**
 * Waits between tries.
 *
 * @stability stable
 * @category combinators
 */
export function spaced(policy: Policy, wait: number): Policy {
  return { ...policy, wait };
}

/**
 * Runs a step under a policy.
 *
 * @stability stable
 * @category combinators
 */
export function run(policy: Policy, step: () => void): void {
  for (let tried = 0; tried <= policy.times; tried += 1) step();
}

/**
 * Whether a policy retries at all.
 *
 * @stability stable
 * @category getters
 */
export function retries(policy: Policy): boolean {
  return policy.times > 0;
}
