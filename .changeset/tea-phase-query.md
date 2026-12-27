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

An argument that may be a string, such as `Doc | "closed"`, is refused too, and so is `acceptedTypes<string>(doc, name)`, where the error sits on the machine instead. A flat reducer whose State is tagged is also refused a string: its answer was right, but a string is not one of its States. Pass the State, or call `acceptsOf`. Inside a generic function, an unconstrained `T` passed to a machine with a tagged State is refused, because `T` could be a string. Constrain it to `{ _tag: string }`, or type it `unknown`.

Unchanged: a machine whose State is a string or may be one, a bare `{ update }` record, a partial `{ _tag }`, `null` and `undefined`, a union of States, `acceptedTypes<State>(machine, state)`, and what the function returns at runtime. The function has a second type parameter now, inferred from the machine; leave it out.
