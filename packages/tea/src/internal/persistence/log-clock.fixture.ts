import { describe, expect, test } from "vitest";
import { z } from "zod";
import { defineMachine, type Runtime, type TelemetrySink } from "../../index";
import { memoryJournal } from "../../mem";
import { eventSourcedStore } from "../../persistence";

const schemas = {
  state: z.object({ n: z.number() }),
  message: z.object({ _tag: z.literal("go") }),
  command: z.discriminatedUnion("_tag", [
    z.object({ _tag: z.literal("left") }),
    z.object({ _tag: z.literal("right") }),
  ]),
};
type State = z.infer<typeof schemas.state>;
type Msg = z.infer<typeof schemas.message>;
type Cmd = z.infer<typeof schemas.command>;

export const clockMachine = defineMachine({
  types: { model: {} as State, msg: {} as Msg, cmd: {} as Cmd },
  init: () => [{ n: 0 }, []],
  update: {
    go: (s) => [{ n: s.n + 1 }, [{ _tag: "left" }, { _tag: "right" }]],
  },
});
const createStore = (journal: ReturnType<typeof memoryJournal>) =>
  eventSourcedStore(journal, schemas);

export type ClockDriver = (
  store: ReturnType<typeof createStore>,
  opts: { clock?: () => number; telemetry?: TelemetrySink },
) => Promise<Pick<Runtime<State, Msg>, "dispatch" | "getState" | "stop">>;

export function logClockContract(engine: string, open: ClockDriver): void {
  describe(`${engine} durable log clock`, () => {
    test("50 caller-ID dispatches across five activations produce identical journal bytes with one injected clock", async () => {
      const history = async () => {
        const journal = memoryJournal();
        const produced: number[] = [];
        const telemetry: number[] = [];
        let next = 1_000;
        const clock = () => {
          const at = next++;
          produced.push(at);
          return at;
        };
        for (let cycle = 0; cycle < 5; cycle += 1) {
          const store = createStore(journal);
          const live = await open(store, {
            clock,
            telemetry: (event) => {
              telemetry.push(event.at);
            },
          });
          try {
            for (let index = 0; index < 10; index += 1)
              await live.dispatch(
                { _tag: "go" },
                { id: String(cycle * 10 + index) },
              );
            expect(live.getState()).toEqual({ n: (cycle + 1) * 10 });
          } finally {
            await live.stop();
          }
          await store.checkpoint();
        }
        const log = await createStore(journal).readLog();
        const ats = log.records.flatMap(({ record }) =>
          "at" in record ? [record.at] : [],
        );
        const streams = await Promise.all(
          ["log", "checkpoint"].map(async (name) => {
            const read = await journal.read(
              JSON.stringify(["default", name]),
              0,
            );
            if (read._tag !== "read") throw read;
            expect(read.entries.length).toBeGreaterThan(0);
            return read.entries.map(({ record }) => record);
          }),
        );
        return { ats, produced, telemetry, streams };
      };
      const first = await history();
      const second = await history();
      for (const { ats, produced, telemetry } of [first, second]) {
        expect(ats).toHaveLength(51);
        expect(telemetry).toHaveLength(50);
        for (const at of ats) {
          expect(produced).toContain(at);
          expect(Math.abs(Date.now() - at)).toBeGreaterThan(60_000);
        }
        expect([...ats, ...telemetry].sort((a, b) => a - b)).toEqual(produced);
      }
      expect(second.streams).toEqual(first.streams);
    });

    test("the default clock stamps records within the run's wall-clock window", async () => {
      const store = createStore(memoryJournal());
      const before = Date.now();
      const live = await open(store, {});
      try {
        await live.dispatch({ _tag: "go" }, { id: "wall-clock" });
      } finally {
        await live.stop();
      }
      const after = Date.now();
      const ats = (await store.readLog()).records.flatMap(({ record }) =>
        "at" in record ? [record.at] : [],
      );
      expect(ats).toHaveLength(2);
      for (const at of ats) {
        expect(at).toBeGreaterThanOrEqual(before);
        expect(at).toBeLessThanOrEqual(after);
      }
    });

    test("two identical dispatches without caller IDs get unique generated IDs and both fold", async () => {
      const store = createStore(memoryJournal());
      const live = await open(store, { clock: () => 1_000 });
      try {
        await live.dispatch({ _tag: "go" });
        await live.dispatch({ _tag: "go" });
        expect(live.getState()).toEqual({ n: 2 });
      } finally {
        await live.stop();
      }
      const ids = (await store.readLog()).records.flatMap(({ record }) =>
        record._tag === "message" ? [JSON.parse(record.id)] : [],
      );
      expect(ids).toEqual([
        ["generated", expect.any(String)],
        ["generated", expect.any(String)],
      ]);
      expect(ids[0]).not.toEqual(ids[1]);
    });
  });
}
