/**
 * The hand-over of a 0.40.1 log, over logs the published 0.40.1 package wrote
 * (`fixtures/written-by-0.40.1/write.mjs`). In each, the old host was killed
 * after the service took the charge and before the answer was saved, and it had
 * sent the charge under another key than today's host would, or under none.
 */

import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Cause, Effect, Exit as End } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buy,
  type Call,
  canonical,
  contracts,
  type Exit,
  type HostOptions,
  type Outside,
  openLog,
  type Program,
  type Request,
  refuse,
  replyOf,
  runProgram,
  schemas,
  type Tool,
} from "../../examples/saved-answers-effect";
import { fileJournal } from "../node";
import { eventSourcedStore } from "../persistence";

// The one-time recipe the page prints. It lives here, and not in a module of its
// own, so that only the test program, which reads tea from source, imports the
// example.
// #region handover
/** One action, as the receiver's own records tell it. */
export interface Recorded {
  readonly tool: Tool;
  readonly input: unknown;
  readonly exit: Exit;
}

/** What the receiver says about one run. Never fill it from today's program. */
export interface Evidence {
  /** Every action that may be this run's, whatever key it came under, or none. */
  readonly records: readonly Recorded[];
  /** The old host is stopped, nothing it sent is on its way, no record is left out. */
  readonly complete: true;
}

type Fields = Record<string, unknown>;

/** Finish one 0.40.1 run on what the receiver already did for it. */
export const handOver = <In, Out, Err>(
  program: Program<In, Out, Err>,
  input: In,
  evidence: Evidence,
  { runId, journal, outside, ...snapshot }: HostOptions,
) =>
  Effect.gen(function* () {
    // Evidence is often read from a file, where no type holds.
    if (evidence.complete !== true)
      return yield* refuse(
        "the evidence does not say it is complete, so a charge may be missing from it",
      );
    const request: Request = {
      runId,
      program: program.name,
      input: canonical(program.input, input),
      // Not the host's own form, so the host goes on refusing this log.
      keys: "handed over",
    };

    // 1. Run the program on the records alone. It stops at the first call they
    // do not answer with exactly one record.
    const left = evidence.records.map(({ tool, input, exit }) => ({
      tool,
      input,
      exit,
    }));
    const used: Recorded[] = [];
    const replay: Call = (tool, raw) =>
      Effect.suspend(() => {
        const asked = canonical(contracts[tool].input, raw);
        const fits = left.filter(
          (r) => r.tool === tool && isDeepStrictEqual(r.input, asked),
        );
        const [record] = fits;
        if (record === undefined || fits.length > 1) return Effect.interrupt;
        left.splice(left.indexOf(record), 1);
        used.push(record);
        return replyOf(tool, record.exit);
      });
    const replayed = yield* Effect.exit(
      program.steps(program.input.parse(input), replay),
    );
    if (End.hasDies(replayed)) return yield* replayed;
    if (left.length > 0)
      return yield* refuse(
        `these records are not one for each call of "${program.name}": ${JSON.stringify(left)}`,
      );

    // 2. Read the old shape, and hold it against those records. A field the log
    // has is kept as it is; a field it lacks comes from the evidence.
    const answered = (a: Fields) => ({
      input: used[Number(a.part) - 1]?.input ?? null,
      ...a,
    });
    const asked = (held: unknown) => ({
      ...request,
      ...(held as Partial<Request>),
      keys: request.keys,
    });
    const store = eventSourcedStore(journal, {
      ...schemas,
      ...snapshot,
      state: z.preprocess((raw) => {
        const s = raw as Fields & { answers?: Fields[] };
        if (s._tag === "idle") return s;
        const answers = s.answers?.map(answered);
        return { ...s, request: asked(s.request), answers };
      }, schemas.state),
      message: z.preprocess((raw) => {
        const m = raw as Fields;
        if (m._tag === "answered") return answered(m);
        // This writer kept the program and input beside `_tag`.
        return m._tag === "start"
          ? { ...m, request: asked(m.request ?? m) }
          : m;
      }, schemas.message),
    });
    const log = yield* Effect.promise(() => store.readLog());
    const msgs = log.records.flatMap(({ record }) =>
      record._tag === "message" ? [record.msg] : [],
    );
    const starts = msgs.filter((m) => m._tag === "start");
    if (starts.length !== 1 || !isDeepStrictEqual(starts[0]?.request, request))
      return yield* refuse(`the log does not hold one start of "${runId}"`);
    const saved = msgs.filter((m) => m._tag === "answered");
    for (const [i, { _tag, part, ...answer }] of saved.entries())
      if (part !== i + 1 || !isDeepStrictEqual(answer, used[i]))
        return yield* refuse(
          `the log and the receiver differ on part ${part}: ${JSON.stringify(answer)}, ${JSON.stringify(used[i])}`,
        );

    // 3. Nothing is written until here. A call with a record gets that reply and
    // is not sent. The rest go out under the new keys.
    const known = new Map(used.map((r, i) => [`${runId}/1/${i + 1}`, r]));
    const send =
      <T extends Tool>(tool: T) =>
      (input: Parameters<Outside[T]>[0], key: string) => {
        const record = known.get(key);
        return record ? replyOf(tool, record.exit) : outside[tool](input, key);
      };
    const { result } = yield* openLog(program, request, store, {
      reserve: send("reserve"),
      charge: send("charge"),
    });
    return yield* result;
  }).pipe(Effect.scoped);
