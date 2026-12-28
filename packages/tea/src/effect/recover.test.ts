/**
 * What a restart does with work it may already have sent, through the public
 * `run` of both engines. The receiver is an in-process fake that keeps its key,
 * input and first outcome in one step (`__fixtures__/build-desk`).
 *
 * A process that dies is a run whose handler never returns and whose `stop()`
 * gives up on it: nothing it does later reaches the log (ADR 0025).
 */
import { Context, Effect, Scope } from "effect";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type BuildInput,
  type BuildOutcome,
  BuildService,
  buildKey,
  type Desk,
  type DeskMsg,
  deskMachine,
  deskStore,
  type Refused,
  type StartBuild,
  startBuild,
} from "../__fixtures__/build-desk";
import { Cmd, defineMachine, logLedger, Outcome, owed } from "../index";
import type { Journal } from "../internal/journal";
import { memoryJournal } from "../mem";
import { eventSourcedStore, type LogGuard } from "../persistence";
import * as promise from "../promise";
import { detachWorkOf } from "../pure/core";
import * as effect from "./index";

type Answer = promise.RecoveryAnswer<
  Outcome<{ build: string }, { _tag: Refused }>
>;
/** One engine-neutral cell: what it sends, and how it recovers. */
interface Plan {
  readonly send: (cmd: StartBuild) => Promise<BuildOutcome>;
  readonly recovery:
    | { readonly _tag: "repeat" }
    | { readonly _tag: "receipt" }
    | { readonly _tag: "hold" }
    | {
        readonly _tag: "query";
        readonly withinMs?: number;
        readonly ask: (
          cmd: BuildInput,
          signal?: AbortSignal,
        ) => Promise<Answer>;
      };
}
interface Live {
  readonly dispatch: (msg: DeskMsg) => Promise<void>;
  /** Dispatch the build a person found for delivery `id`. */
  readonly answer: (
    id: number,
    cmd: BuildInput,
    build: string,
  ) => Promise<void>;
  readonly getState: () => Desk;
  readonly idle: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly reports: unknown[];
}
type Boot = (journal: Journal, plan: Plan, retries?: number) => Promise<Live>;

const HOLD = "look the key up on the build service's own page";

const unasked = (tag: "repeat" | "receipt" | "hold") =>
  (
    ({
      repeat: { _tag: "repeat" },
      receipt: { _tag: "receipt", key: buildKey },
      hold: { _tag: "hold", key: buildKey, check: HOLD },
    }) as const
  )[tag];

const bootPromise: Boot = async (journal, plan, retries) => {
  const reports: unknown[] = [];
  const { recovery } = plan;
  const live = await promise.run(deskMachine(retries), {
    store: deskStore(journal),
    disposeTimeoutMs: 5,
    onError: (error) => void reports.push(error),
    interpret: {
      start_build: promise.recover(
        plan.send,
        recovery._tag === "query"
          ? {
              _tag: "query",
              key: buildKey,
              withinMs: recovery.withinMs ?? 1_000,
              ask: (cmd, _ctx, signal) => recovery.ask(cmd, signal),
            }
          : unasked(recovery._tag),
      ),
    },
  }).ready;
  return {
    dispatch: (msg) => live.dispatchOnce(msg),
    answer: (id, cmd, build) =>
      live.dispatchOnce(found(cmd, build), { answerTo: id }),
    getState: live.getState,
    idle: live.idle,
    stop: live.stop,
    reports,
  };
};

/** The Effect cell reads its transport from a service, so `R` is on the path. */
class Transport extends Context.Service<Transport, Plan>()("Transport") {}

const bootEffect: Boot = async (journal, plan, retries) => {
  const reports: unknown[] = [];
  const { recovery } = plan;
  const scope = Scope.makeUnsafe();
  const live = await Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* effect.run(deskMachine(retries), {
        store: deskStore(journal),
        disposeTimeoutMs: 5,
        onError: (error) => void reports.push(error),
        interpret: {
          start_build: effect.recover(
            (cmd) =>
              Effect.gen(function* () {
                const { send } = yield* Transport;
                const outcome = yield* Effect.promise(() => send(cmd));
                if ((outcome as unknown) === owed()) return owed();
                return outcome._tag === "Ok"
                  ? outcome.value
                  : yield* Effect.fail(outcome.error);
              }),
            recovery._tag === "query"
              ? {
                  _tag: "query",
                  key: buildKey,
                  withinMs: recovery.withinMs ?? 1_000,
                  ask: (cmd) =>
                    Effect.gen(function* () {
                      const { recovery } = yield* Transport;
                      if (recovery._tag !== "query") throw new Error("no ask");
                      return yield* Effect.tryPromise((signal) =>
                        recovery.ask(cmd, signal),
                      );
                    }),
                }
              : unasked(recovery._tag),
          ),
        },
      });
      return yield* handle.ready;
    }).pipe(Scope.provide(scope), Effect.provideService(Transport, plan)),
  );
  return {
    dispatch: (msg) => Effect.runPromise(live.dispatchOnce(msg)),
    answer: (id, cmd, build) =>
      Effect.runPromise(live.dispatchOnce(found(cmd, build), { answerTo: id })),
    getState: live.getState,
    idle: () => Effect.runPromise(live.idle()),
    stop: () => Effect.runPromise(live.stop()),
    reports,
  };
};

const found = (cmd: BuildInput, build: string) => ({
  _tag: "start_build_ok" as const,
  cmd: startBuild(cmd),
  value: { build },
  at: 5,
});
const never = () => new Promise<never>(() => {});
const A = { request: "A", commit: "C" };
const B = { request: "B", commit: "C" };
const send =
  (service: BuildService, propose?: "accept" | "refuse"): Plan["send"] =>
  async (cmd) =>
    service.start(buildKey(cmd), cmd, { propose });
type Ask = Extract<Plan["recovery"], { _tag: "query" }>["ask"];
/** Reads only: an absence may still be a request on its way. */
const reading =
  (service: BuildService): Ask =>
  async (cmd) => {
    const answer = service.find(buildKey(cmd), cmd);
    return answer
      ? { _tag: "settled", answer }
      : { _tag: "unknown", why: "not found" };
  };
/** Closes the earlier transports off when there is no outcome to give. */
const closing =
  (service: BuildService): Ask =>
  async (cmd) => {
    const answer = service.findOrClose(buildKey(cmd), cmd);
    return answer === "closed"
      ? { _tag: "cannot_land" }
      : { _tag: "settled", answer };
  };
const receipt = (send: Plan["send"]): Plan => ({
  send,
  recovery: { _tag: "receipt" },
});
const surviving = async (journal: Journal) =>
  logLedger(await deskStore(journal).readLog())
    .surviving()
    .map(({ id, effect }) => ({ id, request: effect.request }));
const notices = (live: Live) =>
  live.reports.filter(
    (r): r is promise.UnresolvedDeliveryNotice =>
      r instanceof promise.UnresolvedDeliveryNotice,
  );

/** Run until the process dies inside the handler, before or after the service took it. */
async function dies(
  boot: Boot,
  journal: Journal,
  service: BuildService,
  when: "before" | "after",
  msg?: DeskMsg,
) {
  let entered = false;
  const plan = receipt(async (cmd) => {
    if (when === "after") service.start(buildKey(cmd), cmd);
    entered = true;
    return never();
  });
  // A wake re-hands the work inside boot, so `ready` never comes either.
  void boot(journal, plan).then((live) => {
    if (msg) void live.dispatch(msg).catch(() => {});
  });
  await vi.waitFor(() => expect(entered).toBe(true));
  // The process is gone: this run is never touched again.
}

