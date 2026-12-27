---
"@kampus/tea": minor
---

**Additive (declaration only):** `defineMachine` takes a table typed on its own as `Transitions<State, Msg, Cmds>` beside a plain `init`. The table names the State, Msg and Cmd types, so `init: () => [{ _tag: "viewing", text: "" }, []]` compiles without a return annotation, with or without an initial command. A phase or a command payload the table does not have is reported at that value.
