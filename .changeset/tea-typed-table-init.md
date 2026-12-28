---
"@kampus/tea": minor
---

**Breaking (runtime):** `defineMachine` returns a new object when `update` is a transitions table. It used to return the object you passed in. That object is no longer changed at all, so keep using what `defineMachine` returns: `defineMachine(spec) === spec` is now false, and a field you assign on `spec` afterwards does not reach the machine. The machine has the same prototype and the same properties, declared the same way, and only its `init` is wrapped. It is not frozen, even if `spec` is. A getter still runs on `spec`, so it can read a `#private` field. A method cannot rely on that: one that reads a private field, `init` included, may throw when it is called on the machine or by an engine. Engines already called `init` that way. Defining a machine again still returns that machine, and a flat `Reducer` machine is still the object you passed in.

**Breaking:** beside a table typed on its own as `Transitions<State, Msg, Cmds>`, a machine's type now says what its definition uses. Its Cmds are the ones the table names, and with no `subs` it has no Sub. Running one takes no `subscribe`, and a mistyped Cmd in `init` is refused. Three calls that compiled before need a change:

1. Delete a `subscribe` handler for a machine that lists no `subs`. It could never run.

   ```ts
   run(machine, { interpret, subscribe: { tick } }); // before
   run(machine, { interpret }); // after
   ```

2. Name on the table a Cmd that only `init` starts.

   ```ts
   const update: Transitions<State, Msg, never> = { … }; // before
   const update: Transitions<State, Msg, Load> = { … }; // after
   ```

   `never` and `Cmd<never>` both say "no Cmd", but the table and an annotated `init` now have to say it the same way. A `Transitions<State, Msg, never>` beside an `init` that returns `readonly Cmd<never>[]` is refused: write `readonly never[]`, or leave both annotations out.

3. Declare the wide type of a variable, an array or a copy that starts with a machine that has no Subs and later holds one that has.

   ```ts
   const quiet = defineMachine({ init, update });
   let current = quiet; // before
   let current: Machine<State, Msg, Load, Sub, unknown> = quiet; // after
   current = machineWithSubs;
   ```

A machine that lists `subs`, or takes its Sub from an annotation, a spread machine, `types` or explicit type arguments, keeps the type it had.

**Additive (declaration only):** the table names the State, Msg and Cmd types, so `init` needs no return annotation. A phase or a command payload the table does not have is reported at that value, as is a misspelled optional property. `Cmds` can be left out of `Transitions` for a table that emits none.

**Additive:** beside such a table, `init` may return the State alone when it starts no command: `init: () => ({ _tag: "viewing", text: "" })`. The machine's own `init` still returns `[state, cmds]`, and a tuple you return is passed on as the same array. Two starts need the longer form:

- A State that is itself an array is written `[state, []]`.
- In a call assigned to an annotated `Machine<…>`, a State returned alone needs `init: (): State => …`, and the annotation's Sub is `Sub<never>` rather than `never`. Leaving the annotation out needs neither.