for (const [engine, boot] of [
  ["promise", bootPromise],
  ["effect", bootEffect],
] as const)
  describe(`${engine}: work a restart may already have sent`, () => {
    describe("receipt: the receiver keeps the key, the input and its first outcome", () => {
      it("dies before acceptance: one build, one applied answer", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        expect(service.writes).toEqual([]);
        const live = await boot(journal, receipt(send(service)));
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 1,
          requests: { A: { status: "built b1" } },
        });
        expect([service.writes, service.attempts]).toEqual([["A/C"], 1]);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it("dies three times after acceptance: four attempts, one build, one applied answer; B builds C again", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        await dies(boot, journal, service, "after");
        await dies(boot, journal, service, "after");
        expect([service.writes, service.attempts]).toEqual([["A/C"], 3]);
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
        // Another process, another transport, the same key.
        const live = await boot(journal, receipt(send(service)));
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 1,
          requests: { A: { status: "built b1" } },
        });
        expect([service.writes, service.attempts]).toEqual([["A/C"], 4]);
        await live.dispatch({ _tag: "ask", ...B });
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 2,
          requests: { A: { status: "built b1" }, B: { status: "built b2" } },
        });
        expect(service.writes).toEqual(["A/C", "B/C"]);
        await live.stop();
      });

      it("the first refusal stands when a later attempt would be accepted", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        service.start(buildKey(A), A, { propose: "refuse" });
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        const live = await boot(journal, receipt(send(service, "accept")));
        await live.idle();
        expect(live.getState().requests.A).toMatchObject({
          status: "refused",
          reported: 1,
        });
        expect(service.writes).toEqual([]);
        await live.stop();
      });

      it("a receiver that is down at the restart: the operation stays owed by key, and fresh work and the run go on", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        const live = await boot(
          journal,
          receipt(async (cmd) => {
            if (cmd.request === "A") throw new Error("ECONNREFUSED");
            return service.start(buildKey(cmd), cmd);
          }),
        );
        await live.dispatch({ _tag: "ask", ...B });
        await live.idle();
        expect(live.getState().requests).toMatchObject({
          A: { status: "waiting", reported: 0 },
          B: { status: "built b2" },
        });
        expect(notices(live)).toMatchObject([
          { operation: "start_build", delivery: 1, key: "build:A" },
        ]);
        expect(String(live.reports[0])).toContain("ECONNREFUSED");
        await live.stop();
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
      });
    });

    describe("receipt: what a second send gives back is evidence about the first", () => {
      const replies = [
        ["a value of the wrong type", Outcome.ok({ build: 7 })],
        ["a value with no build", Outcome.ok({})],
        ["a refusal the Cmd does not declare", Outcome.err({ _tag: "nope" })],
        ["the settled Msg itself", { _tag: "start_build_ok" }],
        ["nothing", null],
      ] as const;
      it.each(
        replies,
      )("%s leaves X owed by key, Y builds, and a real receipt then settles X", async (_name, reply) => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        const live = await boot(
          journal,
          receipt(async (cmd) =>
            cmd.request === "A"
              ? (reply as unknown as BuildOutcome)
              : service.start(buildKey(cmd), cmd),
          ),
        );
        await live.dispatch({ _tag: "ask", ...B });
        await live.idle();
        expect(live.getState().requests).toMatchObject({
          A: { status: "waiting", reported: 0 },
          B: { status: "built b2" },
        });
        expect(live.reports).toHaveLength(1);
        expect(notices(live)).toMatchObject([
          {
            operation: "start_build",
            delivery: 1,
            key: "build:A",
            nextCheck: expect.stringContaining("the next restart"),
          },
        ]);
        await live.stop();
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
        const next = await boot(journal, receipt(send(service)));
        await next.idle();
        expect(next.getState().requests.A?.status).toBe("built b1");
        await next.stop();
        expect(await surviving(journal)).toEqual([]);
        expect(service.writes).toEqual(["A/C", "B/C"]);
      });

      it("a first send that replies with a wrong value did reply: it settles malformed_result", async () => {
        const journal = memoryJournal();
        const wrong = Outcome.ok({ build: 7 }) as unknown as BuildOutcome;
        const live = await boot(
          journal,
          receipt(async () => wrong),
        );
        await live.dispatch({ _tag: "ask", ...A });
        await live.idle();
        expect(live.getState().requests.A?.status).toBe("malformed_result");
        expect(live.reports).toEqual([]);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });
    });

    describe("a failure the log already keeps, which the State asks about again", () => {
      /** Delivery 1 was answered `busy`, and the process died before confirming it. */
      async function busyKept() {
        const journal = memoryJournal();
        const service = new BuildService();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        await deskStore(journal).appendMessage({
          _tag: "message",
          id: JSON.stringify(["answer", 1, 0]),
          at: 1,
          msg: {
            _tag: "start_build_err",
            cmd: startBuild(A),
            error: { _tag: "busy" },
            at: 1,
          },
        });
        return { journal, service };
      }
      it.each([
        ["cannot_land", "query"],
        ["repeat", "repeat"],
      ] as const)("%s does not send it over that answer: only the retry is sent", async (_name, tag) => {
        const { journal, service } = await busyKept();
        const plan: Plan = {
          send: send(service),
          recovery:
            tag === "repeat"
              ? { _tag: "repeat" }
              : {
                  _tag: "query",
                  ask: async () => ({ _tag: "cannot_land" }) as const,
                },
        };
        const live = await boot(journal, plan, 1);
        await live.idle();
        expect(service.attempts).toBe(1);
        expect(live.getState().requests.A).toMatchObject({
          reported: 1,
          status: "built b1",
        });
        await live.stop();
      });

      it("a receipt that says something else than the kept answer leaves it owed", async () => {
        const { journal, service } = await busyKept();
        const live = await boot(journal, receipt(send(service)), 1);
        await live.idle();
        expect(notices(live)).toMatchObject([
          {
            delivery: 1,
            key: "build:A",
            why: expect.stringContaining("already keeps another answer"),
          },
        ]);
        expect(live.getState()).toMatchObject({
          applied: 2,
          requests: { A: { status: "built b1", reported: 1 } },
        });
        await live.stop();
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
      });
    });

    describe("a call made again whose outcome is still not known", () => {
      const toldOwed = async () => owed() as unknown as BuildOutcome;
      const cannotLand: Ask = async () => ({ _tag: "cannot_land" });

      it.each([
        ["receipt", { _tag: "receipt" }, "build:A"],
        ["repeat", { _tag: "repeat" }, undefined],
        [
          "query, once it cannot land",
          { _tag: "query", ask: cannotLand },
          "build:A",
        ],
      ] as const)("%s: owed() is reported on each restart, while Y builds, and its answer settles it", async (_name, recovery, key) => {
        const service = new BuildService();
        const journal = memoryJournal();
        // The first call says owed() on purpose: nothing is reported.
        const first = await boot(journal, { send: toldOwed, recovery });
        await first.dispatch({ _tag: "ask", ...A });
        await first.idle();
        expect(first.reports).toEqual([]);
        await first.stop();

        const live = await boot(journal, {
          send: async (cmd) =>
            cmd.request === "A"
              ? toldOwed()
              : service.start(buildKey(cmd), cmd),
          recovery,
        });
        await live.dispatch({ _tag: "ask", ...B });
        await live.idle();
        expect(live.reports).toMatchObject([
          {
            operation: "start_build",
            delivery: 1,
            key,
            why: expect.stringContaining("owed()"),
            nextCheck: expect.stringContaining("answerTo: 1"),
          },
        ]);
        expect(live.reports[0]).toBeInstanceOf(
          promise.UnresolvedDeliveryNotice,
        );
        expect(live.getState().requests).toMatchObject({
          A: { status: "waiting" },
          B: { status: "built b1" },
        });
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
        await live.answer(1, A, "b9");
        await live.idle();
        expect(live.getState().requests.A?.status).toBe("built b9");
        expect(live.reports).toHaveLength(1);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it("an answer that arrives before owed() returns leaves nothing to report", async () => {
        const journal = memoryJournal();
        await dies(boot, journal, new BuildService(), "before", {
          _tag: "ask",
          ...A,
        });
        let out = false;
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const live = await boot(journal, {
          send: async () => {
            out = true;
            await held;
            return toldOwed();
          },
          recovery: { _tag: "query", ask: cannotLand },
        });
        await vi.waitFor(() => expect(out).toBe(true));
        const answered = live.answer(1, A, "b9");
        await vi.waitFor(async () =>
          expect(await surviving(journal)).toEqual([]),
        );
        release();
        await answered;
        await live.idle();
        expect(live.getState().requests.A?.status).toBe("built b9");
        expect(live.reports).toEqual([]);
        await live.stop();
      });
    });

    describe("query: the receiver can say what happened", () => {
      const asking = (
        service: BuildService,
        ask: Ask,
        withinMs?: number,
      ): Plan => ({
        send: send(service),
        recovery: { _tag: "query", ask, withinMs },
      });

      it("applies the original receipt without another attempt", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        const live = await boot(journal, asking(service, reading(service)));
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 1,
          requests: { A: { status: "built b1" } },
        });
        expect([service.writes, service.attempts]).toEqual([["A/C"], 1]);
        expect(live.reports).toEqual([]);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it.each([
        "before",
        "after",
      ] as const)("a closed transport that turns up %s the fresh one builds nothing, and request A:2 is another request", async (when) => {
        const service = new BuildService();
        const journal = memoryJournal();
        const old = service.transport(buildKey(A));
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        const A2 = { request: "A:2", commit: "C" };
        service.start(buildKey(A2), A2);
        const late = () => service.start(buildKey(A), A, { transport: old });
        const live = await boot(journal, {
          send: async (cmd) => {
            if (when === "before" && cmd.request === "A")
              expect(late).toThrow("closed off");
            return service.start(buildKey(cmd), cmd);
          },
          recovery: { _tag: "query", ask: closing(service) },
        });
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 1,
          requests: { A: { status: "built b2" } },
        });
        // The same input under the same key: the original receipt, not a build.
        if (when === "after")
          expect(late()).toEqual(Outcome.ok({ build: "b2" }));
        expect(service.writes).toEqual(["A:2/C", "A/C"]);
        expect(live.reports).toEqual([]);
        await live.dispatch({ _tag: "ask", ...A2 });
        await live.idle();
        expect(live.getState().requests["A:2"]?.status).toBe("built b1");
        expect(service.writes).toEqual(["A:2/C", "A/C"]);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it("a restart that dies on the fresh transport has that one closed too, and the third builds once", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        let second = 0;
        void boot(journal, {
          send: async (cmd) => {
            second = service.transport(buildKey(cmd));
            return never();
          },
          recovery: { _tag: "query", ask: closing(service) },
        });
        await vi.waitFor(() => expect(second).toBe(2));
        const live = await boot(journal, asking(service, closing(service)));
        await live.idle();
        for (const transport of [1, second])
          expect(service.start(buildKey(A), A, { transport })).toEqual(
            Outcome.ok({ build: "b1" }),
          );
        expect(service.writes).toEqual(["A/C"]);
        expect(live.getState()).toMatchObject({
          applied: 1,
          requests: { A: { status: "built b1" } },
        });
        await live.stop();
      });

      it.each([
        ["accept", "find", reading, "built b1"],
        ["refuse", "find", reading, "refused"],
        ["accept", "findOrClose", closing, "built b1"],
        ["refuse", "findOrClose", closing, "refused"],
      ] as const)("another commit under a request with a first %s: %s answers conflict, and the corrected commit gets the original receipt", async (propose, _method, ask, original) => {
        const service = new BuildService();
        const journal = memoryJournal();
        service.start(buildKey(A), A, { propose });
        await dies(boot, journal, service, "before", {
          _tag: "ask",
          request: "A",
          commit: "D",
        });
        const live = await boot(journal, asking(service, ask(service)));
        await live.idle();
        expect(live.getState().requests.A).toMatchObject({
          commit: "D",
          status: "conflict",
        });
        expect(service.attempts).toBe(1);
        await live.dispatch({ _tag: "ask", ...A });
        await live.idle();
        expect(live.getState()).toMatchObject({
          applied: 2,
          requests: { A: { commit: "C", status: original } },
        });
        expect(service.writes).toEqual(propose === "accept" ? ["A/C"] : []);
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it.each([
        ["a value of the wrong type", Outcome.ok({ build: 7 })],
        ["a value with no build", Outcome.ok({})],
        ["a refusal the Cmd does not declare", Outcome.err({ _tag: "nope" })],
        [
          "tea's own word for a bad value",
          Outcome.err({ _tag: "malformed_result", issues: [] }),
        ],
        ["the settled Msg itself", { _tag: "start_build_ok" }],
        ["a bare string", "ok"],
        ["null", null],
      ])("a record that is %s proves nothing: X stays owed on both restarts, and Y builds once", async (_name, answer) => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        const ask = async () =>
          ({ _tag: "settled", answer }) as unknown as Answer;
        for (const commit of ["D", "E"]) {
          const live = await boot(journal, asking(service, ask));
          await live.dispatch({ _tag: "ask", request: commit, commit });
          await live.idle();
          expect(live.getState().requests).toMatchObject({
            A: { status: "waiting", reported: 0 },
            [commit]: { status: expect.stringContaining("built") },
          });
          expect(live.reports).toHaveLength(1);
          expect(notices(live)).toMatchObject([
            {
              operation: "start_build",
              key: "build:A",
              nextCheck: "the next restart asks the receiver again",
            },
          ]);
          await live.stop();
          expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
        }
        expect([service.writes, service.attempts]).toEqual([
          ["A/C", "D/D", "E/E"],
          3,
        ]);
        // The real record settles it.
        const live = await boot(journal, asking(service, reading(service)));
        await live.idle();
        expect(live.getState().requests.A?.status).toBe("built b1");
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it.each([
        [
          "a racing absence",
          "not found, and it may still arrive",
          async () => ({
            _tag: "unknown" as const,
            why: "not found, and it may still arrive",
          }),
        ],
        [
          "a failed query",
          "asking the receiver failed",
          async () => {
            throw new Error("503");
          },
        ],
        ["a timeout", "did not answer within 20 ms", never],
        [
          "an answer that is not one",
          "does not say what happened",
          async () => ({ _tag: "ok" }) as unknown as Answer,
        ],
      ])("%s: X stays unknown on both restarts while a new Y builds once", async (_name, why, ask) => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        const first = await boot(journal, asking(service, ask, 20));
        await first.idle();
        expect(notices(first)).toHaveLength(1);
        await first.stop();

        const second = await boot(journal, asking(service, ask, 20));
        await second.dispatch({ _tag: "ask", request: "Y", commit: "D" });
        await second.idle();
        expect(second.getState()).toMatchObject({
          applied: 1,
          requests: {
            A: { status: "waiting", reported: 0 },
            Y: { status: "built b1" },
          },
        });
        expect([service.writes, service.attempts]).toEqual([["Y/D"], 1]);
        expect(notices(second)).toMatchObject([
          {
            operation: "start_build",
            key: "build:A",
            why: expect.stringContaining(why),
            nextCheck: "the next restart asks the receiver again",
          },
        ]);
        await second.stop();
        expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
      });

      it("a question still out does not hold up new work, and stop() does not wait for it", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        let gaveUp = false;
        const live = await boot(
          journal,
          asking(
            service,
            (_cmd, signal) => {
              signal?.addEventListener("abort", () => {
                gaveUp = true;
              });
              return never();
            },
            60_000,
          ),
        );
        await live.dispatch({ _tag: "ask", request: "Y", commit: "D" });
        await vi.waitFor(() =>
          expect(live.getState().requests.Y?.status).toBe("built b1"),
        );
        expect(gaveUp).toBe(false);
        await live.stop();
        expect(gaveUp).toBe(true);
        expect(notices(live)).toMatchObject([{ key: "build:A" }]);
      });

      it.each([
        "an answer dispatched",
        "a cancel folded",
      ] as const)("%s while the question is out: its timeout reports nothing owed", async (what) => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "after", { _tag: "ask", ...A });
        const live = await boot(journal, asking(service, never, 30));
        if (what === "a cancel folded")
          await live.dispatch({ _tag: "cancel", request: "A" });
        else await live.answer(1, A, "b1");
        await live.idle();
        expect(live.reports).toEqual([]);
        expect(live.getState().requests.A?.status).toBe(
          what === "a cancel folded" ? "cancelled" : "built b1",
        );
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });

      it("a cancel that folds while the question is out confirms the delivery, and sends nothing", async () => {
        const service = new BuildService();
        const journal = memoryJournal();
        await dies(boot, journal, service, "before", { _tag: "ask", ...A });
        let answer: (value: Answer) => void = () => {};
        const live = await boot(
          journal,
          asking(
            service,
            () =>
              new Promise<Answer>((resolve) => {
                answer = resolve;
              }),
          ),
        );
        await live.dispatch({ _tag: "cancel", request: "A" });
        answer({ _tag: "cannot_land" });
        await live.idle();
        expect(service.attempts).toBe(0);
        expect(live.getState().requests.A?.status).toBe("cancelled");
        await live.stop();
        expect(await surviving(journal)).toEqual([]);
      });
    });

    it("hold: reports the key and the check, never sends again, and lets new work through", async () => {
      const service = new BuildService();
      const journal = memoryJournal();
      await dies(boot, journal, service, "after", { _tag: "ask", ...A });
      const plan: Plan = { send: send(service), recovery: { _tag: "hold" } };
      await (await boot(journal, plan)).stop();
      const live = await boot(journal, plan);
      await live.dispatch({ _tag: "ask", ...B });
      await live.idle();
      expect(service.writes).toEqual(["A/C", "B/C"]);
      expect(service.attempts).toBe(2);
      expect(notices(live)).toMatchObject([
        { key: "build:A", nextCheck: HOLD },
      ]);
      await live.stop();
      expect(await surviving(journal)).toEqual([{ id: 1, request: "A" }]);
    });

    it("work a restart commits for the first time is a first send, even for a cell that holds", async () => {
      const service = new BuildService();
      const journal = memoryJournal();
      const plan: Plan = { send: send(service), recovery: { _tag: "hold" } };
      await (await boot(journal, plan)).stop();
      // The process died between admission and fold: the message is on the log, unapplied.
      const seeded = deskStore(journal);
      await seeded.appendMessage({
        _tag: "message",
        id: JSON.stringify(["caller", "a"]),
        at: 1,
        msg: { _tag: "ask", ...A },
      });
      const live = await boot(journal, plan);
      await live.idle();
      expect(service.writes).toEqual(["A/C"]);
      expect(live.reports).toEqual([]);
      expect(live.getState().requests.A?.status).toBe("built b1");
      await live.stop();
    });

    it("work whose cancel folded before the restart is confirmed without a question or a send", async () => {
      const service = new BuildService();
      const journal = memoryJournal();
      await dies(boot, journal, service, "before", { _tag: "ask", ...A });
      await deskStore(journal).appendMessage({
        _tag: "message",
        id: JSON.stringify(["caller", "c"]),
        at: 1,
        msg: { _tag: "cancel", request: "A" },
      });
      const ask = vi.fn(never);
      const live = await boot(journal, {
        send: send(service),
        recovery: { _tag: "query", ask },
      });
      await live.idle();
      expect([ask.mock.calls.length, service.attempts]).toEqual([0, 0]);
      expect(live.reports).toEqual([]);
      await live.stop();
      expect(await surviving(journal)).toEqual([]);
    });

    it("a missing reply is not a reported failure: zero retries still redelivers, and a reported `busy` spends the budget", async () => {
      const service = new BuildService();
      const journal = memoryJournal();
      const lost = await boot(
        journal,
        receipt(async (cmd) => {
          service.start(buildKey(cmd), cmd);
          throw new Error("connection reset");
        }),
        0,
      );
      await lost.dispatch({ _tag: "ask", ...A });
      await lost.idle();
      expect(lost.getState()).toMatchObject({
        applied: 0,
        requests: { A: { status: "waiting", reported: 0 } },
      });
      await lost.stop();
      const live = await boot(journal, receipt(send(service)), 0);
      await live.idle();
      expect(live.getState().requests.A).toMatchObject({
        status: "built b1",
        reported: 0,
      });
      await live.stop();

      for (const [retries, sends] of [
        [0, 1],
        [2, 3],
      ] as const) {
        const busy = vi.fn(async () => Outcome.err({ _tag: "busy" as const }));
        const run = await boot(memoryJournal(), receipt(busy), retries);
        await run.dispatch({ _tag: "ask", ...A });
        await run.idle();
        expect(busy).toHaveBeenCalledTimes(sends);
        expect(run.getState().requests.A).toMatchObject({
          status: "busy",
          reported: sends,
        });
        await run.stop();
      }
    });
  });

