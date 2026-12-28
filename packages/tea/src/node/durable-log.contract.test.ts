import type { CodecDriver } from "../internal/persistence/durable-codec.fixture";
import {
  type Driver,
  machine,
} from "../internal/persistence/durable-host.fixture";
import type { ReceiptDriver } from "../internal/persistence/durable-receipts.fixture";
import type { WakeDriver } from "../internal/persistence/durable-wake.fixture";
import { run as promiseRun, recover } from "../promise";
import { durableLogContracts } from "./durable-log.contract.fixture";

// `see` only shows the test the Cmd as the store decoded it.
const REPEAT = { _tag: "repeat" } as const;

const promiseDriver: Driver = async (store, upload) =>
  promiseRun(machine(), {
    store,
    onError: () => {},
    interpret: {
      // The harness's receiver takes the file name together with the upload, once.
      upload: recover(upload, { _tag: "receipt", key: ({ file }) => file }),
    },
  }).ready;

const promiseWake: WakeDriver = async (machine, store, see) =>
  promiseRun(machine, {
    store,
    onError: () => {},
    supervision: "escalate",
    interpret: { see: recover(async (cmd) => see(cmd), REPEAT) },
  }).ready;

const promiseCodec: CodecDriver = async (program, store, see) =>
  promiseRun(program, {
    store,
    onError: () => {},
    interpret: { see: recover(async (cmd) => see(cmd), REPEAT) },
  }).ready;

const promiseReceipt: ReceiptDriver = (program, store) =>
  promiseRun(program, {
    store,
    supervision: "escalate",
    onError: () => {},
    interpret: {},
  }).ready;

durableLogContracts(
  "Promise",
  {
    crash: promiseDriver,
    wake: promiseWake,
    codec: promiseCodec,
    receipt: promiseReceipt,
  },
  true,
);
