---
"@kampus/tea": minor
---

**Breaking:** a Msg runs only a handler that is an own property of the machine's `update` table, or of the state's own row in it. A handler or row that `update` inherited used to run. It is now refused with `NoCellError` by `applyCell`, `tryApplyCell`, both engines' `run`, and every fold and replay. This is what stops a Msg tagged `toString`, or a State with that tag, from reaching the method every object inherits. A handler you declare under such a name runs, and a handler or row declared as a non-enumerable property still counts.

You are affected if a table or a row is a class instance, a subclass, or made with `Object.create`. Name every function it needs as an own entry:

```ts
// Before: `edit` is inherited from `baseRow`, so it is now refused.
const open = Object.assign(Object.create(baseRow), { close });

// After: each handler is an own entry.
const open = { edit: baseRow.edit, close };
```

Spreading the object that inherits, `{ ...open }`, does not help: a spread copies own enumerable properties only, so it leaves out inherited handlers and every class method. A whole inherited row is moved the same way: `{ ...rows, closed: rows.closed }`. Make this change before you deploy the upgrade to a host with stored runs. A log store wakes a run by folding its stored messages through `update`, so a stored message that an inherited handler applied makes the wake refuse until the table declares that handler.

`acceptedTypes`, `acceptsOf`, `describeMachine`, `msgKeysOf` and `toMermaid` list exactly the rows and handlers dispatch uses. They now include non-enumerable ones. `describeMachine`, `msgKeysOf` and `toMermaid` no longer list an entry that is not a function as a Msg type, or an entry such as `closed: null` as a state. `detectUpdateForm` reads a table whose entries are all non-enumerable by the first of them.

`NoCellError`'s message now says that no handler ran, which row of `update` (or which flat table) to check, and what the state accepts. Its opening, up to the state name, and its `msgType`, `stateName` and `acceptedTypes` are unchanged. The rest of the wording changed, so match on those fields.
