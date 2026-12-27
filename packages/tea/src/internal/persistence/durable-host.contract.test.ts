import { recover, run } from "../../promise";
import { crashContract, type Driver, machine } from "./durable-host.fixture";

const promiseDriver: Driver = async (store, upload) =>
  run(machine(), {
    store,
    onError: () => {},
    interpret: {
      // The harness's receiver takes the file name together with the upload, once.
      upload: recover(upload, { _tag: "receipt", key: ({ file }) => file }),
    },
  }).ready;

crashContract("Promise", promiseDriver);
