---
"@kampus/tea": minor
---

**Breaking:** On a store that keeps a log (`eventSourcedStore`), every `interpret` cell says what a restart may do with a request whose reply never came back. Before this, a wake always sent it again, which could start a second build or make a second charge.

Wrap each cell with the new `recover(handler, choice)` from `@kampus/tea/promise` or `@kampus/tea/effect`. The choice is `{ _tag: "repeat" }` when a second send is harmless, `{ _tag: "receipt", key }` when the receiver keeps the key, the input and its first outcome in one write, `{ _tag: "query", key, withinMs, ask }` when it can say what became of a key, or `{ _tag: "hold", key, check }` when none of these is true. A cell without one does not compile in `run`, an agent's `run` or `useMachine`, where the store's own type says it keeps a log. A store typed plain `Store`, an agent whose tools are typed only as a list, `createAgentHost` and JavaScript are refused at start with `RecoveryUndeclaredError`, before anything is loaded or sent. Runs on other stores change nothing.

Both engine entries also export the types `RecoveryChoice` (what a cell declares), `RecoveryAnswer` (what `ask` resolves to) and `RecoveryDeclared` (a cell that declares one), and the class `UnresolvedDeliveryNotice`; `@kampus/tea/agent` exports the type `ModelRecovery`. The declaration is one extra property on the cell, so a cell that has none is still a cell everywhere else.

Work that a restart cannot settle stays owed and is reported to `onError` as an `UnresolvedDeliveryNotice` with its key and what to check, while the rest of the run goes on. A receiver's answer that the Cmd's schemas refuse counts as no answer, and so does a throw from a handler called again: it is reported with its key and no longer rejects `ready`. An answer the log already keeps stands: one that contradicts it, returned or dispatched, is not folded. What a handler's first call returns or throws still settles it, but its `key` is read before it is sent, and one that throws, is empty or is not a string fails that dispatch with nothing sent. A handler called again that returns `owed()` is reported too. Only `ask` has a time limit, so give a `repeat` or `receipt` handler's request one of its own: one that never returns holds up the boot.

`autoBoot` and `bootResume` from `@kampus/tea/do` dispatch nothing while the run's log has handed out or holds work. Before this they asked for it again beside the engine, which could call a held tool twice.

For an agent, declare `recovery` on each `tool()` and `modelRecovery` on `defineAgent`; a wrapper passed to `.with` declares again with `recover`. A tool handler is now handed `call`, whose `id` and `callId` make a key for the receiver, and may return `owed()` when it does not know what became of its request. A run that waits on such a call rejects with a `DriveStalledError` that names it, without waiting for `deadlineMs`. `DriveFailedError` names one the run left behind.
