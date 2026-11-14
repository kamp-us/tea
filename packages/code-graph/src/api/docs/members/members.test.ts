import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DOCS_MAP,
  DOCS_REPORT,
  DOCS_SHAPE,
  type DocsRun,
  docsPackage,
  KIT_MAP,
  KIT_SHAPE,
  kitPackage,
  packageOf,
  removePackage,
  runDocsCli,
} from "../docs-package.fixture.js";

// The doc block of a member, end to end (SPEC §13.10), through the CLI entry, over the committed
// kit package: 16 members in seven declarations, a service class's shape among them, 10 of them
// with a finding.
let root: string;
beforeEach(() => {
  root = kitPackage();
});
afterEach(() => removePackage(root));

const report = (...extra: string[]): DocsRun =>
  runDocsCli([root, "--api", KIT_MAP, "--api-docs", KIT_SHAPE, ...extra]);
const lines = (stdout: string): string[] => stdout.trimEnd().split("\n");
const countLine = (run: DocsRun): string => lines(run.stdout).at(-1) ?? "";
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), "utf8");
const replaceIn = (relative: string, from: string, to: string): void => {
  expect(read(relative)).toContain(from);
  fs.writeFileSync(path.join(root, relative), read(relative).replace(from, to));
};

// The kit's shape with only these rules, written beside the package.
function shapeOnly(...kinds: string[]): string {
  const { skip, order, ...rules } = JSON.parse(fs.readFileSync(KIT_SHAPE, "utf8"));
  const kept = Object.fromEntries(kinds.map((kind) => [kind, rules[kind]]));
  const file = path.join(root, "shape.json");
  fs.writeFileSync(file, JSON.stringify({ skip, order, ...kept }));
  return file;
}

type Declaration = {
  block: string;
  file: string;
  line: number;
  name: string;
  findings: { kind: string; tag?: string }[];
  reachedBy: { subpath: string; name: string }[];
};
type Json = { judged: Record<string, number>; declarations: Declaration[] };

