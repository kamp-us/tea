---
"@kampus/tea": minor
---

**Additive (declaration only):** `defineMachine` takes a table typed on its own as `Transitions<State, Msg, Cmds>` beside a plain `init`. The table names the State, Msg and Cmd types, so `init` needs no return annotation, and a phase or a command payload the table does not have is reported at that value. `Cmds` can be left out of `Transitions` for a table that emits none.

One addition is also a change at runtime. Beside such a table, `init` may return the State alone when it starts no command: `init: () => ({ _tag: "viewing", text: "" })`. A machine written that way with no `subs` runs as `run(machine, {})`. The machine's own `init` still returns `[state, cmds]`; on a machine with a transitions table it is now a wrapper around the function you wrote, not that function itself.

Every call that compiled before keeps its type, and `[state, cmds]` still works everywhere. Two starts need the longer form:

- A State that is itself an array is written `[state, []]`.
- In a call assigned to an annotated `Machine<…>`, a State returned alone needs `init: (): State => …`, and the annotation's Sub is `Sub<never>` rather than `never`. Leaving the annotation out needs neither.
