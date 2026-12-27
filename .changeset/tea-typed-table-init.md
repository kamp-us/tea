---
"@kampus/tea": minor
---

**Breaking (runtime):** `defineMachine` returns a new object when `update` is a transitions table. It used to return the object you passed in. That object is no longer changed at all, so keep using what `defineMachine` returns: `defineMachine(spec) === spec` is now false, and a field you assign on `spec` afterwards does not reach the machine. The machine has the same prototype and the same properties, declared the same way, and only its `init` is wrapped. It is not frozen, even if `spec` is. Defining a machine again still returns that machine, and a flat `Reducer` machine is still the object you passed in.

**Additive (declaration only):** `defineMachine` takes a table typed on its own as `Transitions<State, Msg, Cmds>` beside a plain `init`. The table names the State, Msg and Cmd types, so `init` needs no return annotation, and a phase or a command payload the table does not have is reported at that value, as is a misspelled optional property. `Cmds` can be left out of `Transitions` for a table that emits none. Every call that compiled before keeps its type.

**Additive:** beside such a table, `init` may return the State alone when it starts no command: `init: () => ({ _tag: "viewing", text: "" })`. A machine written that way with no `subs` runs as `run(machine, {})`. The machine's own `init` still returns `[state, cmds]`, and a tuple you return is passed on as the same array. Two starts need the longer form:

- A State that is itself an array is written `[state, []]`.
- In a call assigned to an annotated `Machine<…>`, a State returned alone needs `init: (): State => …`, and the annotation's Sub is `Sub<never>` rather than `never`. Leaving the annotation out needs neither.