describe.each([
  "promise",
  "effect",
] as const)("%s: a record for a hand-written Cmd", (engine) => {
  type Msg =
    | { readonly _tag: "go" }
    | { readonly _tag: "next" }
    | {
        readonly _tag: "sent";
        readonly at: string;
        readonly ids?: Ids[] | undefined;
        readonly refunded?: boolean | undefined;
      };
  type Ids = number | { in: number[] };
  type Post = { readonly _tag: "post"; readonly note: string };
  type Sent = { readonly at: readonly string[] };
  const machine = defineMachine({
    types: { model: {} as Sent, msg: {} as Msg, cmd: {} as Post },
    init: () => [{ at: [] }, []],
    update: {
      go: (s) => [s, [{ _tag: "post", note: "n1" }]],
      next: (s) => [s, []],
      sent: (s, m) => [{ at: [...s.at, m.at] }, []],
    },
  });
  const storeOf = (journal: Journal, guard?: LogGuard, snapshotEvery = 100) =>
    eventSourcedStore(journal, {
      guard,
      snapshotEvery,
      state: z.object({ at: z.array(z.string()) }),
      message: z.discriminatedUnion("_tag", [
        z.object({ _tag: z.literal("go") }),
        z.object({ _tag: z.literal("next") }),
        z.object({
          _tag: z.literal("sent"),
          at: z.string(),
          ids: z
            .array(z.union([z.number(), z.object({ in: z.array(z.number()) })]))
            .optional(),
          refunded: z.boolean().optional(),
        }),
      ]),
      command: z.object({ _tag: z.literal("post"), note: z.string() }),
    });

  /** A log that owes "n1", and perhaps already keeps an answer to it. */
  async function owing(kept?: Msg, number: number | "part 7" = 0) {
    const journal = memoryJournal();
    const lost = await promise.run(machine, {
      store: storeOf(journal),
      onError: () => {},
      interpret: {
        post: promise.recover(
          async (): Promise<Msg> => {
            throw new Error("connection reset");
          },
          { _tag: "repeat" },
        ),
      },
    }).ready;
    await expect(lost.dispatch({ _tag: "go" })).rejects.toThrow("reset");
    await lost.stop();
    if (kept !== undefined)
      await storeOf(journal).appendMessage({
        _tag: "message",
        id:
          number === "part 7"
            ? JSON.stringify(["answer", 1, "part", 7])
            : JSON.stringify(["answer", 1, number]),
        at: 1,
        msg: kept,
      });
    return journal;
  }

  /** Wake once with the receiver saying `record`, then send "go" again. */
  async function wake(
    journal: Journal,
    record: unknown,
    tag: "query" | "receipt" = "query",
  ) {
    const reports: unknown[] = [];
    // A receipt is what the first call here, the second send, gives back.
    const handler = vi.fn(async (): Promise<void> => {
      if (tag === "receipt" && handler.mock.calls.length === 1)
        return record as undefined;
    });
    const key = (cmd: Post) => cmd.note;
    const choice = <Ask>(ask: Ask) =>
      tag === "receipt"
        ? { _tag: tag, key }
        : { _tag: tag, key, withinMs: 1_000, ask };
    const answer = { _tag: "settled", answer: record } as never;
    const onError = (error: unknown) => void reports.push(error);
    const store = storeOf(journal);
    if (engine === "promise") {
      const live = await promise.run(machine, {
        store,
        onError,
        interpret: {
          post: promise.recover(
            handler,
            choice(async () => answer),
          ),
        },
      }).ready;
      await live.idle();
      await live.dispatch({ _tag: "go" });
      const { at } = live.getState();
      await live.stop();
      return { at, reports, calls: handler.mock.calls.length };
    }
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* effect.run(machine, {
            store,
            onError,
            interpret: {
              post: effect.recover(
                () => Effect.promise(handler),
                choice(() => Effect.succeed(answer)),
              ),
            },
          });
          const live = yield* booting.ready;
          yield* live.idle();
          yield* live.dispatch({ _tag: "go" });
          const { at } = live.getState();
          return { at, reports, calls: handler.mock.calls.length };
        }),
      ),
    );
  }
  const owes = async (journal: Journal) =>
    logLedger(await storeOf(journal).readLog())
      .surviving()
      .map(({ id }) => id);

  it.each([
    ["one Msg", { _tag: "sent", at: "noon" }, ["noon"]],
    [
      "a list",
      [
        { _tag: "sent", at: "noon" },
        { _tag: "sent", at: "one" },
      ],
      ["noon", "one"],
    ],
    ["no result", [], []],
  ])("%s is folded, and its handler is called for the new work alone", async (_name, record, at) => {
    const journal = await owing();
    expect(await wake(journal, record)).toEqual({ at, reports: [], calls: 1 });
    expect(await owes(journal)).toEqual([]);
  });

  it.each(
    (["query", "receipt"] as const).flatMap((tag) => [
      [tag, "a Msg the log's schema refuses", { _tag: "sent", at: 7 }] as const,
      [tag, "a Msg this machine has none of", { _tag: "gone" }] as const,
      [tag, "no Msg", "ok"] as const,
    ]),
  )("%s: %s leaves it owed, and the run goes on", async (tag, _name, record) => {
    const journal = await owing();
    const woken = await wake(journal, record, tag);
    // A receipt is read by calling the handler; the other call is the new work.
    expect(woken).toMatchObject({ at: [], calls: tag === "query" ? 1 : 2 });
    expect(woken.reports).toHaveLength(1);
    expect(woken.reports).toMatchObject([{ operation: "post", key: "n1" }]);
    expect(await owes(journal)).toEqual([1]);
  });

  it("an answer the log already keeps stands: the same record confirms it once, another leaves it owed", async () => {
    const kept: Msg = { _tag: "sent", at: "noon" };
    const same = await owing(kept);
    expect(await wake(same, kept)).toEqual({
      at: ["noon"],
      reports: [],
      calls: 1,
    });
    expect(await owes(same)).toEqual([]);

    const other = await owing(kept);
    const woken = await wake(other, { _tag: "sent", at: "one" });
    expect(woken).toMatchObject({ at: ["noon"], calls: 1 });
    expect(woken.reports).toMatchObject([
      { key: "n1", why: expect.stringContaining("already keeps another") },
    ]);
    expect(await owes(other)).toEqual([1]);
  });

  describe.each(["query", "receipt"] as const)("%s", (tag) => {
    const noon: Msg = { _tag: "sent", at: "noon" };
    const one: Msg = { _tag: "sent", at: "one" };
    it.each([
      ["returned", 0, "a list with another", [one]],
      ["returned", 0, "a list with more", [noon, one]],
      ["returned", 0, "no result", []],
      ["numbered", 1, "one other Msg", one],
      ["numbered", 1, "a list that starts with another", [one, noon]],
      ["numbered", 1, "no result", []],
    ])("a %s answer kept as %i against %s: nothing is folded over it and it stays owed", async (_kept, number, _name, record) => {
      const journal = await owing(noon, number);
      const woken = await wake(journal, record, tag);
      expect(woken.at).toEqual(["noon"]);
      expect(woken.reports).toMatchObject([
        { key: "n1", why: expect.stringContaining("already keeps another") },
      ]);
      expect(await owes(journal)).toEqual([1]);
    });

    it.each([
      ["returned", 0, "a list of the same one", [noon], ["noon"]],
      ["numbered", 1, "the same one alone", noon, ["noon"]],
      ["numbered", 1, "a list that goes on", [noon, one], ["noon", "one"]],
    ])("a %s answer kept as %i and %s agree: each Msg is folded once", async (_kept, number, _name, record, at) => {
      const journal = await owing(noon, number);
      expect(await wake(journal, record, tag)).toMatchObject({
        at,
        reports: [],
      });
      expect(await owes(journal)).toEqual([]);
    });

    it.each([
      ["no result", []],
      ["one Msg", noon],
      ["a list", [noon, one]],
    ])("with nothing kept, %s settles it", async (_name, record) => {
      const journal = await owing();
      const { at, reports } = await wake(journal, record, tag);
      expect([at.length, reports]).toEqual([[record].flat().length, []]);
      expect(await owes(journal)).toEqual([]);
    });
  });

  /**
   * Wake a `receipt` cell that dispatches `sends`, each with its part or none, and
   * then returns `last`.
   */
  async function resend(
    journal: Journal,
    sends: readonly (readonly [Msg, number?])[],
    last?: Msg | readonly Msg[],
    late = false,
    lease?: { refuses: number },
  ) {
    const reports: unknown[] = [];
    const onError = (error: unknown) => void reports.push(error);
    let sending = false;
    const store = storeOf(
      journal,
      lease === undefined
        ? undefined
        : async (operation) => {
            if (sending && lease.refuses-- > 0) throw new Error("no lease");
            return operation();
          },
    );
    const choice = {
      _tag: "receipt",
      key: (cmd: Post) => cmd.note,
    } as const;
    type Dispatch = (msg: Msg, part?: number) => unknown;
    const giveBack = async (dispatch: Dispatch) => {
      sending = true;
      for (const [msg, part] of sends) await dispatch(msg, part);
    };
    const live =
      engine === "promise"
        ? await promise.run(machine, {
            store,
            onError,
            interpret: {
              post: promise.recover(async (_cmd, ctx, dispatch) => {
                const work = giveBack(dispatch as Dispatch);
                if (late) detachWorkOf(ctx)(work);
                else await work;
                return last as Msg;
              }, choice),
            },
          }).ready
        : undefined;
    if (live !== undefined) {
      await live.idle();
      const { at } = live.getState();
      await live.stop();
      return { at, reports };
    }
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* effect.run(machine, {
            store,
            onError,
            interpret: {
              post: effect.recover(
                (_cmd: Post, ctx?: unknown) =>
                  Effect.gen(function* () {
                    const answers = effect.Cmd.answers<Msg>(ctx);
                    sending = true;
                    for (const [msg, part] of sends)
                      yield* answers?.save(msg, part ?? 1) ?? Effect.void;
                    return last as Msg;
                  }),
                choice,
              ),
            },
          });
          const live = yield* booting.ready;
          yield* live.idle();
          return { at: live.getState().at, reports };
        }),
      ),
    );
  }
  describe("receipt: an answer the cell dispatches itself", () => {
    const noon: Msg = { _tag: "sent", at: "noon" };
    const one: Msg = { _tag: "sent", at: "one" };
    type Sends = readonly (readonly [Msg, number?])[];
    interface Case {
      readonly name: string;
      readonly number: number | "part 7";
      readonly sends: Sends;
      readonly last?: Msg | readonly Msg[];
    }
    const c = (
      name: string,
      number: Case["number"],
      sends: Sends,
      last?: Case["last"],
    ): Case => ({ name, number, sends, last });
    // The Effect engine's cells dispatch only under a part.
    const on = (cases: readonly Case[]) =>
      cases.filter(
        ({ sends }) =>
          engine === "promise" || sends.every(([, part]) => part !== undefined),
      );

    it.each(
      on([
        c("another under the same part", "part 7", [[one, 7]]),
        c("the same and then another under one part", "part 7", [
          [noon, 7],
          [one, 7],
        ]),
        c(
          "another under the same part, then a result",
          "part 7",
          [[one, 7]],
          one,
        ),
        c("a part no returned answer had", 0, [[one, 7]]),
        c("that part, then the returned answer", 0, [[one, 7]], noon),
        c("another plain one over a returned answer", 0, [[one]]),
        c("another plain one, then the returned answer", 0, [[one]], noon),
        c("another plain one over a dispatched answer", 1, [[one]]),
        c("another plain one over it, then a list", 1, [[one]], [noon]),
        c("the returned answer, then another result", 0, [[noon]], one),
      ]),
    )("$name, kept as $number: the first stays, nothing else is folded and it stays owed", async ({
      number,
      sends,
      last,
    }) => {
      const journal = await owing(noon, number);
      for (let wake = 0; wake < 2; wake += 1) {
        const { at, reports } = await resend(journal, sends, last);
        expect(at).toEqual(["noon"]);
        expect(reports).toMatchObject([
          {
            operation: "post",
            key: "n1",
            why: expect.stringContaining("already keeps another"),
          },
        ]);
        expect(await owes(journal)).toEqual([1]);
      }
    });

    it.each(
      on([
        c("the same under its part", "part 7", [[noon, 7]]),
        c("the same under its part, then a result", "part 7", [[noon, 7]], one),
        c("the returned answer, now under a part", 0, [[noon, 7]]),
        c("the returned answer, now plain", 0, [[noon]]),
        c("the returned answer both ways", 0, [[noon]], noon),
        c("the same plain one", 1, [[noon]]),
        c("the same plain one, then more", 1, [[noon], [one]]),
        c("the same plain one, then a result", 1, [[noon]], one),
      ]),
    )("$name, kept as $number: it agrees, and is folded once", async ({
      number,
      sends,
      last,
    }) => {
      const journal = await owing(noon, number);
      const { at, reports } = await resend(journal, sends, last);
      const goesOn = last === one || sends.some(([msg]) => msg === one);
      expect([at, reports]).toEqual([goesOn ? ["noon", "one"] : ["noon"], []]);
      expect(await owes(journal)).toEqual([]);
    });

    it("with nothing kept, what it dispatches settles it", async () => {
      const journal = await owing();
      expect(await resend(journal, [[noon, 7]], one)).toEqual({
        at: ["noon", "one"],
        reports: [],
      });
      expect(await owes(journal)).toEqual([]);
    });

    it("over a guard that refuses the repeat, nothing was compared: it stays owed, and the next start settles it", async () => {
      const journal = await owing(noon, "part 7");
      const refused = await resend(journal, [[noon, 7]], undefined, false, {
        refuses: 1,
      });
      expect(refused).toMatchObject({
        at: ["noon"],
        reports: [{ key: "n1", why: expect.stringContaining("no lease") }],
      });
      expect(await owes(journal)).toEqual([1]);
      expect(
        await resend(journal, [[noon, 7]], undefined, false, { refuses: 0 }),
      ).toEqual({ at: ["noon"], reports: [] });
      expect(await owes(journal)).toEqual([]);
    });

    if (engine === "promise")
      it("work it did not return is read when it ends: the same agrees, another or none does not", async () => {
        const run = async (sends: Sends) => {
          const journal = await owing(noon, 1);
          const { at, reports } = await resend(journal, sends, undefined, true);
          return [at, reports.length, await owes(journal)];
        };
        expect(await run([[noon]])).toEqual([["noon"], 0, []]);
        expect(await run([[one]])).toEqual([["noon"], 1, [1]]);
        expect(await run([])).toEqual([["noon"], 1, [1]]);
      });
  });

  describe("a kept answer behind checkpoints", () => {
    const sent = (...ids: Ids[]) =>
      ({ _tag: "sent", at: `${ids}`, ids }) as const;
    type Ask = "settled" | "cannot_land";
    interface Live {
      readonly next: (times: number) => Promise<void>;
      readonly at: () => readonly string[];
      readonly reports: unknown[];
      readonly calls: () => number;
      readonly stop: () => Promise<unknown>;
    }
    type Send = readonly [Msg, number?];
    interface Plan {
      readonly tag: "query" | "receipt" | "repeat";
      readonly record: unknown;
      /** What a `receipt` dispatches before it returns `record`. */
      readonly sends?: readonly Send[];
      readonly ask?: Ask;
      readonly every?: number;
      readonly guard?: LogGuard;
    }
    async function open(journal: Journal, plan: Plan): Promise<Live> {
      const { tag, record, sends = [], ask = "settled" } = plan;
      const reports: unknown[] = [];
      let calls = 0;
      const key = (cmd: Post) => cmd.note;
      const choice = <A>(asks: A) =>
        tag === "repeat"
          ? { _tag: tag }
          : tag === "receipt"
            ? { _tag: tag, key }
            : { _tag: tag, key, withinMs: 1_000, ask: asks };
      const answer = { _tag: ask, answer: record } as never;
      const options = {
        store: storeOf(journal, plan.guard, plan.every),
        onError: (error: unknown) => void reports.push(error),
      };
      if (engine === "promise") {
        const live = await promise.run(machine, {
          ...options,
          interpret: {
            post: promise.recover(
              async (_cmd, _ctx, dispatch) => {
                calls++;
                for (const [msg, part] of sends)
                  await (dispatch as (m: Msg, p?: number) => unknown)(
                    msg,
                    part,
                  );
                return record as Msg;
              },
              choice(async () => answer),
            ),
          },
        }).ready;
        await live.idle();
        return {
          next: async (times) => {
            for (let i = 0; i < times; i++)
              await live.dispatch({ _tag: "next" });
          },
          at: () => live.getState().at,
          reports,
          calls: () => calls,
          stop: () => live.stop(),
        };
      }
      const scope = Effect.runSync(Scope.make());
      const live = await Effect.runPromise(
        Effect.gen(function* () {
          const booting = yield* effect.run(machine, {
            ...options,
            interpret: {
              post: effect.recover(
                (_cmd: Post, ctx?: unknown) =>
                  Effect.gen(function* () {
                    calls++;
                    const answers = effect.Cmd.answers<Msg>(ctx);
                    for (const [msg, part] of sends)
                      yield* answers?.save(msg, part ?? 1) ?? Effect.void;
                    return record as Msg;
                  }),
                choice(() => Effect.succeed(answer)),
              ),
            },
          });
          const live = yield* booting.ready;
          yield* live.idle();
          return live;
        }).pipe(Scope.provide(scope)),
      );
      return {
        next: async (times) => {
          for (let i = 0; i < times; i++)
            await Effect.runPromise(live.dispatch({ _tag: "next" }));
        },
        at: () => live.getState().at,
        reports,
        calls: () => calls,
        stop: () => Effect.runPromise(live.stop()),
      };
    }
    const once = async (journal: Journal, plan: Plan, next = 0) => {
      const live = await open(journal, plan);
      await live.next(next);
      await live.stop();
      return { at: live.at(), reports: live.reports, calls: live.calls() };
    };
    const seven = sent(7);
    const both = sent(7, 8);
    const pages = [1, 1000].flatMap((every) =>
      [0, 1, 300].map((next) => ({ every, next })),
    );
    const another = {
      operation: "post",
      delivery: 1,
      key: "n1",
      why: expect.stringContaining("already keeps another"),
    };

    describe.each(pages)("a checkpoint every $every, $next Msgs on", ({
      every,
      next,
    }) => {
      it.each([
        ["query", 0, both, undefined],
        ["query", 1, both, undefined],
        ["receipt", 0, both, undefined],
        ["receipt", 1, both, undefined],
        // Dispatched, under the part it was kept under and in its order.
        ["receipt", "part 7", [], [[both, 7]]],
        ...(engine === "promise"
          ? [["receipt", 1, [], [[both]]] as const]
          : []),
      ] as const)("%s, kept as %s: another answer is not folded, on any wake", async (tag, number, record, sends) => {
        const journal = await owing(seven, number);
        const plan = { tag, record, sends: sends as readonly Send[], every };
        for (const more of [next, next, 0]) {
          const woken = await once(journal, plan, more);
          expect(woken.at).toEqual(["7"]);
          expect(woken.reports).toMatchObject([another]);
          expect(await owes(journal)).toEqual([1]);
        }
      });

      it.each([
        ["query", 0, seven, undefined],
        ["query", 1, [seven], undefined],
        ["receipt", 0, seven, undefined],
        ["receipt", "part 7", [], [[seven, 7]]],
      ] as const)("%s, kept as %s: the same answer settles it, folded once", async (tag, number, record, sends) => {
        const journal = await owing(seven, number);
        // A first wake that could not tell, with other work behind it.
        await once(
          journal,
          { tag: "query", record: 0, ask: "unknown" as Ask, every },
          next,
        );
        const plan = { tag, record, sends: sends as readonly Send[], every };
        const woken = await once(journal, plan);
        expect(woken).toMatchObject({ at: ["7"], reports: [] });
        expect(await owes(journal)).toEqual([]);
      });

      it.each([
        "query",
        "receipt",
      ] as const)("%s: with none kept, the answer is folded; no result over a kept one is not", async (tag) => {
        const none = await owing();
        const wait = {
          tag: "query",
          record: 0,
          ask: "unknown" as Ask,
          every,
        } as const;
        await once(none, wait, next);
        expect(await once(none, { tag, record: both, every })).toMatchObject({
          at: ["7,8"],
          reports: [],
        });
        expect(await owes(none)).toEqual([]);

        const kept = await owing(seven);
        await once(kept, wait, next);
        const woken = await once(kept, { tag, record: [], every });
        expect(woken).toMatchObject({ at: ["7"], reports: [another] });
        expect(await owes(kept)).toEqual([1]);
      });

      it.each([
        ["repeat", undefined],
        ["query", "cannot_land"],
      ] as const)("%s %s: a whole answer kept is not sent over", async (tag, ask) => {
        const journal = await owing(seven);
        const plan = { tag, ask, record: both, every } as const;
        for (const more of [next, 0]) {
          const woken = await once(journal, plan, more);
          expect(woken).toMatchObject({ at: ["7"], calls: 0 });
          expect(woken.reports).toMatchObject([{ operation: "post" }]);
          expect(await owes(journal)).toEqual([1]);
        }
      });
    });

    /** Counts frames read, and can stop answering pages. */
    const watched = (inner: Journal, ranged: boolean) => {
      const tally = { reads: 0, entries: 0, failing: false };
      const journal: Journal = {
        ...inner,
        ranged: ranged ? true : undefined,
        read: async (stream, after, limit) => {
          tally.reads++;
          if (tally.failing && limit !== undefined)
            return {
              _tag: "journal_io",
              operation: "read",
              uncertain: false,
              message: "disk gone",
            };
          const read = await inner.read(
            stream,
            after,
            ranged ? limit : undefined,
          );
          if (read._tag === "read") tally.entries += read.entries.length;
          return read;
        },
      };
      return { journal, tally };
    };

    it("history that cannot be read sends nothing and leaves that delivery alone owed, by key", async () => {
      for (const tag of ["query", "receipt", "repeat"] as const) {
        const journal = await owing(seven);
        await once(journal, { tag, record: both, every: 1 }, 5);
        const broken = watched(journal, true);
        broken.tally.failing = true;
        const live = await open(broken.journal, {
          tag,
          record: both,
          every: 1,
        });
        expect(live.calls()).toBe(0);
        expect(live.reports).toMatchObject([
          {
            _tag: "UnresolvedDeliveryNotice",
            delivery: 1,
            key: tag === "repeat" ? undefined : "n1",
            cause: expect.objectContaining({ message: "disk gone" }),
          },
        ]);
        await live.next(1);
        await live.stop();
        expect(live.at()).toEqual(["7"]);
        expect(await owes(journal)).toEqual([1]);
      }
    });

    it("a first call still out reads nothing back for the progress it saves past checkpoints", async () => {
      const { journal, tally } = watched(memoryJournal(), true);
      const live = await promise.run(machine, {
        store: storeOf(journal, undefined, 1),
        interpret: {
          post: promise.recover(
            async (_cmd, _ctx, dispatch) => {
              for (let i = 0; i < 20; i++) await dispatch?.(sent(i));
            },
            { _tag: "repeat" },
          ),
        },
      }).ready;
      const before = tally.reads;
      tally.failing = true;
      await live.dispatch({ _tag: "go" });
      await live.idle();
      expect(live.getState().at).toHaveLength(20);
      expect(tally.reads).toBe(before);
      await live.stop();
      expect(await owes(journal)).toEqual([]);
    });

    it("the answers are looked for once, from the checkpoints back to the delivery's own", async () => {
      const progress = Array.from({ length: 20 }, (_, i) => sent(i));
      for (const ranged of [true, false]) {
        const journal = memoryJournal();
        // A long life before the delivery is issued, and one after it.
        const early = await open(journal, { tag: "repeat", record: [] });
        await early.next(400);
        await early.stop();
        const lost = await promise.run(machine, {
          store: storeOf(journal),
          onError: () => {},
          interpret: {
            post: promise.recover(
              async (_cmd, _ctx, dispatch) => {
                for (const msg of progress) await dispatch?.(msg);
                throw new Error("reset");
              },
              { _tag: "repeat" },
            ),
          },
        }).ready;
        await expect(lost.dispatch({ _tag: "go" })).rejects.toThrow("reset");
        for (let i = 0; i < 400; i++) await lost.dispatch({ _tag: "next" });
        await lost.stop();
        const { journal: counting, tally } = watched(journal, ranged);
        const boot = await open(counting, {
          tag: "query",
          record: 0,
          ask: "unknown" as Ask,
        });
        await boot.stop();
        const base = { ...tally };
        tally.reads = tally.entries = 0;
        const woken = await once(counting, { tag: "query", record: progress });
        expect(woken.reports).toEqual([]);
        expect(woken.at).toHaveLength(20);
        expect(await owes(journal)).toEqual([]);
        // Five checkpoints, two frames each, then the twenty answers' own stretch.
        expect(tally.reads - base.reads).toBeLessThanOrEqual(5 + 12);
        if (ranged)
          expect(tally.entries - base.entries).toBeLessThanOrEqual(10 + 48);
        else expect(tally.entries - base.entries).toBeLessThan(4_000);
      }
    });

    it("each page of history is one guarded operation, and none enters another", async () => {
      const journal = await owing(seven);
      await once(journal, { tag: "query", record: both, every: 1 }, 20);
      const { journal: counting, tally } = watched(journal, true);
      let inside = 0;
      const perCall: number[] = [];
      const guard: LogGuard = async (operation) => {
        expect(++inside).toBe(1);
        const before = tally.reads;
        try {
          return await operation();
        } finally {
          perCall.push(tally.reads - before);
          inside--;
        }
      };
      const woken = await once(
        counting,
        { tag: "query", record: both, every: 1, guard },
        3,
      );
      expect(woken).toMatchObject({ at: ["7"], reports: [another] });
      // The boot's own read is the largest, as it was.
      expect(Math.max(...perCall.slice(1))).toBeLessThanOrEqual(1);
      expect(perCall[0]).toBeLessThanOrEqual(3);
    });
  });

  describe("all of the answer is compared", () => {
    const sent = (...ids: Ids[]) =>
      ({ _tag: "sent", at: "noon", ids }) as const;
    const ways = {
      query: (journal: Journal, record: Msg) => wake(journal, record, "query"),
      receipt: (journal: Journal, record: Msg) =>
        wake(journal, record, "receipt"),
      dispatched: (journal: Journal, record: Msg) =>
        resend(journal, [[record, 7]]),
    };
    const each = [
      { way: "query", number: 0 },
      { way: "receipt", number: 0 },
      { way: "dispatched", number: 0 },
      { way: "dispatched", number: "part 7" },
    ] as const;

    it.each(
      each.flatMap((at) => [
        { ...at, name: "more", kept: sent(7), read: sent(7, 8) },
        { ...at, name: "fewer", kept: sent(7, 8), read: sent(7) },
        { ...at, name: "some over none", kept: sent(), read: sent(7) },
        {
          ...at,
          name: "more, further in",
          kept: sent({ in: [7] }),
          read: sent({ in: [7, 8] }),
        },
        {
          ...at,
          name: "a field the schema keeps",
          kept: sent(7),
          read: { ...sent(7), refunded: true },
        },
      ]),
    )("$way, kept as $number, with $name: the kept one stands and it stays owed", async ({
      way,
      number,
      kept,
      read,
    }) => {
      const journal = await owing(kept, number);
      const { at, reports } = await ways[way](journal, read);
      expect(at).toEqual(["noon"]);
      expect(reports).toMatchObject([
        { key: "n1", why: expect.stringContaining("already keeps another") },
      ]);
      expect(await owes(journal)).toEqual([1]);
    });

    it.each(
      each.flatMap((at) => [
        { ...at, name: "the same ones", kept: sent(7, 8), read: sent(7, 8) },
        { ...at, name: "none either", kept: sent(), read: sent() },
        {
          ...at,
          name: "fields the schema dropped",
          kept: sent({ in: [7] }),
          read: { ...sent({ in: [7], by: "x" } as Ids), took: 3 },
        },
      ]),
    )("$way, kept as $number, with $name: it agrees, and is folded once", async ({
      way,
      number,
      kept,
      read,
    }) => {
      const journal = await owing(kept, number);
      const { at, reports } = await ways[way](journal, read);
      expect([at, reports]).toEqual([["noon"], []]);
      expect(await owes(journal)).toEqual([]);
    });
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("no key table");
      },
      "no key table",
    ],
    ["is empty", () => "", "gave no key"],
    ["is not text", () => 7 as unknown as string, "gave no key"],
  ])("a key that %s: nothing is sent, on a first call or a wake, and the owed one is reported with its cause", async (_name, key, why) => {
    const cell = vi.fn(async (): Promise<void> => {});
    const boot = async (journal: Journal) => {
      const reports: unknown[] = [];
      const onError = (error: unknown) => void reports.push(error);
      const store = storeOf(journal);
      const choice = { _tag: "receipt", key } as const;
      if (engine === "promise") {
        const live = await promise.run(machine, {
          store,
          onError,
          interpret: { post: promise.recover(cell, choice) },
        }).ready;
        const go = await live.dispatch({ _tag: "go" }).catch(String);
        await live.stop();
        return { reports, go };
      }
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const booting = yield* effect.run(machine, {
              store,
              onError,
              interpret: {
                post: effect.recover(() => Effect.promise(cell), choice),
              },
            });
            const live = yield* booting.ready;
            const go = yield* Effect.exit(live.dispatch({ _tag: "go" }));
            return { reports, go: String(go) };
          }),
        ),
      );
    };
    const journal = await owing();
    const { reports, go } = await boot(journal);
    expect(go).toContain(why);
    const notices = reports.filter(
      (r) => r instanceof promise.UnresolvedDeliveryNotice,
    );
    expect(notices).toMatchObject([
      {
        operation: "post",
        delivery: 1,
        key: undefined,
        why: expect.stringContaining(why),
        nextCheck: expect.stringContaining("the next restart"),
        cause: expect.objectContaining({
          message: expect.stringContaining(why),
        }),
      },
    ]);
    expect(cell).not.toHaveBeenCalled();
    // The first call it refused is owed too.
    expect(await owes(journal)).toEqual([1, 2]);
  });

  it("receipt: a cell that returns nothing is done", async () => {
    const journal = await owing();
    expect(await wake(journal, undefined, "receipt")).toMatchObject({
      at: [],
      reports: [],
    });
    expect(await owes(journal)).toEqual([]);
  });
});

