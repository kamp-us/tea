import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DocsRun,
  KIT_MAP,
  KIT_REPORT,
  KIT_SHAPE,
  kitPackage,
  packageOf,
  removePackage,
  runDocsCli,
  snapshot,
} from "./docs-package.fixture.js";

// The module block of a file and the doc block of a barrel line, end to end (SPEC §13.10), through
// the CLI entry, over the committed kit package: 47 published declarations, 10 module files, 8
// barrel lines and 16 members, 19 of them all with a finding. The members have their own end to
// end in members/members.test.ts.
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
const write = (relative: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), text);
};
const replaceIn = (relative: string, from: string, to: string): void => {
  expect(read(relative)).toContain(from);
  write(relative, read(relative).replace(from, to));
};

// The kit's shape with some of its keys left out, written beside the package.
function shapeWithout(...keys: string[]): string {
  const shape = JSON.parse(fs.readFileSync(KIT_SHAPE, "utf8"));
  for (const key of keys) delete shape[key];
  const file = path.join(root, "shape.json");
  fs.writeFileSync(file, JSON.stringify(shape));
  return file;
}
const reportWith = (shape: string): DocsRun =>
  runDocsCli([root, "--api", KIT_MAP, "--api-docs", shape]);

const MODULE_BLOCK = "/**\n * Holds values in order.\n *\n * @stability stable\n */\n";

type Declaration = {
  block: string;
  file: string;
  line: number;
  name: string;
  findings: { kind: string; tag?: string }[];
  reachedBy: { subpath: string; name: string }[];
};
type Json = { judged: Record<string, number>; declarations: Declaration[]; gaps: unknown[] };

