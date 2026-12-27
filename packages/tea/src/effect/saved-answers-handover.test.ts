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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Cause, Effect, Exit as End } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Answer,
  buy,
  type Call,
  canonical,
  contracts,
  type Exit,
  exit,
  type HostOptions,
  host,
  keyOf,
  load,
  type Outside,
  openLog,
  type Program,
  Refused,
  refuse,
  replyOf,
  runProgram,
  schemas,
  type Tool,
  type Tools,
} from "../../examples/saved-answers-effect";
import { logUpdates } from "../index";
import { fileJournal } from "../node";
import { eventSourcedStore } from "../persistence";

// The one-time recipe the page prints. It lives here, and not in a module of its
// own, so that only the test program, which reads tea from source, imports the
// example.
// #region handover
/** What the receiver's records, and whoever made the request, say of one run. */
const evidenceOf = z.object({
  /** Whose records these are, from where the request was made. Not from the log. */
  request: z.object({
    runId: z.string().min(1),
    program: z.string(),
    input: z.json(),
  }),
  /** Every action that may be this run's. `key: null` says none was sent. */
  records: z.array(
    z.object({
      key: z.string().nullable(),
      tool: z.enum(["reserve", "charge"]),
      input: z.json(),
      exit,
    }),
  ),
  /** The old host is stopped, nothing it sent is on its way, no record is left out. */
  complete: z.literal(true),
});
export type Evidence = z.infer<typeof evidenceOf>;

type Fields = Record<string, unknown>;
const holds = (raw: unknown, read: unknown): boolean =>
  typeof read === "object" && read !== null
    ? typeof raw === "object" &&
      raw !== null &&
      Object.entries(read).every(([k, v]) => holds((raw as Fields)[k], v))
    : raw === read;
/** A recorded value as `schema` reads it. It may drop a field, never fill one. */
const recorded = (schema: z.ZodType, raw: unknown) => {
  const read = canonical(schema, raw);
  if (holds(raw, read)) return read;
  throw new Refused(
    `${JSON.stringify(raw)} does not say all of ${JSON.stringify(read)}`,
  );
};
/** An outcome as its owner's own schemas read it, from the log or the receiver. */
const settled = (owner: { ok: z.ZodType; err: z.ZodType }, exit: Exit) =>
  exit._tag === "ok"
    ? { _tag: exit._tag, value: recorded(owner.ok, exit.value) }
    : { _tag: exit._tag, error: recorded(owner.err, exit.error) };
const parsed = ({ tool, input, exit }: Omit<Answer, "part">) => ({
  tool,
  input: recorded(contracts[tool].input, input),
  exit: settled(contracts[tool], exit),
});

