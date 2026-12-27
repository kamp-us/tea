---
"@kampus/tea": minor
---

**Additive (declaration only)** `Transitions` takes an optional fourth type argument that names the cells a table must have.

`satisfies Transitions<State, Msg, Cmds, { done: "collect" }>` does not compile until the `done` row has a `collect` cell. Every cell you do not name stays optional, and a table with three type arguments means what it did before. Nothing changes at runtime.