describe("code-graph --api-docs on module files and barrel lines", { timeout: 240_000 }, () => {
  it("lists every module file and barrel line out of shape beside the exports, counts each kind, and exits 0", () => {
    const run = report();
    expect(run.stdout).toBe(KIT_REPORT);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(lines(KIT_REPORT)).toEqual([
      "src/Cache.ts:1  Cache.ts  no module block",
      "src/Cache.ts:8  Cache.entries  no doc block",
      "src/Clock.ts:61  Clock.read  no doc block",
      "src/Codec.ts:1  Codec.ts  the description is empty",
      "src/Codec.ts:13  Codec.encode  no doc block",
      "src/Codec.ts:14  Codec.decode  no doc block",
      "src/Queue.ts:1  Queue.ts  no module block",
      "src/Queue.ts:10  Queue.items  no doc block",
      "src/Queue.ts:33  take  no doc block",
      "src/Retry.ts:14  Policy.times  no doc block",
      "src/Retry.ts:15  Policy.wait  no doc block",
      "src/Runs.ts:26  Run.url  the description is empty",
      "src/Runs.ts:26  Run.url  @category is forbidden",
      "src/Trace.ts:3  Trace.ts  @category is forbidden",
      "src/Trace.ts:18  Span.name  no doc block",
      "src/Trace.ts:19  Span.from  no doc block",
      "src/extras/index.ts:31  STARTED  missing @category",
      "src/index.ts:25  Queue  no doc block",
      "src/index.ts:29  Retry  missing @stability",
      "src/index.ts:29  Retry  @category is forbidden",
      "src/testing/fakes.ts:21  fakeCache  no doc block",
      "api docs: 47 exports, 10 modules, 8 barrel lines and 16 members judged, 19 with a finding",
    ]);
  });

  it("counts one of a kind in the singular", () => {
    const small = packageOf({
      "src/index.ts": `${MODULE_BLOCK}\n/**\n * @stability stable\n */\nexport * as One from "./one";\n`,
      "src/one.ts": `${MODULE_BLOCK}import "./index";\n\nexport const x = 1;\n`,
    });
    try {
      const run = (entry: string): string => {
        const map = path.join(small, "map.json");
        fs.writeFileSync(map, JSON.stringify({ ".": { entry } }));
        return runDocsCli([small, "--api", map, "--api-docs", KIT_SHAPE]).stdout;
      };
      expect(run("src/index.ts")).toBe(
        [
          "src/one.ts:8  x  no doc block",
          "api docs: 1 export, 2 modules, 1 barrel line and 0 members judged, 1 with a finding",
          "",
        ].join("\n"),
      );
      expect(run("src/one.ts")).toBe(
        [
          "src/one.ts:8  x  no doc block",
          "api docs: 1 export, 1 module, 0 barrel lines and 0 members judged, 1 with a finding",
          "",
        ].join("\n"),
      );
    } finally {
      removePackage(small);
    }
  });

  it("prints the same bytes on a second run and writes no file", () => {
    const before = snapshot(root);
    const first = report();
    expect(report().stdout).toBe(first.stdout);
    expect(snapshot(root)).toEqual(before);
  });

  it("drops a module file and a barrel line once each has its block, and lists a new module by name", () => {
    replaceIn(
      "src/Queue.ts",
      'import { pad } from "./internal/pad";',
      `${MODULE_BLOCK}import { pad } from "./internal/pad";`,
    );
    replaceIn(
      "src/index.ts",
      'export * as Queue from "./Queue";',
      '/**\n * @stability stable\n */\nexport * as Queue from "./Queue";',
    );
    const fixed = report();
    expect(fixed.stdout).not.toMatch(/ {2}Queue(\.ts)? {2}/);
    expect(countLine(fixed)).toBe(
      "api docs: 47 exports, 10 modules, 8 barrel lines and 16 members judged, 17 with a finding",
    );

    write(
      "src/Extra.ts",
      'import type { Instant } from "./Clock";\n\nexport const at: Instant = 0;\n',
    );
    const at = read("src/index.ts").split("\n").length;
    fs.appendFileSync(path.join(root, "src/index.ts"), 'export * as Extra from "./Extra";\n');
    const added = report();
    expect(added.stdout).toContain("src/Extra.ts:1  Extra.ts  no module block\n");
    expect(added.stdout).toContain("src/Extra.ts:3  at  no doc block\n");
    expect(added.stdout).toContain(`src/index.ts:${at}  Extra  no doc block\n`);
    expect(countLine(added)).toBe(
      "api docs: 48 exports, 11 modules, 9 barrel lines and 16 members judged, 20 with a finding",
    );
  });

  it("carries the kind, the counts by kind and every reach in --json", () => {
    const out = report("--json").stdout;
    expect(out).not.toContain(root);
    const { judged, declarations, gaps } = JSON.parse(out) as Json;
    expect(judged).toEqual({ barrel: 8, export: 47, member: 16, module: 10 });
    expect(gaps).toEqual([]);
    const others = declarations.filter(({ block }) => block !== "member");
    expect(others.map(({ block, file, name }) => `${block} ${file} ${name}`)).toEqual([
      "module src/Cache.ts Cache.ts",
      "module src/Codec.ts Codec.ts",
      "module src/Queue.ts Queue.ts",
      "export src/Queue.ts take",
      "module src/Trace.ts Trace.ts",
      "export src/extras/index.ts STARTED",
      "barrel src/index.ts Queue",
      "barrel src/index.ts Retry",
      "export src/testing/fakes.ts fakeCache",
    ]);
    expect(others[2]).toEqual({
      block: "module",
      file: "src/Queue.ts",
      findings: [{ kind: "missing-block" }],
      line: 1,
      name: "Queue.ts",
      reachedBy: [{ name: "Queue", subpath: "." }],
    });
    expect(others[7]).toEqual({
      block: "barrel",
      file: "src/index.ts",
      findings: [
        { kind: "missing-tag", tag: "@stability" },
        { kind: "forbidden-tag", tag: "@category" },
      ],
      line: 29,
      name: "Retry",
      reachedBy: [{ name: "Retry", subpath: "." }],
    });
  });

  it.each([
    [["module", "barrel", "member"], "api docs: 47 exports judged, 3 with a finding", 4],
    [["export", "barrel", "member"], "api docs: 10 modules judged, 4 with a finding", 5],
    [["export", "module", "member"], "api docs: 8 barrel lines judged, 2 with a finding", 4],
    [["export", "module", "barrel"], "api docs: 16 members judged, 10 with a finding", 12],
    [["barrel", "member"], "api docs: 47 exports and 10 modules judged, 7 with a finding", 8],
    [["export", "member"], "api docs: 10 modules and 8 barrel lines judged, 6 with a finding", 8],
    [["module", "barrel"], "api docs: 47 exports and 16 members judged, 13 with a finding", 15],
    [
      ["member"],
      "api docs: 47 exports, 10 modules and 8 barrel lines judged, 9 with a finding",
      11,
    ],
  ])("judges only the kinds the shape holds a rule for: without %j", (dropped, count, printed) => {
    const run = reportWith(shapeWithout(...dropped));
    expect(countLine(run)).toBe(count);
    expect(lines(run.stdout)).toHaveLength(printed);
  });

  it("leaves out a skipped file's module block, and the barrel lines of a skipped file", () => {
    expect(report().stdout).not.toContain("hidden");
    const all = reportWith(shapeWithout("skip"));
    expect(all.stdout).toContain("src/internal/hidden.ts:1  hidden.ts  no module block\n");
    expect(countLine(all)).toBe(
      "api docs: 48 exports, 11 modules, 8 barrel lines and 16 members judged, 21 with a finding",
    );

    const shape = JSON.parse(fs.readFileSync(KIT_SHAPE, "utf8"));
    shape.skip = ["src/index.ts", "**/internal/**"];
    fs.writeFileSync(path.join(root, "shape.json"), JSON.stringify(shape));
    const noBarrel = reportWith(path.join(root, "shape.json"));
    expect(noBarrel.stdout).not.toContain("src/index.ts:");
    expect(countLine(noBarrel)).toBe(
      "api docs: 47 exports, 9 modules, 0 barrel lines and 16 members judged, 17 with a finding",
    );
  });
});
