/**
 * Writes the logs in this directory with a released build of tea, so the format is that
 * build's own. Each is an agent run lost inside a model call, the third unless a number is
 * given. With `summary` that third call is the one that summarizes the two turns before it.
 * With `rewired` the log is born for one request, and after a restart the host starts the run
 * for another and loses it in its first call.
 * With `queued` three stale timers go in before the summary is answered, so its answer is
 * admitted and its call confirmed before it is applied; the run is lost in the call after it.
 * With `booted` an `agent_boot` goes in before the start, and the run is lost in its first call.
 * In `*-cancelled` a cancel was admitted behind that call and never applied. The model and the
 * tool are stubs.
 *
 * Run a copy of this file from a scratch directory that has the writers installed:
 *
 *   npm i --ignore-scripts zod tea-0.40.1@npm:@demlik/tea@0.40.1 \
 *     tea-0.42.0@npm:@demlik/tea@0.42.0 tea-0.44.0@npm:@kampus/tea@0.44.0
 *   node write.mjs tea-0.40.1 <this directory>/0.40.1/first-call 1
 *   node write.mjs tea-0.40.1 <this directory>/0.40.1/later-call
 *   node write.mjs tea-0.42.0 <this directory>/0.42.0
 *   node write.mjs tea-0.44.0 <this directory>/0.44.0
 *   node write.mjs tea-0.40.1 <this directory>/0.40.1/summary summary
 *   node write.mjs tea-0.42.0 <this directory>/0.42.0/summary summary
 *   node write.mjs tea-0.44.0 <this directory>/0.44.0/summary summary
 *   node write.mjs tea-0.42.0 <this directory>/0.42.0/rewired rewired
 *   node write.mjs tea-0.44.0 <this directory>/0.44.0/rewired rewired
 *   node write.mjs tea-0.40.1 <this directory>/0.40.1/queued queued
 *   node write.mjs tea-0.44.0 <this directory>/0.44.0/queued queued
 *   node write.mjs tea-0.40.1 <this directory>/0.40.1/booted booted
 *
 * Message ids and times differ on each run; the tests read neither.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const [writer, out, lost = "3"] = process.argv.slice(2);
const queued = lost === "queued";
const booted = lost === "booted";
const summarizes = queued || lost === "summary";
const rewired = lost === "rewired";
const lostIn =
  { summary: 3, rewired: 1, queued: 4, booted: 1 }[lost] ?? Number(lost);
const { agentBootMsg, agentCancelMsg, defineAgent, tool } = await import(
  `${writer}/agent`
);
const { fileJournal } = await import(`${writer}/node`);
const { eventSourcedStore } = await import(`${writer}/persistence`);
const { run } = await import(`${writer}/promise`);

const anything = { safeParse: (data) => ({ success: true, data }) };
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
const read = tool(
  "read",
  {
    description: "Read one document.",
    input: z.object({ n: z.number() }),
    ok: z.string(),
    err: [],
  },
  async ({ n }, _ctx, { ok }) => ok(`document ${n}`),
);

async function write(dir, snapshotEvery, cancelled) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let enterLost;
  const inLostCall = new Promise((resolve) => {
    enterLost = resolve;
  });
  let calls = 0;
  const agent = defineAgent({
    model: async () => {
      calls += 1;
      if (calls === lostIn) {
        enterLost();
        return new Promise(() => {});
      }
      if (queued && calls === 3) {
        for (const id of ["prior-0", "prior-1", "prior-2"])
          void rt.dispatch({ _tag: "deadline_exceeded", id, atMs: 8 });
        return { content: "1 and 2", toolCalls: [] };
      }
      const call = { callId: `c${calls}`, name: "read", args: { n: calls } };
      return { content: `reading ${calls}`, toolCalls: [call] };
    },
    tools: [read],
    instructions: "Read two documents, then answer.",
    ...(summarizes
      ? // 0.40.1 reads `afterTurns`, and later builds read `compactWhen`.
        {
          compaction: { afterTurns: 2, compactWhen: ({ turns }) => turns >= 2 },
        }
      : {}),
  });
  const boot = (input) => {
    const wired = agent.machine(input);
    const store = eventSourcedStore(fileJournal(dir), {
      state: anything,
      message: anything,
      command: anything,
      snapshotEvery,
    });
    const options = { ...wired, store, ctx: {}, onError: () => {} };
    return run(wired.machine, options).ready;
  };
  if (rewired) await (await boot("X")).stop();
  const rt = await boot(rewired ? "Y" : "Summarize the documents");
  if (booted) await rt.dispatch(agentBootMsg(1));
  void rt.dispatch({ _tag: "agent_start", runId: "run-1", at: 1 });
  await inLostCall;
  await pause();
  if (cancelled) void rt.dispatch(agentCancelMsg(2));
  await pause();
}

for (const [name, snapshotEvery] of [
  ["every-step", 1],
  ["long-tail", 1_000],
]) {
  if ((queued && name !== "every-step") || (booted && name !== "long-tail"))
    continue;
  await write(join(out, `${name}-active`), snapshotEvery, false);
  if (!rewired && !queued && !booted)
    await write(join(out, `${name}-cancelled`), snapshotEvery, true);
}
// The lost call never returns, so the runs are left where a crash would leave them.
process.exit(0);
