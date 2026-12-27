---
"@kampus/tea": patch
---

A Msg now runs only a handler the machine's own `update` declares. A Msg tagged `toString` used to reach the method every object inherits, and so did a state tag or a cell found on a prototype. `applyCell`, `tryApplyCell`, both engines and replay now refuse these with `NoCellError`, while a cell you declare under such a name runs. `acceptedTypes`, `acceptsOf`, `describeMachine` and `msgKeysOf` read the same own, callable cells, and `detectUpdateForm` the same own entries. That includes a row or cell declared as a non-enumerable property. A table that inherits its rows or cells from a prototype must copy them onto itself, for example with a spread.

`NoCellError`'s message now says that no handler ran, which row of `update` (or which flat table) to check, and what the state accepts. Its opening, up to the state name, and its `msgType`, `stateName` and `acceptedTypes` are unchanged. The rest of the wording changed, so match on those fields.
