import assert from "node:assert/strict";
import { Cmd, defineMachine, logLedger, owed, type Settled } from "@kampus/tea";
import { memoryJournal } from "@kampus/tea/mem";
import { eventSourcedStore } from "@kampus/tea/persistence";
import { recover, run } from "@kampus/tea/promise";
import { z } from "zod";

const exportReport = Cmd.define("export_report", {
  input: z.object({ report: z.string() }),
  ok: z.string(),
  err: [],
});
type Model = { readonly requested: number };
type Msg = { readonly _tag: "submit"; readonly report: string };
const reports = defineMachine({
  types: { model: {} as Model, msg: {} as Msg },
  cmds: [exportReport],
  init: (loaded) => [loaded ?? { requested: 0 }, []],
  update: {
    submit: (s, m) => [
      { requested: s.requested + 1 },
      [exportReport({ report: m.report })],
    ],
    export_report_ok: (s) => [s, []],
    export_report_err: (s) => [s, []],
  },
});

const tagged = <T>() =>
  z.looseObject({ _tag: z.string() }) as unknown as z.ZodType<T>;
const journal = memoryJournal();
const openStore = () =>
  eventSourcedStore(journal, {
    state: z.object({ requested: z.number() }),
    message: tagged<Msg | Settled<typeof exportReport>>(),
    command: tagged<ReturnType<typeof exportReport>>(),
  });

let handed = 0;
const rt = await run(reports, {
  store: openStore(),
  interpret: {
    export_report: recover(
      async () => {
        handed += 1; // Hand the job to its external owner here.
        return owed();
      },
      // Nothing here says the owner would know the same job twice, so a wake sends none again.
      {
        _tag: "hold",
        key: (cmd) => cmd.report,
        check: "ask the external owner about this report",
      },
    ),
  },
  onError: (error) => {
    throw error;
  },
}).ready;
await rt.dispatch({ _tag: "submit", report: "march" });
await rt.dispatch({ _tag: "submit", report: "april" });
await rt.stop();

// #region first-read
import { type LoggedStore, logOwed } from "@kampus/tea";

type ExportJob = { readonly _tag: "export_report"; readonly report: string };

/** The reports the log holds no answer for, oldest first. It starts no handler. */
async function openReports<S, M extends { _tag: string }>(
  store: LoggedStore<S, M, ExportJob>,
) {
  const waiting = await logOwed(store); // readonly OwedEffect<ExportJob>[]
  return waiting.map(({ id, effect }) => ({ id, report: effect.report }));
}
// #endregion first-read

const store = openStore();
assert.deepEqual(await openReports(store), [
  { id: 1, report: "march" },
  { id: 2, report: "april" },
]);
// The whole log's ledger holds the same entries, and is what a release without logOwed has.
assert.deepEqual(
  await logOwed(store),
  logLedger(await store.readLog()).surviving(),
);
assert.equal(handed, 2);

/** Mistakes the types catch; never called. */
async function mistakes() {
  // @ts-expect-error logOwed takes the store and reads the log itself
  await logOwed(await store.readLog());
  // @ts-expect-error the Cmd is under `effect`
  return (await logOwed(store)).map(({ cmd }) => cmd);
}
void mistakes;