describe("code-graph --api-docs on members", { timeout: 240_000 }, () => {
  it("lists every member out of shape under its declaration's name, and counts the members", () => {
    const run = runDocsCli([root, "--api", KIT_MAP, "--api-docs", shapeOnly("member")]);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(lines(run.stdout)).toEqual([
      "src/Cache.ts:8  Cache.entries  no doc block",
      "src/Clock.ts:61  Clock.read  no doc block",
      "src/Codec.ts:13  Codec.encode  no doc block",
      "src/Codec.ts:14  Codec.decode  no doc block",
      "src/Queue.ts:10  Queue.items  no doc block",
      "src/Retry.ts:14  Policy.times  no doc block",
      "src/Retry.ts:15  Policy.wait  no doc block",
      "src/Runs.ts:26  Run.url  the description is empty",
      "src/Runs.ts:26  Run.url  @category is forbidden",
      "src/Trace.ts:18  Span.name  no doc block",
      "src/Trace.ts:19  Span.from  no doc block",
      "api docs: 16 members judged, 10 with a finding",
    ]);
  });

  it("fails a new field of a service's shape by name, and passes it once it has its block", () => {
    replaceIn(
      "src/Runs.ts",
      "    /** Reads the runs at a commit. */\n",
      "    readonly stop: (commit: string) => { readonly stopped: boolean };\n    /** Reads the runs at a commit. */\n",
    );
    const added = report();
    expect(added.stdout).toContain("src/Runs.ts:40  Runs.stop  no doc block\n");
    expect(added.stdout).toContain("src/Runs.ts:40  Runs.stop.stopped  no doc block\n");
    expect(countLine(added)).toBe(
      "api docs: 47 exports, 10 modules, 8 barrel lines and 18 members judged, 21 with a finding",
    );

    replaceIn(
      "src/Runs.ts",
      "    readonly stop: (commit: string) => { readonly stopped: boolean };\n",
      "    /** Ends the runs at a commit. */\n    readonly stop: (commit: string) => {\n      /** Whether any run was live. */\n      readonly stopped: boolean;\n    };\n",
    );
    const fixed = report();
    expect(fixed.stdout).not.toContain("Runs.stop");
    expect(countLine(fixed)).toBe(
      "api docs: 47 exports, 10 modules, 8 barrel lines and 18 members judged, 19 with a finding",
    );
  });

  it("carries a member's kind, its path and its declaration's reaches in --json", () => {
    const { judged, declarations } = JSON.parse(report("--json").stdout) as Json;
    expect(judged).toEqual({ barrel: 8, export: 47, member: 16, module: 10 });
    const members = declarations.filter(({ block }) => block === "member");
    expect(members.map(({ file, name }) => `${file} ${name}`)).toEqual([
      "src/Cache.ts Cache.entries",
      "src/Clock.ts Clock.read",
      "src/Codec.ts Codec.encode",
      "src/Codec.ts Codec.decode",
      "src/Queue.ts Queue.items",
      "src/Retry.ts Policy.times",
      "src/Retry.ts Policy.wait",
      "src/Runs.ts Run.url",
      "src/Trace.ts Span.name",
      "src/Trace.ts Span.from",
    ]);
    expect(members.find(({ name }) => name === "Run.url")).toEqual({
      block: "member",
      file: "src/Runs.ts",
      findings: [{ kind: "missing-description" }, { kind: "forbidden-tag", tag: "@category" }],
      line: 26,
      name: "Run.url",
      reachedBy: [{ name: "Runs.Run", subpath: "." }],
    });
    // A declaration two subpaths reach hands both reaches to its members.
    expect(members.find(({ name }) => name === "Clock.read")?.reachedBy).toEqual([
      { name: "Clock.Clock", subpath: "." },
      { name: "Clock", subpath: "./clock" },
    ]);
  });

  it("holds an optional member block to the rest of its rule, and judges no member without a rule", () => {
    const shape = JSON.parse(fs.readFileSync(KIT_SHAPE, "utf8"));
    shape.member.block = "optional";
    fs.writeFileSync(path.join(root, "optional.json"), JSON.stringify(shape));
    const optional = runDocsCli([
      root,
      "--api",
      KIT_MAP,
      "--api-docs",
      path.join(root, "optional.json"),
    ]);
    expect(optional.stdout).toContain("src/Runs.ts:26  Run.url  @category is forbidden\n");
    expect(optional.stdout).not.toContain("Cache.entries");
    expect(countLine(optional)).toBe(
      "api docs: 47 exports, 10 modules, 8 barrel lines and 16 members judged, 10 with a finding",
    );

    const without = runDocsCli([
      root,
      "--api",
      KIT_MAP,
      "--api-docs",
      shapeOnly("export", "module", "barrel"),
    ]);
    expect(without.stdout).not.toMatch(/ {2}\w+\.(entries|read|url|times) {2}/);
    expect(countLine(without)).toBe(
      "api docs: 47 exports, 10 modules and 8 barrel lines judged, 9 with a finding",
    );
  });

  it("counts one member in the singular", () => {
    const small = packageOf({
      "src/index.ts": "export interface One {\n  readonly only: number;\n}\n",
    });
    try {
      const map = path.join(small, "map.json");
      fs.writeFileSync(map, JSON.stringify({ ".": { entry: "src/index.ts" } }));
      const run = runDocsCli([small, "--api", map, "--api-docs", shapeOnly("member")]);
      expect(run.stdout).toBe(
        "src/index.ts:2  One.only  no doc block\napi docs: 1 member judged, 1 with a finding\n",
      );
    } finally {
      removePackage(small);
    }
  });
});

// One shape file drives every check (the epic's second criterion): the first fixture's own shape
// with a rule for each later kind beside it prints, for its published declarations, what it
// printed before those kinds existed.
describe("code-graph --api-docs: one shape for every kind", { timeout: 240_000 }, () => {
  it("prints the first fixture's bytes with only an export rule, and the same export findings with all four", () => {
    const docs = docsPackage();
    try {
      const args = (shape: string): string[] => [docs, "--api", DOCS_MAP, "--api-docs", shape];
      expect(runDocsCli(args(DOCS_SHAPE)).stdout).toBe(DOCS_REPORT);

      const { module, barrel, member } = JSON.parse(fs.readFileSync(KIT_SHAPE, "utf8"));
      const all = { ...JSON.parse(fs.readFileSync(DOCS_SHAPE, "utf8")), module, barrel, member };
      const file = path.join(docs, "all.json");
      fs.writeFileSync(file, JSON.stringify(all));
      const exportsOf = (shape: string): Declaration[] =>
        (JSON.parse(runDocsCli([...args(shape), "--json"]).stdout) as Json).declarations.filter(
          ({ block }) => block === "export",
        );
      const four = JSON.parse(runDocsCli([...args(file), "--json"]).stdout) as Json;
      expect(Object.keys(four.judged)).toEqual(["barrel", "export", "member", "module"]);
      expect(four.judged.export).toBe(48);
      expect(exportsOf(file)).toEqual(exportsOf(DOCS_SHAPE));
      expect(exportsOf(file)).toHaveLength(18);
    } finally {
      removePackage(docs);
    }
  });
});