// #endregion handover

const written = fileURLToPath(
  new URL("./fixtures/written-by-0.40.1/", import.meta.url),
);
const names = [
  "another-key",
  "another-key-checkpointed",
  "no-key",
  "no-key-checkpointed",
];
const snapshots = [
  { snapshotEvery: 1 },
  { snapshotEvery: 2 },
  { snapshotEvery: 100 },
  { snapshotEveryBytes: 1 },
  { snapshotEveryBytes: 900 },
];
const cases = names.flatMap((name) =>
  snapshots.map((snapshot) => ({
    name,
    snapshot,
    over: JSON.stringify(snapshot),
  })),
);

const asked = { sku: "tea", cents: 900 };
const paid = End.succeed({ hold: "tea#1", receipt: "r1:900" });

const copies: string[] = [];
afterEach(() => {
  for (const dir of copies.splice(0)) rmSync(dir, { recursive: true });
});

/** A copy of one old log, and a service that remembers what the old host sent. */
function opened(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "tea-written-by-0.40.1-"));
  copies.push(dir);
  cpSync(join(written, name), dir, { recursive: true });
  const log = join(dir, "log");
  const held = (): (Recorded & { key: string | null })[] =>
    JSON.parse(readFileSync(join(dir, "receiver.json"), "utf8"));
  const records = held();
  const sent: string[] = [];
  const once = (
    tool: "reserve" | "charge",
    input: unknown,
    key: string,
    value: unknown,
  ) =>
    Effect.sync(() => {
      sent.push(`${tool} ${key}`);
      const known = records.find((r) => r.key === key);
      if (known?.exit._tag === "ok") return known.exit.value as never;
      records.push({ key, tool, input, exit: { _tag: "ok", value } });
      return value as never;
    });
  const outside: Outside = {
    reserve: (input, key) => once("reserve", input, key, { hold: "again" }),
    charge: (input, key) => once("charge", input, key, { receipt: "again" }),
  };
  return {
    records,
    sent,
    charges: () => records.filter((r) => r.tool === "charge").length,
    options: { runId: "r", journal: fileJournal(log), outside },
    bytes: () =>
      readdirSync(log).map((file) => readFileSync(join(log, file), "utf8")),
    raw: () =>
      readdirSync(log)
        .flatMap((file) =>
          readFileSync(join(log, file), "utf8").trim().split("\n"),
        )
        .flatMap((line) => JSON.parse(line) as string[])
        .map((record) => JSON.parse(record).record),
  };
}

const exitOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.exit(effect));
const said = <A, E>(exit: End.Exit<A, E>) =>
  End.isFailure(exit) ? String(Cause.squash(exit.cause)) : "no failure";
const all = (records: readonly Recorded[]): Evidence => ({
  records,
  complete: true,
});