it.each([
  "repeat",
  "receipt",
] as const)("effect: a typed failure of a hand-written cell's second call (%s) is the notice's own cause", async (tag) => {
  type Down = { readonly _tag: "Down"; readonly host: string };
  type Ping = { readonly _tag: "ping" };
  const machine = defineMachine({
    types: { model: {} as number, msg: {} as { _tag: "go" }, cmd: {} as Ping },
    init: () => [0, []],
    update: { go: (s) => [s + 1, [{ _tag: "ping" }]] },
  });
  const journal = memoryJournal();
  const down: Down = { _tag: "Down", host: "build" };
  const reports: unknown[] = [];
  const start = Effect.gen(function* () {
    const booting = yield* effect.run(machine, {
      store: eventSourcedStore(journal, {
        state: z.number(),
        message: z.object({ _tag: z.literal("go") }),
        command: z.object({ _tag: z.literal("ping") }),
      }),
      onError: (error) => void reports.push(error),
      interpret: {
        ping: effect.recover(
          () => Effect.fail(down),
          tag === "repeat" ? { _tag: tag } : { _tag: tag, key: () => "p" },
        ),
      },
    });
    return yield* booting.ready;
  });
  // The first call still fails its own dispatch with what the cell declared.
  const first = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(start, (live) =>
        Effect.flip(live.dispatch({ _tag: "go" })),
      ),
    ),
  );
  expect(first).toBe(down);
  reports.length = 0;
  await Effect.runPromise(
    Effect.scoped(Effect.flatMap(start, (live) => live.idle())),
  );
  expect(reports).toHaveLength(1);
  expect(reports[0]).toBeInstanceOf(promise.UnresolvedDeliveryNotice);
  expect((reports[0] as Error).cause).toBe(down);
});

