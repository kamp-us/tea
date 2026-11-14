---
"@demlik/code-graph": minor
---

`--api <map> --api-docs <shape>` also judges the doc block of a member, when the shape holds a `member` rule.

Before, a published interface or a service class passed with every field undocumented: the report judged the declaration's own block and nothing inside it. Now a shape can carry a `member` rule beside `export`, `module` and `barrel`, written like them:

```json
{
  "export": { "block": "required", "description": "required", "required": ["@category"] },
  "member": { "block": "required", "description": "required", "forbidden": ["@category"] }
}
```

```ts
export class Runs extends Service<
  Runs,
  {
    /** Asks the host for a new set of runs. */
    readonly start: (commit: string) => void;
    readonly at: (commit: string) => readonly Run[];
  }
>()("Runs") {}
```

```
src/Runs.ts:37  Runs.at  no doc block
api docs: 47 exports, 10 modules, 8 barrel lines and 16 members judged, 1 with a finding
```

The members of a published declaration are the properties, methods and accessors its own text writes: in an interface's body, a class's body, the type literals of a type alias, of a variable's declared type and of a function's return type, and the type literals among the type arguments of a class's `extends` and `implements` clauses, which is where a service class writes its shape. A member's own type is read the same way, so a member can hold members (`Runs.at.complete`). A `private` or `#name` class member, a call, construct or index signature, a constructor and an enum's member are not judged. A member is named `Declaration.path`; overloads, a getter with its setter and one field in two arms of a union are one member, judged at the first.

A member's block is the last `/** … */` comment above it that starts on a later line than the token before the member, as TypeScript attaches comments: `{ /** The name. */ readonly name: string }` on one line has no block for `name`.

The doc gate (`--ci`, `--accept-api-docs`) holds a member in `api-docs-ledger.json` under `block: "member"`. A shape with no `member` rule prints what it printed. `readApiDocFacts` returns a fact for each member beside the others; read a fact's `block` to tell them apart.
