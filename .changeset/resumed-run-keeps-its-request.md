---
"@kampus/tea": patch
---

An agent run resumed from a log answers the request it was born with, even when the host that wakes it passes another one. A wake replays the steps since the last checkpoint, and replaying the run's start took the `input` of the agent doing the waking, so `agent.run("CHANGED", { store })` over a run started with `"Hello"` asked the model for `"CHANGED"` if no checkpoint had been taken since the start, and for `"Hello"` if one had. It is now `"Hello"` either way, as `instructions` already were. A run on an empty store, and a new run started over a finished one, answer the request they are given, as before. So does a saved State whose run had not begun, in a store with no log. A log that holds a birth and no start yet keeps the request it was born with.