it.each([
  { _tag: "repeat" },
  { _tag: "receipt", key: () => "k" },
  {
    _tag: "query",
    key: () => "k",
    withinMs: 1_000,
    ask: () => Effect.succeed({ _tag: "cannot_land" } as const),
  },
] as const)("effect: a defined Cmd called again ($_tag) that gives another install's owed() stays owed, and is reported", async (choice) => {
  vi.resetModules();
  const other = await import("../index");
  const build = Cmd.define("build", {
    input: z.object({}),
    ok: z.string(),
    err: [],
  });
  const machine = defineMachine({
    types: { model: {} as string[], msg: {} as { _tag: "go" } },
    cmds: [build],
    init: () => [[], []],
    update: {
      go: (s) => [s, [build({})]],
      build_ok: (s, m) => [[...s, m.value], []],
      build_err: (s, m) => [[...s, m.error._tag], []],
    },
  });
  const journal = memoryJournal();
  const activation = (give: () => unknown, go: boolean) => {
    const store = eventSourcedStore(journal, {
      state: z.array(z.string()),
      message: z.any(),
      command: z.any(),
    });
    const reports: unknown[] = [];
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* effect.run(machine, {
            store,
            onError: (error) => void reports.push(error),
            interpret: {
              build: effect.recover(
                () => Effect.succeed(give() as string),
                choice,
              ),
            },
          });
          const live = yield* booting.ready;
          if (go) yield* live.dispatch({ _tag: "go" });
          yield* live.idle();
          return { state: live.getState(), reports };
        }),
      ),
    );
  };
  expect(await activation(owed, true)).toEqual({ state: [], reports: [] });
  const again = await activation(other.owed, false);
  expect(again.state).toEqual([]);
  expect(again.reports).toMatchObject([
    {
      operation: "build",
      delivery: 1,
      why: expect.stringContaining("owed()"),
    },
  ]);
  expect(await activation(() => "b1", false)).toEqual({
    state: ["b1"],
    reports: [],
  });
});

