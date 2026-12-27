---
"@kampus/tea": minor
---

**Breaking (`./promise`):** a booted run has `send`, and `tell` is removed from `@kampus/tea/promise`.

The run knows which machine it runs, so you no longer pass it. Call the run `ready` gives:

```ts
// before
import { run, tell } from "@kampus/tea/promise";
const worker = await run(machine, handlers).ready;
tell(machine, worker, msg);

// after
import { run } from "@kampus/tea/promise";
const worker = await run(machine, handlers).ready;
worker.send(msg);
```

- `send` answers what `tell` did, at the call: `"stopped"` first, then `"no_cell"`, else `"queued"`. `TellAnswer` keeps its name. A failure after `"queued"` still reaches the receiver's `onError`.
- `send` is bound to its run, so a detached `send` and a spread of the run both work.
- The handle `run` returns has no `send`. Wait for `ready`, which now resolves to an object of its own and no longer to that same handle.
- `Run` no longer carries tea's private line key in its type. A test double for a `Run` is a `Runtime` with a `send`.
- A handle cast past its type (`{} as Run<S, M>`) throws JavaScript's `TypeError` at the call, where `tell` threw "`tell` needs a run handle from `run`".
- `send` checks the State, not the shape of the Msg. Validate a Msg from outside the program before you send it.

`tell` on `@kampus/tea/effect` is unchanged.
