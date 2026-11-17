import {
  clockMachine,
  logClockContract,
} from "../internal/persistence/log-clock.fixture";
import { run } from "../promise";

logClockContract(
  "Promise",
  (store, opts) =>
    run(clockMachine, {
      ...opts,
      store,
      interpret: { left: async () => {}, right: async () => {} },
    }).ready,
);
