/**
 * @packageDocumentation
 * @kampus/tea/promise — the Promise engine: `run` boots a machine and drives its
 * serial dispatch loop on Promises, and `driveToDone` runs one to its terminal
 * state. The run `ready` gives has `send`, which puts a Msg on its line without
 * waiting for it.
 *
 * The machine you hand it is built from the neutral core at `@kampus/tea`, which
 * imports no engine. `src/entry-points.import-graph.test.ts` holds that line.
 */

export * from "./recover";
export * from "./run";
