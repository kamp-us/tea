/**
 * A build desk whose one outside write is "start a build", and the build service
 * it writes to. The service is an in-process fake that keeps what a real one
 * would: under one key, the canonical input and the first outcome, in one step.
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

/** The receiver. Every method is one atomic step, as a real one's transaction is. */
export class BuildService {
  /** Builds really started. */
  readonly writes: string[] = [];
  /** Requests that reached the service, whatever it answered. */
  attempts = 0;
  private readonly kept = new Map<
    string,
    { readonly input: string; readonly outcome: BuildOutcome } | "closed"
  >();

  /** Take a build once under `key`; `propose` says what a first acceptance is. */
  start(
    key: string,
    { request, commit }: BuildInput,
    propose: "accept" | "refuse" = "accept",
  ): BuildOutcome {
    this.attempts += 1;
    const canonical = JSON.stringify([request, commit]);
    const kept = this.kept.get(key);
    if (kept === "closed") return Outcome.err({ _tag: "conflict" });
    if (kept !== undefined)
      return kept.input === canonical
        ? kept.outcome
        : Outcome.err({ _tag: "conflict" });
    const outcome: BuildOutcome =
      propose === "accept"
        ? Outcome.ok({ build: `b${this.writes.length + 1}` })
        : Outcome.err({ _tag: "refused" });
    if (propose === "accept") this.writes.push(`${request}/${commit}`);
    this.kept.set(key, { input: canonical, outcome });
    return outcome;
  }

  /** Read only. `undefined` says nothing about a request still on its way. */
  find(key: string): BuildOutcome | undefined {
    const kept = this.kept.get(key);
    return kept === "closed" ? undefined : kept?.outcome;
  }

  /** The first outcome, or, in the same step, a refusal of every later arrival. */
  findOrClose(key: string): BuildOutcome | "closed" {
    const kept = this.kept.get(key) ?? "closed";
    this.kept.set(key, kept);
    return kept === "closed" ? kept : kept.outcome;
  }
}
