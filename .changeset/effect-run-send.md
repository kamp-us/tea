---
"@kampus/tea": minor
---

**Breaking (`./effect`):** a booted run has `send`, and `tell` is removed from `@kampus/tea/effect`.

The run knows which machine it runs, so you no longer pass it. Call the run `ready` gives:

```ts
// before
import { run, tell } from "@kampus/tea/effect";
const worker = yield* (yield* run(machine, handlers)).ready;
yield* tell(machine, worker, msg);

// after
import { run } from "@kampus/tea/effect";
const worker = yield* (yield* run(machine, handlers)).ready;
yield* worker.send(msg);
```

- `send(msg)` is an Effect, as `tell` was. Nothing is checked or queued until it runs: one made before a `stop()` and run after it answers `"stopped"`. In `spawn`, write `notify: parentRun.send(msg)`.
- It answers what `tell` did: `"stopped"` first, then `"no_cell"`, else `"queued"`. It never fails, and `TellAnswer` keeps its name. A failure after `"queued"` still reaches the receiver's `onError`.
- `send` is bound to its run, so a detached `send` and a spread of the run both work.
- The handle `run` yields has no `send`. Wait for `ready`, which now succeeds with an object of its own and no longer with that same handle.
- A handle cast past its type (`{} as EffectRun<S, M>`) throws JavaScript's `TypeError` at the call, before there is an Effect. `tell` gave an Effect that died with "`tell` needs a run handle from `run`".
- `send` checks the State, not the shape of the Msg. Validate a Msg from outside the program before you send it.