describe.each([
  "promise",
  "effect",
] as const)("%s: a person's answer to work whose first reply may be behind checkpoints", (engine) => {
  const post = Cmd.define("post", {
    input: z.object({ key: z.string() }),
    ok: z.array(z.number()),
    err: [],
  });
  const machine = defineMachine({
    types: {
      model: {} as { got: readonly (readonly number[])[] },
      msg: {} as { _tag: "go" } | { _tag: "next" },
    },
    cmds: [post],
    init: () => [{ got: [] }, []],
    update: {
      go: (s) => [s, [post({ key: "A" })]],
      next: (s) => [s, []],
      post_ok: (s, m) => [{ got: [...s.got, m.value] }, []],
      post_err: (s) => [s, []],
    },
  });
  const storeOf = (journal: Journal, snapshotEvery = 100, guard?: LogGuard) =>
    eventSourcedStore(journal, {
      snapshotEvery,
      guard,
      state: z.object({ got: z.array(z.array(z.number())) }),
      message: z.any(),
      command: z.any(),
    });
  const owes = async (journal: Journal) =>
    logLedger(await storeOf(journal).readLog())
      .surviving()
      .map(({ id }) => id);
  const answers = async (journal: Journal) =>
    (await storeOf(journal).readLog()).records.filter(
      ({ record }) =>
        record._tag === "message" && record.msg._tag === "post_ok",
    ).length;
  const cmd = post({ key: "A" });
  const reply = (...value: number[]) => post.ok(cmd, value, 5_000);
  type Asks = "hold" | "failed query" | "unknown" | "contradicted";

  async function open(
    journal: Journal,
    {
      asks = "hold",
      every,
      guard,
      give = async () => Outcome.ok([7]),
    }: {
      readonly asks?: Asks;
      readonly every?: number;
      readonly guard?: LogGuard;
      readonly give?: () => Promise<unknown>;
    } = {},
  ) {
    const reports: unknown[] = [];
    let calls = 0;
    const key = (c: { readonly key: string }) => c.key;
    const ask = async () => {
      if (asks === "failed query") throw new Error("receiver is down");
      return asks === "unknown"
        ? { _tag: "unknown", why: "no record" }
        : { _tag: "settled", answer: Outcome.ok([7, 8]) };
    };
    const choice = <A>(ask: A) =>
      asks === "hold"
        ? { _tag: "hold", key, check: "the outbox" }
        : { _tag: "query", key, withinMs: 1_000, ask };
    const options = {
      store: storeOf(journal, every, guard),
      onError: (error: unknown) => void reports.push(error),
    };
    type Dispatch = (msg: unknown, opts?: unknown) => Promise<void>;
    const shape = (
      dispatch: Dispatch,
      got: () => readonly (readonly number[])[],
      stop: () => Promise<unknown>,
    ) => ({
      reports,
      calls: () => calls,
      got,
      stop,
      dispatch,
      next: async (times: number) => {
        for (let i = 0; i < times; i++) await dispatch({ _tag: "next" });
      },
    });
    if (engine === "promise") {
      const live = await promise.run(machine, {
        ...options,
        interpret: {
          post: promise.recover(async () => {
            calls++;
            return (await give()) as Outcome<number[], never>;
          }, choice(ask) as never),
        },
      }).ready;
      await live.idle();
      return shape(
        live.dispatch as Dispatch,
        () => live.getState().got,
        () => live.stop(),
      );
    }
    const scope = Effect.runSync(Scope.make());
    const live = await Effect.runPromise(
      Effect.gen(function* () {
        const booting = yield* effect.run(machine, {
          ...options,
          interpret: {
            post: effect.recover(
              () =>
                Effect.promise(async () => {
                  calls++;
                  const given = await give();
                  return given === owed()
                    ? (given as never)
                    : (given as { value: number[] }).value;
                }),
              choice(() => Effect.tryPromise(ask)) as never,
            ),
          },
        });
        const live = yield* booting.ready;
        yield* live.idle();
        return live;
      }).pipe(Scope.provide(scope)),
    );
    return shape(
      ((msg: never, opts: never) =>
        Effect.runPromise(live.dispatch(msg, opts))) as unknown as Dispatch,
      () => live.getState().got,
      () => Effect.runPromise(live.stop()),
    );
  }

  /** The bytes of a real run up to its handler's reply, and none of its confirmation. */
  async function cut(every?: number) {
    const inner = memoryJournal();
    const live = await open(inner, { every });
    await live.dispatch({ _tag: "go" });
    await live.stop();
    const stream = JSON.stringify(["default", "log"]);
    const all = await inner.read(stream, 0);
    if (all._tag !== "read") throw new Error("unreadable");
    const at = all.entries.findIndex(
      ({ record }) => JSON.parse(record).record._tag === "confirmed",
    );
    expect(at).toBeGreaterThan(0);
    const [first, ...rest] = all.entries.slice(0, at).map((e) => e.record);
    const journal = memoryJournal();
    await journal.append(stream, [first as string, ...rest]);
    expect(await owes(journal)).toEqual([1]);
    return journal;
  }
  /** The same, with the process gone before any reply. */
  async function unanswered(every?: number) {
    const journal = memoryJournal();
    const live = await open(journal, { every, give: async () => owed() });
    await live.dispatch({ _tag: "go" });
    await live.stop();
    expect(await owes(journal)).toEqual([1]);
    return journal;
  }

  const spans = [1, 100, 1000].flatMap((every) =>
    [0, 1, 300].map((next) => ({ every, next })),
  );
  describe.each(spans)("a checkpoint every $every, $next Msgs on", ({
    every,
    next,
  }) => {
    it.each(
      (["hold", "failed query", "unknown"] as const).flatMap((asks) => [
        { asks, name: "the same", value: [7] },
        { asks, name: "another", value: [7, 8] },
      ]),
    )("$asks, $name reply: the first stands, and the work is confirmed once", async ({
      asks,
      value,
    }) => {
      const journal = await cut(every);
      const first = await open(journal, { asks, every });
      await first.next(next);
      await first.stop();
      const live = await open(journal, { asks, every });
      expect(live.calls()).toBe(0);
      expect(live.reports).toMatchObject([{ delivery: 1, key: "A" }]);
      const before = (await storeOf(journal).readLog()).version;
      await live.dispatch(reply(...value), { answerTo: 1 });
      expect(live.got()).toEqual([[7]]);
      expect(await owes(journal)).toEqual([]);
      const log = await storeOf(journal).readLog();
      expect(log.version).toBe(before + 1);
      expect(log.records.at(-1)?.record).toMatchObject({ _tag: "confirmed" });
      // Said again, here and after a restart, it writes nothing.
      await live.dispatch(reply(7, 8, 9), { answerTo: 1 });
      await live.stop();
      const later = await open(journal, { asks, every });
      expect(later.reports).toEqual([]);
      await later.dispatch(reply(9), { answerTo: 1 });
      expect(later.got()).toEqual([[7]]);
      await later.stop();
      expect((await storeOf(journal).readLog()).version).toBe(before + 1);
      expect(await answers(journal)).toBe(1);
    });

    it("with no reply kept, the person's is the first: folded once, a later one is not", async () => {
      const journal = await unanswered(every);
      const first = await open(journal, { every });
      await first.next(next);
      await first.stop();
      const live = await open(journal, { every });
      await live.dispatch(reply(7, 8), { answerTo: 1 });
      await live.next(next);
      await live.dispatch(reply(7), { answerTo: 1 });
      expect(live.got()).toEqual([[7, 8]]);
      await live.stop();
      expect(await owes(journal)).toEqual([]);
      expect(await answers(journal)).toBe(1);
    });

    it("a receiver's contradiction settles nothing, and a person's then does", async () => {
      const journal = await cut(every);
      const first = await open(journal, { every });
      await first.next(next);
      await first.stop();
      const live = await open(journal, { asks: "contradicted", every });
      expect(live.reports).toMatchObject([
        { why: expect.stringContaining("already keeps another") },
      ]);
      expect(await owes(journal)).toEqual([1]);
      await live.dispatch(reply(7, 8), { answerTo: 1 });
      expect(live.got()).toEqual([[7]]);
      await live.stop();
      expect(await owes(journal)).toEqual([]);
    });
  });

  it.each([
    1, 100,
  ])("history that cannot be read, or lacks the reply's frame, writes nothing; the same activation can answer once it can (every %i)", async (every) => {
    for (const fault of ["unreadable", "missing"] as const) {
      const inner = await cut(every);
      const first = await open(inner, { every });
      await first.next(300);
      await first.stop();
      let faulty = false;
      const journal: Journal = {
        ...inner,
        read: async (stream, after, limit) => {
          if (!faulty || limit === undefined)
            return inner.read(stream, after, limit);
          if (fault === "unreadable")
            return {
              _tag: "journal_io",
              operation: "read",
              uncertain: false,
              message: "disk gone",
            };
          const page = await inner.read(stream, after, limit);
          return page._tag === "read" ? { ...page, entries: [] } : page;
        },
      };
      const live = await open(journal, { every });
      const { version } = await storeOf(inner).readLog();
      faulty = true;
      await expect(
        live.dispatch(reply(7, 8), { answerTo: 1 }),
      ).rejects.toBeDefined();
      expect((await storeOf(inner).readLog()).version).toBe(version);
      expect(await owes(inner)).toEqual([1]);
      // Other work goes on, and the answer can be given again.
      await live.next(1);
      faulty = false;
      await live.dispatch(reply(7, 8), { answerTo: 1 });
      expect(live.got()).toEqual([[7]]);
      await live.stop();
      expect(await owes(inner)).toEqual([]);
      expect(await answers(inner)).toBe(1);
    }
  });

  it("the store itself meets the first reply on a cold append, with no lookup before it", async () => {
    const journal = await cut(1);
    const first = await open(journal, { every: 1 });
    await first.next(5);
    await first.stop();
    const message = {
      _tag: "message",
      id: JSON.stringify(["answer", 1, 0]),
      at: 9,
      msg: reply(7, 8),
    } as const;
    const plain = await storeOf(journal, 1).appendMessage(message);
    expect(plain).toMatchObject({
      appended: false,
      entry: { record: { msg: { value: [7] } } },
    });
    expect(plain.entry.seq).toBeGreaterThan(0);
    const { version } = await storeOf(journal).readLog();
    const settled = await storeOf(journal, 1).appendMessage({
      ...message,
      answerTo: 1,
    });
    expect(settled).toMatchObject({ appended: false, version: version + 1 });
    expect(await owes(journal)).toEqual([]);
  });

  it("a guard is asked for each page and before the write, one at a time; a lost lease writes nothing", async () => {
    const journal = await cut(1);
    const first = await open(journal, { every: 1 });
    await first.next(20);
    await first.stop();
    let inside = 0;
    let asked = 0;
    let owner = true;
    const guard: LogGuard = async (operation) => {
      expect(++inside).toBe(1);
      asked++;
      try {
        if (!owner) throw new Error("lease lost");
        return await operation();
      } finally {
        inside--;
      }
    };
    const live = await open(journal, { every: 1, guard });
    const { version } = await storeOf(journal).readLog();
    owner = false;
    await expect(
      live.dispatch(reply(7, 8), { answerTo: 1 }),
    ).rejects.toBeDefined();
    expect((await storeOf(journal).readLog()).version).toBe(version);
    owner = true;
    const before = asked;
    // Two at once: one confirmation, no fold, no wait on itself.
    await Promise.all([
      live.dispatch(reply(7, 8), { answerTo: 1 }),
      live.dispatch(reply(7), { answerTo: 1 }),
      live.next(1),
    ]);
    expect(asked).toBeGreaterThan(before);
    expect(live.got()).toEqual([[7]]);
    await live.stop();
    expect(await owes(journal)).toEqual([]);
    expect(await answers(journal)).toBe(1);
  });
});