describe.each(cases)("a 0.40.1 log, $name, over $over", ({
  name,
  snapshot,
}) => {
  const open = () => {
    const log = opened(name);
    return { ...log, options: { ...log.options, ...snapshot } };
  };

  it("is refused by the ordinary host, which reads it and writes nothing", async () => {
    const { options, bytes, sent } = open();
    const before = bytes();
    const refused = await exitOf(runProgram(buy, asked, options));
    expect(said(refused)).toContain("under which keys");
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it("charges twice when the new key quietly takes the old one's place", async () => {
    const { options, records, charges, sent } = open();
    // The log alone looks the same whether or not the charge arrived. This
    // evidence leaves the charge out, as a host that asks no one would.
    const blind = all(records.filter(({ tool }) => tool === "reserve"));
    await exitOf(handOver(buy, asked, blind, options));
    expect(sent).toEqual(["charge r/1/2"]);
    expect(charges()).toBe(2);
  });

  it("finishes on the receiver's records, and sends nothing", async () => {
    const { options, records, charges, sent, bytes, raw } = open();
    const [original = ""] = bytes();
    const evidence = all(structuredClone(records));
    expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(paid);
    expect(sent).toEqual([]);
    expect(charges()).toBe(1);
    // The old records are still there, byte for byte, with the rest after them.
    expect(bytes()[0]?.startsWith(original)).toBe(true);
    expect(
      raw().flatMap((r) => (r._tag === "message" ? r.msg._tag : [])),
    ).toEqual(["start", "answered", "answered", "finished"]);
    expect(raw().filter((r) => r._tag === "confirmed")).toHaveLength(1);

    // It is done once: again gives the same result and writes nothing, and the
    // ordinary host has not been taught to take the log.
    const after = bytes();
    expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(paid);
    expect(said(await exitOf(runProgram(buy, asked, options)))).toContain(
      "refused",
    );
    expect(bytes()).toEqual(after);
    expect(sent).toEqual([]);
  });

  it("finishes on a recorded decline, as the program's typed failure", async () => {
    const { options, records, sent } = open();
    const declined = records.map((r) =>
      r.tool === "charge"
        ? { ...r, exit: { _tag: "err" as const, error: { _tag: "declined" } } }
        : r,
    );
    expect(await exitOf(handOver(buy, asked, all(declined), options))).toEqual(
      End.fail({ _tag: "declined" }),
    );
    expect(sent).toEqual([]);
  });

  it("stops on evidence that does not settle it, and writes nothing", async () => {
    const { options, records, sent, bytes } = open();
    const [reserve, charge] = records as readonly Recorded[] as [
      Recorded,
      Recorded,
    ];
    const before = bytes();
    const unsettled: [string, readonly Recorded[], string][] = [
      ["two charges", [reserve, charge, charge], "not one for each call"],
      [
        "another amount",
        [reserve, { ...charge, input: { cents: 901 } }],
        "not one for each call",
      ],
      ["no reservation", [charge], "not one for each call"],
      ["nothing", [], "differ on part 1"],
      [
        "another hold",
        [{ ...reserve, exit: { _tag: "ok", value: { hold: "b" } } }, charge],
        "differ on part 1",
      ],
      [
        "an outcome no schema knows",
        [reserve, { ...charge, exit: { _tag: "err", error: { _tag: "?" } } }],
        "declined",
      ],
    ];
    for (const [what, evidence, says] of unsettled) {
      const refused = await exitOf(
        handOver(buy, asked, all(evidence), options),
      );
      expect(said(refused), what).toContain(says);
      expect(bytes(), what).toEqual(before);
    }
    expect(sent).toEqual([]);
  });

  it.each([
    { says: "false", complete: { complete: false } },
    { says: "nothing", complete: {} },
    { says: '"true"', complete: { complete: "true" } },
  ])("stops on evidence whose `complete` says $says, before it does anything", async ({
    complete,
  }) => {
    const { options, records, sent, bytes, charges } = open();
    const before = bytes();
    let read = 0;
    const journal = {
      ...options.journal,
      read: ((stream, from) => {
        read += 1;
        return options.journal.read(stream, from);
      }) as typeof options.journal.read,
    };
    const [reserve] = records;
    for (const held of [[reserve], records]) {
      // As it comes from a file: parsed, and never checked against the type.
      const evidence = JSON.parse(
        JSON.stringify({ ...complete, records: held }),
      );
      const refused = await exitOf(
        handOver(buy, asked, evidence, { ...options, journal }),
      );
      expect(said(refused)).toContain("does not say it is complete");
    }
    expect(read).toBe(0);
    expect(sent).toEqual([]);
    expect(charges()).toBe(1);
    expect(bytes()).toEqual(before);
  });

  it("stops when two records fit one call, and writes nothing", async () => {
    const { options, records, sent, bytes } = open();
    const before = bytes();
    // It charges twice, so both records have a call. Which is whose is a guess.
    const twice: typeof buy = {
      ...buy,
      steps: ({ sku, cents }, call) =>
        Effect.gen(function* () {
          const { hold } = yield* call("reserve", { sku });
          yield* call("charge", { cents });
          return { hold, ...(yield* call("charge", { cents })) };
        }),
    };
    const other: Recorded = {
      tool: "charge",
      input: { cents: 900 },
      exit: { _tag: "ok", value: { receipt: "r2:900" } },
    };
    const refused = await exitOf(
      handOver(twice, asked, all([...records, other]), options),
    );
    expect(said(refused)).toContain("not one for each call");
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it("stops on a request the log does not hold, and writes nothing", async () => {
    const { options, records, sent, bytes } = open();
    const before = bytes();
    const other = { ...buy, name: "gift" } as Program<
      typeof asked,
      unknown,
      unknown
    >;
    expect(
      said(await exitOf(handOver(other, asked, all(records), options))),
    ).toContain("does not hold one start");
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it("interrupted before the recorded charge is saved, is still not the ordinary host's", async () => {
    const { options, records, sent, charges } = open();
    const journal = {
      ...options.journal,
      append: ((stream, lines) =>
        lines.some((line) => line.includes("r1:900"))
          ? Promise.reject(new Error("killed"))
          : options.journal.append(
              stream,
              lines,
            )) as typeof options.journal.append,
    };
    const killed = await exitOf(
      handOver(buy, asked, all(records), { ...options, journal }),
    );
    expect(End.isFailure(killed)).toBe(true);
    // Its checkpoints carry the mark, so a new-shape State opens no door.
    expect(said(await exitOf(runProgram(buy, asked, options)))).toContain(
      "refused",
    );
    expect(await exitOf(handOver(buy, asked, all(records), options))).toEqual(
      paid,
    );
    expect(sent).toEqual([]);
    expect(charges()).toBe(1);
  });
});
