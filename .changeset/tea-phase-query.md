---
"@kampus/tea": minor
---

**Breaking:** `acceptedTypes(machine, "closed")` no longer compiles when the machine's type says its State is tagged. A phase name is not a State value, so the call always answered `[]` for a transitions machine, whatever that phase handles. The error sits on the string and names `acceptsOf`.

```ts
// Before: compiled, and answered [] for a phase that handles two Msgs.
acceptedTypes(doc, "closed");

// After: ask by phase name, or pass a State value.
acceptsOf(doc, "closed"); // ["idle", "reopen"]
acceptedTypes(doc, { _tag: "closed" }); // ["idle", "reopen"]
```

`msgKeysOf(doc)` is the other question: every Msg type the machine handles, across all of its phases.

An argument that may be a string, such as `Doc | "closed"`, is refused too. Some correct uses can meet the refusal:

- **A flat reducer whose State is tagged.** Its answer to a string was right, but `Machine` does not record the update form in its type, so the two forms cannot be told apart. Pass the State, or call `acceptsOf`.
- **A generic wrapper around a machine whose State is tagged.** An `S` not known to have a `_tag` is refused. Constrain it to `{ _tag: string }` or type it `unknown`.
- **A generic wrapper whose machine or State is still a type parameter.** An `S` passed to a `Machine<S, …>`, or to an `M extends Machine<S, …>`, compiles as before. So does an `S` or a `string` passed to an `M extends { update: object }`. An argument whose type TypeScript cannot resolve yet can be refused. For example:
  - A `Q extends S`, where `S` is not constrained to have a `_tag`. Write the State out: `acceptedTypes<S>(machine, q)`.
  - A type computed from the machine, such as `StateOf<M>` for a conditional type of your own that reads the State out of `M`. Write it out: `acceptedTypes<StateOf<M>>(machine, state)`.
  - A `Partial<S>`, or a `string`, passed to a `Machine<S, …>`. Pass the actual State, an `S`.

Only an inferred argument is checked. A type argument you write is believed, so `acceptedTypes<string>(doc, name)` and `acceptedTypes<{}>(doc, name)` still compile and still answer `[]` for a transitions machine. So does an argument typed `unknown` or `any`.

Unchanged: a machine whose State is a string or may be one, a bare `{ update }` record, a partial `{ _tag }`, `null` and `undefined`, a union of States, `acceptedTypes<State>(machine, state)`, and what the function returns at runtime.

The function has two more type parameters now, inferred from the machine; leave them out. Because the machine is inferred, a table written inline in the call may carry keys other than `update` and `__form`, which used to be an excess-property error. A missing `update` or a wrong `__form` is still an error.