it("effect: owed() of another install hands the work over, from a defined Cmd and a hand-written one", async () => {
  vi.resetModules();
  const other = await import("../index");
  expect(other.owed).not.toBe(owed);
  const sending = Cmd.define("sending", {
    input: z.object({}),
    ok: z.string(),
    err: [],
  });
  const defined = defineMachine({
    types: { model: {} as number, msg: {} as { _tag: "go" } },
    cmds: [sending],
    init: () => [0, []],
    update: {
      go: (s) => [s + 1, [sending({})]],
      sending_ok: (s) => [s, []],
      sending_err: (s) => [s, []],
    },
  });
  const byHand = defineMachine({
    types: {
      model: {} as number,
      msg: {} as { _tag: "go" },
      cmd: {} as { readonly _tag: "sending" },
    },
    init: () => [0, []],
    update: { go: (s) => [s + 1, [{ _tag: "sending" }]] },
  });
  for (const machine of [defined, byHand]) {
    const journal = memoryJournal();
    const store = eventSourcedStore(journal, {
      state: z.number(),
      message: z.any(),
      command: z.any(),
    });
    const reports: unknown[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const booting = yield* effect.run(machine as typeof byHand, {
            store,
            onError: (error) => void reports.push(error),
            interpret: {
              sending: effect.recover(
                () => Effect.sync(() => other.owed() as never),
                { _tag: "receipt", key: () => "k" },
              ),
            },
          });
          const live = yield* booting.ready;
          yield* live.dispatch({ _tag: "go" });
          yield* live.idle();
        }),
      ),
    );
    expect(reports).toEqual([]);
    expect(logLedger(await store.readLog()).surviving()).toHaveLength(1);
  }
});

