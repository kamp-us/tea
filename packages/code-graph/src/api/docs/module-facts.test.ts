import { afterEach, describe, expect, it } from "vitest";
import { type ApiDocFact, type ApiDocFacts, readApiDocFacts } from "../../api.js";
import { packageOf, removePackage } from "./docs-package.fixture.js";

// Which files are module files, which statements are barrel lines, and which comment is a file's
// module block (SPEC §13.10), read from small packages written for each case.
const MAP = { ".": { entry: "src/index.ts" } };

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) removePackage(root);
  root = undefined;
});

function factsOf(files: Readonly<Record<string, string>>, map: unknown = MAP): ApiDocFacts {
  root = packageOf(files);
  return readApiDocFacts(root, map);
}

const ofKind = (facts: readonly ApiDocFact[], block: ApiDocFact["block"]): ApiDocFact[] =>
  facts.filter((fact) => fact.block === block);
const placed = (facts: readonly ApiDocFact[]): string[] =>
  facts.map(({ file, line, name }) => `${file}:${line} ${name}`).sort();
const reaches = (fact: ApiDocFact | undefined): string[] =>
  (fact?.reachedBy ?? []).map(({ subpath, name }) => `${subpath} ${name}`).sort();

const M = "/** The module. */";
const D = "/** The declaration. */";

describe("readApiDocFacts: the module block of a file", { timeout: 120_000 }, () => {
  it.each<[string, string, string | null, number, string | null]>([
    ["a block above an import", `${M}\nimport "./x";\nexport const a = 1;\n`, M, 1, null],
    [
      "a block, blank lines, an import",
      `${M}\n\n\nimport "./x";\nexport const a = 1;\n`,
      M,
      1,
      null,
    ],
    ["no block above an import", 'import "./x";\nexport const a = 1;\n', null, 1, null],
    ["a block below the import", `import "./x";\n${D}\nexport const a = 1;\n`, null, 1, D],
    ["one block above an export", `${D}\nexport const a = 1;\n`, null, 1, D],
    ["two blocks above an export", `${M}\n\n${D}\nexport const a = 1;\n`, M, 1, D],
    ["three blocks above an export", `${M}\n/** Between. */\n${D}\nexport const a = 1;\n`, M, 1, D],
    [
      "two blocks above an import",
      `/** A license. */\n${M}\nimport "./x";\nexport const a = 1;\n`,
      "/** A license. */",
      1,
      null,
    ],
    [
      "a block below a line comment and a plain comment",
      `// Generated.\n/* Not a doc block. */\n\n${M}\nimport "./x";\nexport const a = 1;\n`,
      M,
      4,
      null,
    ],
    ["an empty block above an import", '/**/\nimport "./x";\nexport const a = 1;\n', null, 1, null],
    ["an empty block and a block above an export", `/**/\n${D}\nexport const a = 1;\n`, null, 1, D],
    [
      "a block above an import-equals",
      `${M}\nimport x = require("./x");\nexport const a = x;\n`,
      M,
      1,
      null,
    ],
    [
      "a many-line block above an export with its own",
      `/**\n * The module.\n *\n * @stability stable\n */\n\n${D}\nexport const a = 1;\n`,
      "/**\n * The module.\n *\n * @stability stable\n */",
      1,
      D,
    ],
  ])("%s", (_, text, block, line, declared) => {
    const { facts } = factsOf({ "src/index.ts": text, "src/x.ts": "export {};\n" });
    const [module, ...others] = ofKind(facts, "module");
    expect(others).toEqual([]);
    expect(module).toEqual({
      block: "module",
      file: "src/index.ts",
      line,
      name: "index.ts",
      reachedBy: [{ subpath: ".", name: "" }],
      text: block,
    });
    expect(ofKind(facts, "export").find(({ name }) => name === "a")?.text ?? null).toBe(declared);
  });

  it.each<[string, string, string | null, number]>([
    ["a block alone", `${M}\n`, M, 1],
    ["a block below a line comment", `// Nothing here yet.\n${M}\n`, M, 2],
    ["nothing", "", null, 1],
    ["a line comment alone", "// Nothing here yet.\n", null, 1],
    ["statements and no import or export", `${M}\n\n${D}\nconst a = 1;\nvoid a;\n`, M, 1],
  ])("in a map entry that is no module: %s", (_, text, block, line) => {
    const { facts, gaps } = factsOf({ "src/index.ts": text });
    expect(gaps).toEqual([]);
    expect(facts).toEqual([
      {
        block: "module",
        file: "src/index.ts",
        line,
        name: "index.ts",
        reachedBy: [{ subpath: ".", name: "" }],
        text: block,
      },
    ]);
  });
});