/** Finish one 0.40.1 run on what the receiver already did for it. */
export const handOver = <In, Out, Err>(
  program: Program<In, Out, Err>,
  input: In,
  evidence: Evidence,
  { runId, journal, outside, ...snapshot }: HostOptions,
) =>
  Effect.gen(function* () {
    // Evidence is often read from a file, where no type holds.
    const given = evidenceOf.safeParse(evidence);
    if (!given.success)
      return yield* refuse(
        `the evidence does not settle the run: ${z.prettifyError(given.error)}`,
      );
    const { request: named, records } = given.data;
    const keys = records.flatMap(({ key }) => (key === null ? [] : [key]));
    if (new Set(keys).size < keys.length)
      return yield* refuse(
        `one key names one action, and these repeat: ${JSON.stringify(keys)}`,
      );
    const wanted = canonical(program.input, input);
    if (
      named.runId !== runId ||
      named.program !== program.name ||
      !isDeepStrictEqual(recorded(program.input, named.input), wanted)
    )
      return yield* refuse(
        `the evidence is for ${JSON.stringify(named)}, not ${JSON.stringify({ runId, program: program.name, input: wanted })}`,
      );
    // `keys` is not the host's own form, so the host goes on refusing this log.
    const request = { ...named, input: wanted, keys: "handed over" };

    // 1. Run the program on the records alone. It stops at the first call they
    // do not answer with exactly one record.
    const left = records.map((r) => ({ key: r.key, ...parsed(r) }));
    const used: ReturnType<typeof parsed>[] = [];
    const replay: Call = (tool, raw) =>
      Effect.suspend(() => {
        const asked = canonical(contracts[tool].input, raw);
        const fits = left.filter(
          (r) => r.tool === tool && isDeepStrictEqual(r.input, asked),
        );
        const [found] = fits;
        if (found === undefined || fits.length > 1) return Effect.interrupt;
        left.splice(left.indexOf(found), 1);
        const { key: _, ...record } = found;
        used.push(record);
        return replyOf(tool, record.exit);
      });
    const replayed = yield* program
      .steps(program.input.parse(input), replay)
      .pipe(
        Effect.match({
          onSuccess: (value) => settled(program, { _tag: "ok", value }),
          onFailure: (error) => settled(program, { _tag: "err", error }),
        }),
        Effect.exit,
      );
    if (End.isFailure(replayed) && Cause.hasDies(replayed.cause))
      return yield* Effect.failCause(replayed.cause);
    // `null` when the program still has a call to make.
    const ended = End.isSuccess(replayed) ? replayed.value : null;
    if (left.length > 0)
      return yield* refuse(
        `these records are not one for each call of "${program.name}": ${JSON.stringify(left)}`,
      );
    // A call still to make needs a key of its own. The number at a key's end is
    // the call's, if the host would form that key for it.
    const partOf = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1));
    const taken = keys.find(
      (key) =>
        partOf(key) > used.length && key === keyOf(runId, 1, partOf(key)),
    );
    if (ended === null && taken !== undefined)
      return yield* refuse(
        `key ${taken} names an action already, and a call still to make would be sent under it`,
      );

    // 2. Read the old shape. Whatever a start, a State or a Cmd says of its
    // request must be this one, as run 1: the old run and the new must agree on
    // which call is which.
    const same = (raw: Fields) => {
      for (const held of [raw, (raw.request ?? {}) as Fields])
        for (const [field, want] of Object.entries({ run: 1, ...request })) {
          if (!(field in held)) continue;
          const has =
            field === "input"
              ? recorded(program.input, held.input)
              : held[field];
          if (!isDeepStrictEqual(has, want))
            throw new Refused(
              `the log holds ${field} ${JSON.stringify(has)}, not ${JSON.stringify(want)}`,
            );
        }
      return request;
    };
    // An old answer may lack its input. A new one never does, and needs no record.
    const answered = (a: Fields) => {
      if ("input" in a) return a;
      const record = used[Number(a.part) - 1];
      if (!record)
        throw new Refused(`the receiver has no record of part ${a.part}`);
      return { ...a, input: record.input };
    };
    const store = eventSourcedStore(journal, {
      ...schemas,
      ...snapshot,
      state: z
        .preprocess((raw) => {
          const s = raw as Fields & { answers?: Fields[] };
          if (s._tag === "idle") return s;
          return { ...s, request: same(s), answers: s.answers?.map(answered) };
        }, schemas.state)
        .transform((s) => {
          if (s._tag === "idle") return s;
          if (s._tag === "done")
            return { ...s, exit: settled(program, s.exit) };
          const answers = s.answers.map((a) => ({ ...a, ...parsed(a) }));
          return { ...s, answers };
        }),
      message: z
        .preprocess((raw) => {
          const m = raw as Fields;
          if (m._tag === "answered") return answered(m);
          return m._tag === "start" ? { ...m, request: same(m) } : m;
        }, schemas.message)
        .transform((m) => {
          if (m._tag === "answered") return { ...m, ...parsed(m) };
          return m._tag === "finished"
            ? { ...m, exit: settled(program, m.exit) }
            : m;
        }),
      command: z.preprocess((raw) => {
        same(raw as Fields);
        return raw;
      }, schemas.command),
    });

    // Then hold the whole log against the evidence.
    const log = yield* load(runId, () => store.readLog());
    const [birth] = log.records.map(({ record }) => record);
    const msgs = log.records.flatMap(({ record }) =>
      record._tag === "message" ? [record.msg] : [],
    );
    if (
      birth?._tag !== "birth" ||
      birth.state._tag !== "idle" ||
      msgs.filter((m) => m._tag === "start").length !== 1
    )
      return yield* refuse(
        `the log does not hold one run of "${runId}" from its beginning`,
      );
    const saved = msgs.filter((m) => m._tag === "answered");
    for (const [i, { _tag, part, ...answer }] of saved.entries())
      if (part !== i + 1 || !isDeepStrictEqual(answer, used[i]))
        return yield* refuse(
          `the log and the receiver differ on part ${part}: ${JSON.stringify(answer)}, ${JSON.stringify(used[i])}`,
        );
    for (const m of msgs)
      if (m._tag === "finished" && !isDeepStrictEqual(m.exit, ended))
        return yield* refuse(
          `the log ended in ${JSON.stringify(m.exit)}, and the records in ${JSON.stringify(ended)}`,
        );
    // The messages now agree. Each checkpoint tea decoded must be what they add
    // up to. tea skips one it cannot decode, and never reads the State that
    // 0.40.1 kept beside every step (ADR 0049), so neither can mislead a run.
    const added = logUpdates(host, { ...log, snapshot: null, checkpoints: [] });
    if (!isDeepStrictEqual(logUpdates(host, log), added))
      return yield* refuse("a checkpoint says what the messages do not");

    // 3. Nothing is written until here. The host numbers each call and gives the
    // number in its key. A call with a record gets that reply and is not sent.
    const send =
      <T extends Tool>(tool: T) =>
      (input: Tools[T]["input"], key: string) => {
        const record = used[partOf(key) - 1];
        if (record === undefined) return outside[tool](input, key);
        const asked = canonical(contracts[tool].input, input);
        return record.tool === tool && isDeepStrictEqual(record.input, asked)
          ? replyOf(tool, record.exit)
          : refuse(`${key} asks for what its record does not hold`);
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
const paidExit = { _tag: "ok", value: { hold: "tea#1", receipt: "r1:900" } };

type Recorded = Evidence["records"][number];
// Whoever placed the order says this. A "no-key" log does not name its run.
const theRun = { runId: "r", program: "buy", input: asked };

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
  const held = (): Recorded[] =>
    JSON.parse(readFileSync(join(dir, "receiver.json"), "utf8"));
  const records = held();
  const sent: string[] = [];
  const replies: { reserve: Exit; charge: Exit } = {
    reserve: { _tag: "ok", value: { hold: "again" } },
    charge: { _tag: "ok", value: { receipt: "again" } },
  };
  const once =
    <T extends Tool>(tool: T) =>
    (input: Tools[T]["input"], key: string) =>
      Effect.suspend(() => {
        sent.push(`${tool} ${key}`);
        const known = records.find((r) => r.key === key);
        const exit = known?.exit ?? replies[tool];
        if (!known) records.push({ key, tool, input, exit });
        return replyOf(tool, exit);
      });
  const outside: Outside = {
    reserve: once("reserve"),
    charge: once("charge"),
  };
  return {
    records,
    sent,
    replies,
    /** Rewrite the log as another old host would have written it. */
    edit(change: (this: unknown, key: string, value: unknown) => unknown) {
      for (const file of readdirSync(log)) {
        const lines = readFileSync(join(log, file), "utf8").trim().split("\n");
        const edited = lines.map((line) =>
          JSON.stringify(
            (JSON.parse(line) as string[]).map((record) =>
              JSON.stringify(JSON.parse(record, change)),
            ),
          ),
        );
        writeFileSync(join(log, file), `${edited.join("\n")}\n`);
      }
    },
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
const all = (records: Recorded[]): Evidence => ({
  request: theRun,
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
    expect(await exitOf(handOver(buy, asked, blind, options))).toEqual(
      End.succeed({ hold: "tea#1", receipt: "again" }),
    );
    expect(sent).toEqual(["charge r/1/2"]);
    expect(charges()).toBe(2);
  });

  it.each([
    {
      end: "result",
      reply: { _tag: "ok" as const, value: { receipt: "r1:900" } },
      outcome: paid,
    },
    {
      end: "refusal",
      reply: { _tag: "err" as const, error: { _tag: "declined" } },
      outcome: End.fail({ _tag: "declined" }),
    },
  ])("sends a charge the receiver never saw once, and keeps its $end", async ({
    reply,
    outcome,
  }) => {
    const { options, records, replies, sent, bytes, raw } = open();
    replies.charge = reply;
    records.splice(1);
    const seen = all(structuredClone(records));
    expect(await exitOf(handOver(buy, asked, seen, options))).toEqual(outcome);
    expect(sent).toEqual(["charge r/1/2"]);
    expect(
      raw().flatMap((r) => (r._tag === "message" ? r.msg._tag : [])),
    ).toEqual(["start", "answered", "answered", "finished"]);
    const after = bytes();
    // The log now holds more than that evidence does. Ask the receiver again.
    expect(said(await exitOf(handOver(buy, asked, seen, options)))).toContain(
      "differ on part 2",
    );
    expect(await exitOf(handOver(buy, asked, all(records), options))).toEqual(
      outcome,
    );
    expect(bytes()).toEqual(after);
    expect(sent).toEqual(["charge r/1/2"]);
  });

  it("stopped after a new charge and before its save, does not charge again", async () => {
    for (const asksAgain of [true, false]) {
      const { options, records, sent, charges } = open();
      records.splice(1);
      const seen = all(structuredClone(records));
      const append: typeof options.journal.append = (stream, lines) =>
        lines.some((line) => line.includes("again"))
          ? Promise.reject(new Error("killed"))
          : options.journal.append(stream, lines);
      const journal = { ...options.journal, append };
      const killed = await exitOf(
        handOver(buy, asked, seen, { ...options, journal }),
      );
      expect(End.isFailure(killed)).toBe(true);
      expect(charges()).toBe(1);
      // With the new record nothing is sent. Without it the same key is, and the
      // receiver knows it.
      const evidence = asksAgain ? all(structuredClone(records)) : seen;
      expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(
        End.succeed({ hold: "tea#1", receipt: "again" }),
      );
      expect(sent).toEqual(
        asksAgain ? ["charge r/1/2"] : ["charge r/1/2", "charge r/1/2"],
      );
      expect(charges()).toBe(1);
    }
  });

  it("stops when a call still to make has its key taken, and writes nothing", async () => {
    // The next call's key, and that of one after it.
    for (const key of ["r/1/2", "r/1/3"]) {
      const { options, records, sent, bytes } = open();
      const before = bytes();
      const [reserve] = records as [Recorded];
      const evidence = all([{ ...reserve, key }]);
      expect(
        said(await exitOf(handOver(buy, asked, evidence, options))),
      ).toContain(`key ${key} names an action already`);
      expect(bytes()).toEqual(before);
      expect(sent).toEqual([]);
    }
  });

  it("finishes when a key of the host's form is taken and no call is left", async () => {
    const { options, records, sent } = open();
    const [reserve, charge] = records as [Recorded, Recorded];
    const crossed = all([
      { ...reserve, key: "r/1/2" },
      { ...charge, key: "r/1/3" },
    ]);
    expect(await exitOf(handOver(buy, asked, crossed, options))).toEqual(paid);
    expect(sent).toEqual([]);
  });

  it.each([
    { how: "throws", fail: () => Promise.reject(new Error("disk busy")) },
    {
      how: "refuses",
      fail: () =>
        Promise.resolve({ _tag: "journal_refused", message: "disk busy" }),
    },
  ])("a journal that $how a read is a failed load, and can be tried again", async ({
    fail,
  }) => {
    const { options, records, sent, bytes } = open();
    const before = bytes();
    const read = fail as unknown as typeof options.journal.read;
    const busy = { ...options, journal: { ...options.journal, read } };
    for (const attempt of [
      handOver(buy, asked, all(records), busy),
      runProgram(buy, asked, busy),
    ]) {
      const failed = await exitOf(attempt);
      expect(failed).toMatchObject(
        End.fail({ _tag: "StoreFailed", operation: "load" }),
      );
      const cause = End.isFailure(failed) && Cause.squash(failed.cause);
      expect(String((cause as { cause: unknown }).cause)).toContain(
        "disk busy",
      );
    }
    expect(bytes()).toEqual(before);
    expect(await exitOf(handOver(buy, asked, all(records), options))).toEqual(
      paid,
    );
    expect(sent).toEqual([]);
  });

  const inside = (self: unknown, tag: string) =>
    (self as { _tag?: unknown } | null)?._tag === tag;
  const otherRuns: {
    what: string;
    says: string;
    change: (this: unknown, key: string, value: unknown) => unknown;
  }[] = [
    {
      what: "a State and a Cmd of run 2",
      says: "holds run 2",
      change: (key, value) => (key === "run" ? 2 : value),
    },
    {
      what: "a Cmd of run 2",
      says: "holds run 2",
      change(key, value) {
        return key === "run" && inside(this, "run_program") ? 2 : value;
      },
    },
    {
      what: "a birth from a finished run",
      says: "from its beginning",
      change: (key, value) =>
        key === "state" && inside(value, "idle")
          ? { _tag: "done", run: 1, exit: paidExit }
          : value,
    },
    {
      what: "a Cmd for another amount",
      says: 'holds input {"sku":"tea","cents":1}',
      change: (_key, value) =>
        inside(value, "run_program")
          ? { ...(value as object), input: { ...asked, cents: 1 } }
          : value,
    },
    {
      what: "a start for another amount",
      says: 'holds input {"sku":"tea","cents":1}',
      change: (_key, value) =>
        inside(value, "start")
          ? {
              ...(value as object),
              request: { input: { ...asked, cents: 1 } },
            }
          : value,
    },
    {
      what: "a start with no amount",
      says: "cents",
      change: (_key, value) =>
        inside(value, "start")
          ? { ...(value as object), request: { input: { sku: "tea" } } }
          : value,
    },
    {
      what: "another key form",
      says: 'holds keys "runId/run/part"',
      change: (_key, value) =>
        inside(value, "start")
          ? { ...(value as object), keys: "runId/run/part" }
          : value,
    },
  ];
  it.each(otherRuns)("stops on a log with $what, and writes nothing", async ({
    says,
    change,
  }) => {
    const { options, records, sent, bytes, edit } = open();
    edit(change);
    const before = bytes();
    for (const held of [records, records.slice(0, 1)]) {
      const refused = await exitOf(handOver(buy, asked, all(held), options));
      expect(said(refused)).toContain(says);
    }
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it("does not let today's default price stand in for one no one recorded", async () => {
    const priced: typeof buy = {
      ...buy,
      input: z.object({ sku: z.string(), cents: z.number().default(900) }),
    };
    const unpriced = { sku: "tea" };
    const { options, records, sent, bytes, edit } = open();
    const before = bytes();
    const evidence = {
      ...all(records.slice(0, 1)),
      request: { ...theRun, input: unpriced },
    };
    const says = 'does not say all of {"sku":"tea","cents":900}';
    expect(
      said(await exitOf(handOver(priced, asked, evidence, options))),
    ).toContain(says);
    expect(bytes()).toEqual(before);

    edit((key, value) =>
      key === "input" && (value as typeof asked).cents !== undefined
        ? { sku: (value as typeof asked).sku ?? "tea" }
        : value,
    );
    const without = bytes();
    evidence.request.input = asked;
    expect(
      said(await exitOf(handOver(priced, asked, evidence, options))),
    ).toContain(says);
    expect(bytes()).toEqual(without);
    expect(sent).toEqual([]);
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
    const [reserve, charge] = records as [Recorded, Recorded];
    const before = bytes();
    const unsettled: [string, Recorded[], string][] = [
      [
        "two charges",
        [
          { ...reserve, key: null },
          { ...charge, key: null },
          { ...charge, key: null },
        ],
        "not one for each call",
      ],
      [
        "one key for two actions",
        [
          { ...reserve, key: "k" },
          { ...charge, key: "k" },
        ],
        "one key names one action",
      ],
      [
        "another amount",
        [reserve, { ...charge, input: { cents: 901 } }],
        "not one for each call",
      ],
      ["no reservation", [charge], "not one for each call"],
      ["nothing", [], "part 1"],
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
        JSON.stringify({ request: theRun, ...complete, records: held }),
      );
      const refused = await exitOf(
        handOver(buy, asked, evidence, { ...options, journal }),
      );
      expect(said(refused)).toContain("→ at complete");
    }
    expect(read).toBe(0);
    expect(sent).toEqual([]);
    expect(charges()).toBe(1);
    expect(bytes()).toEqual(before);
  });

  it("stops on another run, or a run no one named, and writes nothing", async () => {
    const { options, records, sent, bytes } = open();
    const before = bytes();
    const theirs = { ...theRun, runId: "someone-else" };
    const { runId: _, ...unnamed } = theRun;
    const [keyed] = records.map(({ key: _key, ...record }) => record);
    const evidence = all(records);
    const refusals: [string, unknown, string, string][] = [
      [
        "the host is for another run",
        evidence,
        "someone-else",
        "evidence is for",
      ],
      [
        "the evidence is for another run",
        { ...evidence, request: theirs },
        "r",
        "evidence is for",
      ],
      [
        "the evidence is for another input",
        { ...evidence, request: { ...theRun, input: { ...asked, cents: 1 } } },
        "r",
        "evidence is for",
      ],
      [
        "no run is named",
        { ...evidence, request: unnamed },
        "r",
        "→ at request.runId",
      ],
      ["no request", { ...evidence, request: undefined }, "r", "→ at request"],
      [
        "it is not said if a key was sent",
        { ...evidence, records: [keyed, ...records.slice(1)] },
        "r",
        "→ at records[0].key",
      ],
    ];
    for (const [what, given, runId, says] of refusals) {
      const parsedJson = JSON.parse(JSON.stringify(given));
      const refused = await exitOf(
        handOver(buy, asked, parsedJson, { ...options, runId }),
      );
      expect(said(refused), what).toContain(says);
      expect(bytes(), what).toEqual(before);
    }
    // Both name another run. Only a log that holds its own run id can object.
    if (name.startsWith("another-key")) {
      const refused = await exitOf(
        handOver(
          buy,
          asked,
          { ...evidence, request: theirs },
          { ...options, runId: "someone-else" },
        ),
      );
      expect(said(refused)).toContain('the log holds runId "r"');
      expect(bytes()).toEqual(before);
    }
    expect(sent).toEqual([]);
  });

  it.each([
    {
      end: "result",
      exit: { _tag: "ok" as const, value: { receipt: "r1:900", at: 99 } },
      outcome: paid,
    },
    {
      end: "refusal",
      exit: { _tag: "err" as const, error: { _tag: "declined", at: 99 } },
      outcome: End.fail({ _tag: "declined" }),
    },
  ])("a recorded $end with more than its schema keeps gives the same end every time", async ({
    exit,
    outcome,
  }) => {
    const { options, records, sent, bytes } = open();
    const [reserve, charge] = records as [Recorded, Recorded];
    const evidence = all([
      { ...reserve, input: { sku: "tea", at: 99 } },
      { ...charge, exit },
    ]);
    evidence.request = { ...theRun, input: { ...asked, at: 99 } };
    expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(
      outcome,
    );
    const after = bytes();
    for (const _ of [2, 3])
      expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(
        outcome,
      );
    expect(bytes()).toEqual(after);
    expect(sent).toEqual([]);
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
      key: null,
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
      said(
        await exitOf(
          handOver(
            other,
            asked,
            { ...all(records), request: { ...theRun, program: "gift" } },
            options,
          ),
        ),
      ),
    ).toContain('the log holds program "buy"');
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

describe.each([
  { name: "finished", checkpointed: false },
  { name: "finished-no-key-checkpointed", checkpointed: true },
])("a finished 0.40.1 log, $name", ({ name, checkpointed }) => {
  const declined = { _tag: "err" as const, error: { _tag: "declined" } };
  const outcomeOf = (value: unknown) => {
    const exit = value as { value?: { hold?: string; receipt?: string } };
    return exit?.value?.hold !== undefined && exit.value.receipt !== undefined;
  };
  const refuses = async (
    log: ReturnType<typeof opened>,
    records: Recorded[],
    says: string,
  ) => {
    const before = log.bytes();
    const refused = await exitOf(
      handOver(buy, asked, all(records), log.options),
    );
    expect(said(refused)).toContain(says);
    expect(log.bytes()).toEqual(before);
    expect(log.sent).toEqual([]);
  };

  it("gives its result when the records add up to it, and writes nothing", async () => {
    const { options, records, sent, bytes } = opened(name);
    const before = bytes();
    for (const _ of [1, 2])
      expect(await exitOf(handOver(buy, asked, all(records), options))).toEqual(
        paid,
      );
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it("gives a typed failure the records add up to", async () => {
    const { options, records, sent, bytes, edit } = opened(name);
    const [reserve, charge] = records as [Recorded, Recorded];
    edit((_key, value) => {
      const paidCharge = value as { value?: { receipt?: string } } | null;
      return paidCharge?.value?.receipt === undefined ? value : declined;
    });
    const before = bytes();
    const evidence = all([reserve, { ...charge, exit: declined }]);
    expect(await exitOf(handOver(buy, asked, evidence, options))).toEqual(
      End.fail({ _tag: "declined" }),
    );
    expect(bytes()).toEqual(before);
    expect(sent).toEqual([]);
  });

  it.each([
    { what: "a decline", exit: declined },
    {
      what: "another receipt",
      exit: { _tag: "ok", value: { hold: "tea#1", receipt: "WRONG" } },
    },
  ])("is refused when it ended in $what and the records did not", async ({
    exit,
  }) => {
    const log = opened(name);
    log.edit((_key, value) => (outcomeOf(value) ? exit : value));
    await refuses(log, log.records, "the log ended in");
  });

  it("is refused when it ended in success and the charge was declined", async () => {
    const log = opened(name);
    const [reserve, charge] = log.records as [Recorded, Recorded];
    // Both answers say declined, and only the end does not.
    log.edit((_key, value) => {
      const paidCharge = value as { value?: { receipt?: string } } | null;
      return paidCharge?.value?.receipt === undefined || outcomeOf(value)
        ? value
        : declined;
    });
    await refuses(
      log,
      [reserve, { ...charge, exit: declined }],
      "the log ended in",
    );
  });

  it("is refused when the records leave a call open", async () => {
    const log = opened(name);
    // The old host saved its end and not the charge.
    const held = log.records.slice(0, 1);
    await refuses(
      log,
      held,
      checkpointed ? "no record of part 2" : "differ on part 2",
    );
  });

  it.runIf(checkpointed)(
    "is refused when only a checkpoint differs",
    async () => {
      for (const what of ["WRONG receipt", "a missing answer"]) {
        const log = opened(name);
        log.edit((key, value) => {
          if (key !== "snapshot" || value === null) return value;
          const held = value as { state: { answers?: unknown[] } };
          const state =
            what === "a missing answer"
              ? { ...held.state, ...(held.state.answers && { answers: [] }) }
              : JSON.parse(
                  JSON.stringify(held.state).replaceAll("r1:900", "WRONG"),
                );
          return { ...held, state };
        });
        await refuses(log, log.records, "a checkpoint says");
      }
    },
  );
});
