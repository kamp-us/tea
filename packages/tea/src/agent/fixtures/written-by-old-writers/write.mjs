/**
 * Writes the logs in this directory with a released build of tea, so the format is that
 * build's own. Each is an agent run lost inside a model call, the third unless a number is
 * given. With `summary` that third call is the one that summarizes the two turns before it.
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
 *
 * Message ids and times differ on each run; the tests read neither.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const [writer, out, lost = "3"] = process.argv.slice(2);
const summarizes = lost === "summary";
const lostIn = summarizes ? 3 : Number(lost);
const { agentCancelMsg, defineAgent, tool } = await import(`${writer}/agent`);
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
  const wired = defineAgent({
    model: async () => {
      calls += 1;
      if (calls === lostIn) {
        enterLost();
        return new Promise(() => {});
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
  }).machine("Summarize the documents");
  const store = eventSourcedStore(fileJournal(dir), {
    state: anything,
    message: anything,
    command: anything,
    snapshotEvery,
  });
  const rt = await run(wired.machine, {
    ...wired,
    store,
    ctx: {},
    onError: () => {},
  }).ready;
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
  await write(join(out, `${name}-active`), snapshotEvery, false);
  await write(join(out, `${name}-cancelled`), snapshotEvery, true);
}
// The lost call never returns, so the runs are left where a crash would leave them.
process.exit(0);
