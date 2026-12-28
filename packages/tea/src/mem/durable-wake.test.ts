import {
  liveEqualsWake,
  type WakeDriver,
} from "../internal/persistence/durable-wake.fixture";
import { recover, run } from "../promise";

// `see` only shows the test the Cmd as the store decoded it.
const REPEAT = { _tag: "repeat" } as const;

const driver: WakeDriver = async (machine, store, see) =>
  run(machine, {
    store,
    onError: () => {},
    supervision: "escalate",
    interpret: { see: recover(async (cmd) => see(cmd), REPEAT) },
  }).ready;

liveEqualsWake("Promise", driver);
