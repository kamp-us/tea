/**
 * The one-time hand-over that docs/how-to/upgrade-a-logged-effect-host.md
 * shows. It is a recipe for an operator, not part of the shipped example: a host
 * that ran it on every open would be the permanent shim the page warns about.
 */

import { isDeepStrictEqual } from "node:util";
import { Effect, Exit as End } from "effect";
import { z } from "zod";
import {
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
  schemas,
  type Tool,
} from "../../examples/saved-answers-effect";
import { eventSourcedStore } from "../persistence";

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