describe("the receiver", () => {
  it("one key: changed input conflicts, and the corrected input still gets the original receipt", () => {
    const service = new BuildService();
    const first = service.start(buildKey(A), A);
    expect(service.start(buildKey(A), { ...A, commit: "D" })).toEqual(
      Outcome.err({ _tag: "conflict" }),
    );
    expect(service.start(buildKey(A), A)).toEqual(first);
    expect(service.writes).toEqual(["A/C"]);
  });

  it("every read compares the input, before the first outcome and after a refusal", () => {
    const service = new BuildService();
    const key = buildKey(A);
    const D = { ...A, commit: "D" };
    const conflict = Outcome.err({ _tag: "conflict" });
    expect([service.find(key, A), service.find(key, D)]).toEqual([
      undefined,
      undefined,
    ]);
    // Closing claims the key for its input, and gives it no outcome.
    expect(service.findOrClose(key, A)).toBe("closed");
    const mismatched = () => [
      service.find(key, D),
      service.findOrClose(key, D),
      service.start(key, D),
    ];
    expect(mismatched()).toEqual([conflict, conflict, conflict]);
    expect(service.find(key, A)).toBeUndefined();
    // A mismatched close closed nothing.
    expect(service.transport(key)).toBe(2);
    const refused = service.start(key, A, { propose: "refuse" });
    expect(refused).toEqual(Outcome.err({ _tag: "refused" }));
    expect(mismatched()).toEqual([conflict, conflict, conflict]);
    expect([
      service.find(key, A),
      service.findOrClose(key, A),
      service.start(key, A),
    ]).toEqual([refused, refused, refused]);
    expect(service.writes).toEqual([]);
  });
});

describe("one integration, two callers", () => {
  // The integration owns the send, the key and the evidence. A caller writes one word.
  const buildsOn = (service: BuildService) =>
    promise.recover(
      async (cmd: StartBuild) => service.start(buildKey(cmd), cmd),
      { _tag: "receipt", key: buildKey },
    );

  it("two machines share the declared cell and the receiver's receipts", async () => {
    const service = new BuildService();
    const start_build = buildsOn(service);
    const desks = await Promise.all(
      [memoryJournal(), memoryJournal()].map(
        (journal) =>
          promise.run(deskMachine(), {
            store: deskStore(journal),
            interpret: { start_build },
          }).ready,
      ),
    );
    for (const live of desks) await live.dispatch({ _tag: "ask", ...A });
    expect(desks.map((live) => live.getState().requests.A?.status)).toEqual([
      "built b1",
      "built b1",
    ]);
    expect([service.writes, service.attempts]).toEqual([["A/C"], 2]);
    for (const live of desks) await live.stop();
  });
});

describe("a restart tells no false start", () => {
  it("a hand-written cell: the receiver's receipt is folded, its handler is not called and nothing is published as started", async () => {
    type Msg =
      | { readonly _tag: "go" }
      | { readonly _tag: "sent"; readonly at: string };
    type Post = { readonly _tag: "post"; readonly note: string };
    const machine = defineMachine({
      types: { model: {} as { at: string }, msg: {} as Msg, cmd: {} as Post },
      init: () => [{ at: "" }, []],
      update: {
        go: (s) => [s, [{ _tag: "post", note: "n1" }]],
        sent: (_s, m) => [{ at: m.at }, []],
      },
    });
    const journal = memoryJournal();
    const store = () =>
      eventSourcedStore(journal, {
        state: z.object({ at: z.string() }),
        message: z.discriminatedUnion("_tag", [
          z.object({ _tag: z.literal("go") }),
          z.object({ _tag: z.literal("sent"), at: z.string() }),
        ]),
        command: z.object({ _tag: z.literal("post"), note: z.string() }),
      });
    const lost = await promise.run(machine, {
      store: store(),
      onError: () => {},
      interpret: {
        post: promise.recover(
          async (): Promise<Msg> => {
            throw new Error("connection reset");
          },
          { _tag: "repeat" },
        ),
      },
    }).ready;
    // A hand-written Cmd's throw still rejects its own dispatch.
    await expect(lost.dispatch({ _tag: "go" })).rejects.toThrow("reset");
    await lost.stop();

    const handler = vi.fn(async (): Promise<Msg> => ({ _tag: "go" }));
    const live = await promise.run(machine, {
      store: store(),
      interpret: {
        post: promise.recover(handler, {
          _tag: "query",
          key: (cmd) => cmd.note,
          withinMs: 1_000,
          ask: async (cmd) => ({
            _tag: "settled",
            answer: { _tag: "sent", at: `noon ${cmd.note}` },
          }),
        }),
      },
    }).ready;
    await live.idle();
    expect(live.getState()).toEqual({ at: "noon n1" });
    expect(handler).not.toHaveBeenCalled();
    await live.stop();
  });
});
