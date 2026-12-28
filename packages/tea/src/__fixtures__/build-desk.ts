/**
 * A build desk whose one outside write is "start a build", and the build service
 * it writes to. The service is an in-process fake that keeps what a real one
 * would: under one key, the canonical input, the first outcome and which transports
 * are closed off, in one step.
 *
 * `writes`, `attempts` and the desk's own `applied` are counted apart, because a
 * restart is only right when the three can differ: many attempts, one write, one
 * applied answer.
 */
import { z } from "zod";
import { Cmd, defineMachine, Outcome } from "../index";
import type { Journal } from "../internal/journal";
import { eventSourcedStore } from "../persistence";

const input = z.object({ request: z.string(), commit: z.string() });

/** What the desk asks for: one request's build of one commit. */
export type BuildInput = z.infer<typeof input>;
export type Refused = "refused" | "conflict" | "busy";

export const startBuild = Cmd.define("start_build", {
  input,
  ok: z.object({ build: z.string() }),
  err: ["refused", "conflict", "busy"],
  loggedCmd: {
    keep: (cmd) => cmd,
    // A cancelled or answered request no longer asks for its build.
    restore: (kept, state) =>
      (state as Desk).requests[kept.request]?.status === "waiting"
        ? kept
        : null,
  },
});
export type StartBuild = ReturnType<typeof startBuild>;

const command = input.extend({ _tag: z.literal("start_build") });
const request = z.object({
  commit: z.string(),
  status: z.string(),
  /** Failures the service reported. A reply that never came is not one. */
  reported: z.number(),
});
const desk = z.object({
  requests: z.record(z.string(), request),
  applied: z.number(),
});
export type Desk = z.infer<typeof desk>;
export type DeskMsg =
  | ({ readonly _tag: "ask" } & BuildInput)
  | { readonly _tag: "cancel"; readonly request: string };

const settle = (
  state: Desk,
  id: string,
  change: Partial<Desk["requests"][string]>,
): Desk => {
  const found = state.requests[id];
  return found === undefined
    ? state
    : {
        requests: { ...state.requests, [id]: { ...found, ...change } },
        applied: state.applied + 1,
      };
};

/** @param retries how many reported `busy` answers the desk sends again after. */
export const deskMachine = (retries = 0) =>
  defineMachine({
    types: { model: {} as Desk, msg: {} as DeskMsg },
    cmds: [startBuild],
    init: () => [{ requests: {}, applied: 0 }, []],
    update: {
      ask: (s, { request, commit }) => [
        {
          ...s,
          requests: {
            ...s.requests,
            [request]: { commit, status: "waiting", reported: 0 },
          },
        },
        [startBuild({ request, commit })],
      ],
      cancel: (s, m) => [settle(s, m.request, { status: "cancelled" }), []],
      start_build_ok: (s, { cmd, value }) => [
        settle(s, cmd.request, { status: `built ${value.build}` }),
        [],
      ],
      start_build_err: (s, { cmd, error }) => {
        const reported = (s.requests[cmd.request]?.reported ?? 0) + 1;
        const again = error._tag === "busy" && reported <= retries;
        return [
          settle(s, cmd.request, {
            reported,
            status: again ? "waiting" : error._tag,
          }),
          again
            ? [startBuild({ request: cmd.request, commit: cmd.commit })]
            : [],
        ];
      },
    },
  });

export const deskStore = (journal: Journal) =>
  eventSourcedStore(journal, {
    state: desk,
    command,
    message: z.discriminatedUnion("_tag", [
      input.extend({ _tag: z.literal("ask") }),
      z.object({ _tag: z.literal("cancel"), request: z.string() }),
      z.object({
        _tag: z.literal("start_build_ok"),
        cmd: command,
        value: z.object({ build: z.string() }),
        at: z.number(),
      }),
      z.object({
        _tag: z.literal("start_build_err"),
        cmd: command,
        error: z.object({
          _tag: z.enum(["refused", "conflict", "busy", "malformed_result"]),
        }),
        at: z.number(),
      }),
    ]),
  });

// === The integration: it knows the receiver, so it owns the key ===

/** One build per request. The commit is input, not identity: B may build C too. */
export const buildKey = (cmd: BuildInput) => `build:${cmd.request}`;

export type BuildOutcome =
  | { readonly _tag: "Ok"; readonly value: { readonly build: string } }
  | { readonly _tag: "Err"; readonly error: { readonly _tag: Refused } };

/** What the receiver keeps under one business key. */
interface Kept {
  /** The canonical input the key stands for, fixed by the first call that claims it. */
  readonly input: string;
  /** The first outcome; `undefined` while every transport so far was closed off. */
  readonly outcome: BuildOutcome | undefined;
  /** Transports up to this one can no longer land. */
  readonly closed: number;
}

const canonical = ({ request, commit }: BuildInput) =>
  JSON.stringify([request, commit]);
const conflict: BuildOutcome = Outcome.err({ _tag: "conflict" });

/**
 * The receiver. Every method is one atomic step, as a real one's transaction is,
 * and every one that reads a key compares the input the key stands for.
 */
export class BuildService {
  /** Builds really started. */
  readonly writes: string[] = [];
  /** Requests that reached the service, whatever it answered. */
  attempts = 0;
  private readonly kept = new Map<string, Kept>();

  /**
   * The transport a send made now travels on. It is a number beside the business
   * key, never part of it, so a fresh one still names the same operation.
   */
  transport(key: string): number {
    return (this.kept.get(key)?.closed ?? 0) + 1;
  }

  /**
   * Take a build once under `key`; `propose` says what a first acceptance is. An
   * outcome the key already has answers every transport. A closed transport that
   * finds none is not taken and is no outcome, so it throws.
   */
  start(
    key: string,
    input: BuildInput,
    {
      propose = "accept",
      transport = this.transport(key),
    }: {
      readonly propose?: "accept" | "refuse";
      readonly transport?: number;
    } = {},
  ): BuildOutcome {
    this.attempts += 1;
    const known = this.find(key, input);
    if (known !== undefined) return known;
    const closed = this.kept.get(key)?.closed ?? 0;
    if (transport <= closed)
      throw new Error(`transport ${transport} for "${key}" was closed off`);
    const outcome: BuildOutcome =
      propose === "accept"
        ? Outcome.ok({ build: `b${this.writes.length + 1}` })
        : Outcome.err({ _tag: "refused" });
    if (propose === "accept")
      this.writes.push(`${input.request}/${input.commit}`);
    this.kept.set(key, { input: canonical(input), outcome, closed });
    return outcome;
  }

  /**
   * The first outcome for this input, or `conflict` when the key stands for another
   * one. Read only: `undefined` says nothing about a request still on its way.
   */
  find(key: string, input: BuildInput): BuildOutcome | undefined {
    const kept = this.kept.get(key);
    if (kept === undefined) return undefined;
    return kept.input === canonical(input) ? kept.outcome : conflict;
  }

  /** What `find` says, or, in the same step, every transport so far closed off. */
  findOrClose(key: string, input: BuildInput): BuildOutcome | "closed" {
    const known = this.find(key, input);
    if (known !== undefined) return known;
    this.kept.set(key, {
      input: canonical(input),
      outcome: undefined,
      closed: this.transport(key),
    });
    return "closed";
  }
}
