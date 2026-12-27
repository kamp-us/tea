// Writes the logs beside this file with the published 0.40.1 package. Each host
// is killed after its service accepts the charge and before the answer is saved,
// so the log holds the reservation and says nothing of the charge. The two
// `finished` hosts are left to end.
//
// It reaches no network service: the "receiver" is a file, `receiver.json`.
// Run a copy outside this workspace, with the package it is pinned to:
//
//   cp write.mjs "$(mktemp -d)"   # and go there
//   npm init -y
//   npm install --save-exact @demlik/tea@0.40.1 effect@4.2.0 zod@4.5.4
//   node write.mjs .
//
// The ids and times are new in every run; everything else is the same.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { argv, execPath, kill, pid } from "node:process";
import { fileURLToPath } from "node:url";
import { defineMachine } from "@demlik/tea";
import { Cmd, run } from "@demlik/tea/effect";
import { fileJournal } from "@demlik/tea/node";
import { eventSourcedStore } from "@demlik/tea/persistence";
import { Effect } from "effect";
import { z } from "zod";

// `named` logs hold the request and each answer's input. `bare` logs hold
// neither the run id nor any answer's input. Neither says how keys were formed.
const cases = {
  "another-key": { shape: "named", snapshotEvery: 100, key: (n) => `old-${n}` },
  "another-key-checkpointed": {
    shape: "named",
    snapshotEvery: 1,
    key: (n) => `old-${n}`,
  },
  "no-key": { shape: "bare", snapshotEvery: 100, key: () => null },
  "no-key-checkpointed": { shape: "bare", snapshotEvery: 1, key: () => null },
  finished: {
    shape: "named",
    snapshotEvery: 100,
    key: (n) => `old-${n}`,
    ends: true,
  },
  "finished-no-key-checkpointed": {
    shape: "bare",
    snapshotEvery: 1,
    key: () => null,
    ends: true,
  },
};

const input = { sku: "tea", cents: 900 };

async function host(dir, { shape, snapshotEvery, key, ends }) {
  const records = join(dir, "receiver.json");
  const act = (n, tool, asked, value) =>
    Effect.sync(() => {
      const held = existsSync(records)
        ? JSON.parse(readFileSync(records, "utf8"))
        : [];
      held.push({
        key: key(n),
        tool,
        input: asked,
        exit: { _tag: "ok", value },
      });
      writeFileSync(records, `${JSON.stringify(held, null, 2)}\n`);
      if (n === 2 && !ends) kill(pid, "SIGKILL");
      return value;
    });
  const start =
    shape === "named"
      ? { _tag: "start", request: { runId: "r", program: "buy", input } }
      : { _tag: "start", program: "buy", input };
  const machine = defineMachine({
    init: (loaded) => [loaded ?? { _tag: "idle" }, []],
    update: {
      idle: {
        start: (_s, { _tag, ...asked }) => [
          {
            _tag: "working",
            run: 1,
            answers: [],
            ...(shape === "named" && asked),
          },
          [
            {
              _tag: "run_program",
              run: 1,
              ...(shape === "bare" && asked),
            },
          ],
        ],
      },
      working: {
        answered: (s, { _tag, ...answer }) => [
          { ...s, answers: [...s.answers, answer] },
          [],
        ],
        finished: ({ answers: _, ...s }, { exit }) => [
          { ...s, _tag: "done", exit },
          [],
        ],
      },
    },
  });
  const any = z.looseObject({ _tag: z.string() });
  const store = eventSourcedStore(fileJournal(join(dir, "log")), {
    state: any,
    message: any,
    command: any,
    snapshotEvery,
  });
  const program = (_cmd, ctx) =>
    Effect.gen(function* () {
      const save = (part, tool, asked, value) =>
        Cmd.answers(ctx).save(
          {
            _tag: "answered",
            part,
            tool,
            ...(shape === "named" && { input: asked }),
            exit: { _tag: "ok", value },
          },
          part,
        );
      const sku = { sku: input.sku };
      const held = yield* act(1, "reserve", sku, { hold: "tea#1" });
      yield* save(1, "reserve", sku, held);
      const cents = { cents: input.cents };
      const paid = yield* act(2, "charge", cents, { receipt: "r1:900" });
      yield* save(2, "charge", cents, paid);
      return {
        _tag: "finished",
        exit: { _tag: "ok", value: { ...held, ...paid } },
      };
    });
  await Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* run(machine, {
        store,
        interpret: { run_program: program },
      });
      const live = yield* handle.ready;
      yield* live.dispatch(start);
      yield* live.idle();
    }).pipe(Effect.scoped),
  );
}

const [, , out = ".", only] = argv;
if (only !== undefined) await host(join(out, only), cases[only]);
else
  for (const name of Object.keys(cases)) {
    const dir = join(resolve(out), name);
    // Fails if the case is there: a log is never written over.
    mkdirSync(dir);
    mkdirSync(join(dir, "log"));
    const { signal, status, stderr } = spawnSync(
      execPath,
      [fileURLToPath(import.meta.url), resolve(out), name],
      { encoding: "utf8" },
    );
    if (cases[name].ends ? status !== 0 : signal !== "SIGKILL")
      throw new Error(`${name}: ${stderr}`);
  }
