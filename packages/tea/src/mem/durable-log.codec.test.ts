import {
  type CodecDriver,
  codecContract,
} from "../internal/persistence/durable-codec.fixture";
import { recover, run } from "../promise";

// `see` only shows the test the Cmd as the store decoded it.
const REPEAT = { _tag: "repeat" } as const;

const driver: CodecDriver = async (program, store, see) =>
  run(program, {
    store,
    onError: () => {},
    interpret: { see: recover(async (cmd) => see(cmd), REPEAT) },
  }).ready;

codecContract("Promise", driver);
