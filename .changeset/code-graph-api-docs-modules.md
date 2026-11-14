---
"@demlik/code-graph": minor
---

`--api <map> --api-docs <shape>` also judges the block at the top of a module file and the block above a barrel line, when the shape holds a rule for them.

Before, the doc report and the doc gate saw only declarations. A new module could land with no module block, and a new `export * as Name from "./Name"` line with no doc block, and both runs stayed green. Now a shape can carry a `module` and a `barrel` rule beside `export`, each written like the `export` rule:

```json
{
  "export": { "block": "required", "description": "required", "required": ["@category"] },
  "module": { "block": "required", "description": "required" },
  "barrel": { "block": "required", "description": "optional", "required": ["@since"] }
}
```

```
src/Queue.ts:1  Queue.ts  no module block
src/index.ts:25  Queue  no doc block
api docs: 45 exports, 9 modules and 7 barrel lines judged, 2 with a finding
```

A module file is a file the report reads whole: a map entry's file, or the file behind `export * as Name from "./file"` or `import * as Name from "./file"; export { Name }`. A JSON module is not one. Its module block is the first `/** … */` comment above its first statement when that statement is an import or a second `/** … */` comment follows; one block alone above an `export` belongs to that export. A barrel line is an `export * as Name from "…"` statement, judged whatever it names, and found when the published name reaches it directly or through named re-exports and renames. The doc gate (`--ci`, `--accept-api-docs`) holds both in `api-docs-ledger.json` under `block: "module"` and `block: "barrel"`.

A shape with only an `export` rule prints what it printed. Two things changed for a caller that reads the data:

- `judged` in `--json`, and in what `judgeApiDocs` returns, is a count per block kind (`{ "export": 37 }`) where it was one number.
- `readApiDocFacts` returns a fact for each module file and barrel line beside the declarations. Read a fact's `block` to tell them apart.