describe("readApiDocFacts: which files are module files", { timeout: 120_000 }, () => {
  it("takes a map entry and a file behind a whole-module name, and no file behind export * or a named re-export", () => {
    const { facts, gaps } = factsOf({
      "src/index.ts": [
        'export * from "./star";',
        'export { named } from "./named";',
        'export * as Line from "./line";',
        'import * as Two from "./two";',
        "export { Two };",
        "",
      ].join("\n"),
      "src/star.ts": "export const star = 1;\n",
      "src/named.ts": "export const named = 1;\n",
      "src/line.ts": "export const line = 1;\n",
      "src/two.ts": "export const two = 1;\n",
    });
    expect(gaps).toEqual([]);
    expect(placed(ofKind(facts, "module"))).toEqual([
      "src/index.ts:1 index.ts",
      "src/line.ts:1 line.ts",
      "src/two.ts:1 two.ts",
    ]);
    expect(placed(ofKind(facts, "barrel"))).toEqual(["src/index.ts:3 Line"]);
    expect(placed(ofKind(facts, "export"))).toEqual([
      "src/line.ts:1 line",
      "src/named.ts:1 named",
      "src/star.ts:1 star",
      "src/two.ts:1 two",
    ]);
  });

  it("keeps one fact for a file read under two subpaths and two names, with every reach", () => {
    const { facts } = factsOf(
      {
        "src/index.ts": 'export * as A from "./shared";\nexport * as B from "./shared";\n',
        "src/shared.ts": `${M}\nimport "./index";\nexport const shared = 1;\n`,
      },
      { ".": { entry: "src/index.ts" }, "./shared": { entry: "src/shared.ts" } },
    );
    const modules = ofKind(facts, "module");
    expect(placed(modules)).toEqual(["src/index.ts:1 index.ts", "src/shared.ts:1 shared.ts"]);
    expect(reaches(modules.find(({ name }) => name === "shared.ts"))).toEqual([
      ". A",
      ". B",
      "./shared ",
    ]);
    expect(placed(ofKind(facts, "barrel"))).toEqual(["src/index.ts:1 A", "src/index.ts:2 B"]);
  });

  it("names a module inside a module by the names that reach it, and its barrel line where it is written", () => {
    const { facts } = factsOf({
      "src/index.ts": 'export * as Outer from "./outer";\nexport * from "./more";\n',
      "src/outer.ts": `${D}\nexport * as Inner from "./deep/inner";\n`,
      "src/deep/inner.ts": "export const inner = 1;\n",
      "src/more.ts": '\n\nexport * as Late from "./late";\n',
      "src/late.tsx": "export const late = 1;\n",
    });
    const modules = ofKind(facts, "module");
    expect(placed(modules)).toEqual([
      "src/deep/inner.ts:1 inner.ts",
      "src/index.ts:1 index.ts",
      "src/late.tsx:1 late.tsx",
      "src/outer.ts:1 outer.ts",
    ]);
    expect(reaches(modules.find(({ name }) => name === "inner.ts"))).toEqual([". Outer.Inner"]);
    const barrels = ofKind(facts, "barrel");
    expect(placed(barrels)).toEqual([
      "src/index.ts:1 Outer",
      "src/more.ts:3 Late",
      "src/outer.ts:2 Inner",
    ]);
    expect(reaches(barrels.find(({ name }) => name === "Inner"))).toEqual([". Outer.Inner"]);
    expect(barrels.find(({ name }) => name === "Inner")?.text).toBe(D);
    expect(reaches(barrels.find(({ name }) => name === "Late"))).toEqual([". Late"]);
  });

  it("judges a barrel line that names a dependency or a declared module, and owes no module block for either", () => {
    const { facts, gaps } = factsOf({
      "src/index.ts": `${M}\n\n${D}\nexport * as Dep from "@demo/dep";\nexport * as Virtual from "virtual:thing";\n`,
      "src/ambient.d.ts": 'declare module "virtual:thing" {\n  export const thing: number;\n}\n',
      "node_modules/@demo/dep/package.json": '{ "name": "@demo/dep", "types": "index.d.ts" }\n',
      "node_modules/@demo/dep/index.d.ts": "export declare const dep: number;\n",
    });
    expect(gaps).toEqual([]);
    expect(placed(ofKind(facts, "module"))).toEqual(["src/index.ts:1 index.ts"]);
    const barrels = ofKind(facts, "barrel");
    expect(placed(barrels)).toEqual(["src/index.ts:4 Dep", "src/index.ts:5 Virtual"]);
    expect(barrels.map(({ text }) => text)).toEqual([D, null]);
    expect(placed(ofKind(facts, "export"))).toEqual(["src/ambient.d.ts:2 thing"]);
  });

  it("finds a barrel line whose name is published by a named re-export, a rename, or an import exported again", () => {
    const { facts, gaps } = factsOf({
      "src/index.ts": [
        'export { Foo } from "./lines";',
        'export { Baz as Bar } from "./lines";',
        'import { Qux } from "./lines";',
        "export { Qux };",
        'export { Far } from "./hop";',
        "",
      ].join("\n"),
      "src/hop.ts": 'export { Far } from "./lines";\n',
      "src/lines.ts": [
        D,
        'export * as Foo from "./foo";',
        'export * as Baz from "./baz";',
        'export * as Qux from "./qux";',
        'export * as Far from "./far";',
        'export * as Unpublished from "./far";',
        "",
      ].join("\n"),
      "src/foo.ts": "export const foo = 1;\n",
      "src/baz.ts": "export const baz = 1;\n",
      "src/qux.ts": "export const qux = 1;\n",
      "src/far.ts": "export const far = 1;\n",
    });
    expect(gaps).toEqual([]);
    const barrels = ofKind(facts, "barrel");
    expect(placed(barrels)).toEqual([
      "src/lines.ts:2 Foo",
      "src/lines.ts:3 Baz",
      "src/lines.ts:4 Qux",
      "src/lines.ts:5 Far",
    ]);
    expect(barrels.map((fact) => reaches(fact).join())).toEqual([
      ". Foo",
      ". Bar",
      ". Qux",
      ". Far",
    ]);
    expect(barrels[0]?.text).toBe(D);
    const modules = ofKind(facts, "module");
    expect(placed(modules)).toEqual([
      "src/baz.ts:1 baz.ts",
      "src/far.ts:1 far.ts",
      "src/foo.ts:1 foo.ts",
      "src/index.ts:1 index.ts",
      "src/qux.ts:1 qux.ts",
    ]);
    expect(reaches(modules.find(({ name }) => name === "baz.ts"))).toEqual([". Bar"]);
  });

  it("keeps both reaches of a barrel line published by name and inside a namespace", () => {
    const { facts } = factsOf({
      "src/index.ts": 'export { Ns } from "./b";\nexport * as Core from "./b";\n',
      "src/b.ts": '\nexport * as Ns from "./ns";\n',
      "src/ns.ts": "export const n = 1;\n",
    });
    const barrels = ofKind(facts, "barrel");
    expect(placed(barrels)).toEqual(["src/b.ts:2 Ns", "src/index.ts:2 Core"]);
    expect(reaches(barrels.find(({ name }) => name === "Ns"))).toEqual([". Core.Ns", ". Ns"]);
    expect(reaches(ofKind(facts, "module").find(({ name }) => name === "ns.ts"))).toEqual([
      ". Core.Ns",
      ". Ns",
    ]);
  });

  it("ends on two files that re-export one name from each other", () => {
    const { facts } = factsOf({
      "src/index.ts": 'export { Lost } from "./other";\nexport const kept = 1;\n',
      "src/other.ts": 'export { Lost } from "./index";\n',
    });
    expect(ofKind(facts, "barrel")).toEqual([]);
    expect(placed(ofKind(facts, "export"))).toEqual(["src/index.ts:2 kept"]);
  });

  it("names a barrel line by the name it writes, a string name and default included", () => {
    const { facts } = factsOf({
      "src/index.ts": 'export * as "my-ns" from "./m";\nexport * as default from "./n";\n',
      "src/m.ts": "export const m = 1;\n",
      "src/n.ts": "export const n = 1;\n",
    });
    expect(placed(ofKind(facts, "barrel"))).toEqual([
      "src/index.ts:1 my-ns",
      "src/index.ts:2 default",
    ]);
  });

  it("owes no module block for a JSON module, and still judges the barrel line that names one", () => {
    const tsconfig = JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        types: [],
        resolveJsonModule: true,
      },
      include: ["src"],
    });
    const { facts, gaps } = factsOf({
      "tsconfig.json": tsconfig,
      "src/index.ts": [
        M,
        'import pkg from "../package.json";',
        "export { pkg };",
        'import * as Whole from "./data.json";',
        "export { Whole };",
        'export * as Data from "./data.json";',
        "",
      ].join("\n"),
      "src/data.json": '{ "answer": 42 }\n',
    });
    expect(gaps).toEqual([]);
    expect(placed(ofKind(facts, "module"))).toEqual(["src/index.ts:1 index.ts"]);
    expect(placed(ofKind(facts, "barrel"))).toEqual(["src/index.ts:6 Data"]);
    expect(ofKind(facts, "export")).toEqual([]);
  });

  it("judges a barrel line that does not resolve when it is reached through a re-export too", () => {
    const { facts, gaps } = factsOf({
      "src/index.ts": [
        'export { Opt } from "./lines";',
        'export { Far as Away } from "./hop";',
        "export const kept = 1;",
        "",
      ].join("\n"),
      "src/hop.ts": 'export { Far } from "./lines";\n',
      "src/lines.ts": `${D}\nexport * as Opt from "optional-peer";\nexport * as Far from "./gone";\n`,
    });
    const barrels = ofKind(facts, "barrel");
    expect(placed(barrels)).toEqual(["src/lines.ts:2 Opt", "src/lines.ts:3 Far"]);
    expect(barrels.map((fact) => reaches(fact).join())).toEqual([". Opt", ". Away"]);
    expect(barrels.map(({ text }) => text)).toEqual([D, null]);
    expect(gaps.map(({ kind }) => kind)).toContain("no-declaration");
    expect(placed(ofKind(facts, "module"))).toEqual(["src/index.ts:1 index.ts"]);
  });

  it("judges a barrel line that does not resolve, and says the read has a gap", () => {
    const { facts, gaps } = factsOf({
      "src/index.ts": `${M}\n\n${D}\nexport * as Gone from "./gone";\n`,
    });
    expect(placed(ofKind(facts, "barrel"))).toEqual(["src/index.ts:4 Gone"]);
    expect(gaps.map(({ kind }) => kind)).toEqual(["unresolved-specifier", "no-declaration"]);
  });
});
