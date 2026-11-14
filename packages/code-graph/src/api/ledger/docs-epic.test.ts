import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DocsRun,
  KIT_MAP,
  KIT_SHAPE,
  kitPackage,
  removePackage,
  runDocsCli,
} from "../docs/docs-package.fixture.js";
import { API_DOCS_LEDGER_FILENAME } from "./docs.js";
import { append, entries, FAILED_TAIL, lineOf, replaceIn } from "./docs-ledger.fixture.js";

// The whole doc gate on one package (issue 918's first criterion): the kit has four subpaths, a
// barrel of eight `export * as` lines and 47 exports, 19 of its declarations recorded. A new
// service class, module file, barrel line and interface member then each fail by name, and nothing
// recorded is listed.
let root: string;
beforeEach(() => {
  root = kitPackage();
});
afterEach(() => removePackage(root));

const gate = (...flags: string[]): DocsRun =>
  runDocsCli([root, "--api", KIT_MAP, "--api-docs", KIT_SHAPE, ...flags]);
const failed = (count: number, ...lines: string[]): string[] => [
  `API DOCS LEDGER FAILED — ${count} declaration(s) in scope . not in ${API_DOCS_LEDGER_FILENAME}:`,
  ...lines.map((line) => `  ${line}`),
  FAILED_TAIL,
];

const SERVICE = [
  "",
  "export class Builds extends Service<",
  "  Builds,",
  "  {",
  "    /** Starts a build of a commit. */",
  "    readonly start: (commit: string) => void;",
  "  }",
  '>()("Builds") {}',
  "",
].join("\n");
const MODULE = [
  'import type { Instant } from "./Clock";',
  "",
  "/**",
  " * The instant every count starts at.",
  " *",
  " * @stability stable",
  " * @category constants",
  " */",
  "export const first: Instant = 0;",
  "",
].join("\n");
const TAKE = "export function take<A>(queue: Queue<A>): A | undefined {";

describe("code-graph --api-docs --ci on a whole package", { timeout: 240_000 }, () => {
  it("names a new service class, module file, barrel line and member, then three, then drops a recorded export once it is documented", () => {
    const baseline = gate("--accept-api-docs", "--reason", "baseline");
    expect(baseline.code).toBe(0);
    expect(entries(root)).toHaveLength(19);
    expect(gate("--ci").stdout).toBe(
      "api docs ledger: PASS — scope ., 19 recorded declaration(s), none new.\n",
    );

    replaceIn(
      root,
      "src/Runs.ts",
      "  readonly name: string;\n",
      "  readonly name: string;\n  readonly retried: boolean;\n",
    );
    append(root, "src/Runs.ts", SERVICE);
    fs.writeFileSync(path.join(root, "src/Extra.ts"), MODULE);
    append(root, "src/index.ts", 'export * as Extra from "./Extra";\n');
    const service = `src/Runs.ts:${lineOf(root, "src/Runs.ts", "export class Builds")}  Builds  no doc block`;
    const line = `src/index.ts:${lineOf(root, "src/index.ts", "export * as Extra")}  Extra  no doc block`;

    const four = gate("--ci");
    expect(four.code).toBe(1);
    expect(four.stdout).toBe(
      [
        ...failed(
          4,
          "src/Extra.ts:1  Extra.ts  no module block",
          "src/Runs.ts:17  Run.retried  no doc block",
          service,
          line,
        ),
        "",
      ].join("\n"),
    );
    expect(entries(root)).toHaveLength(19);

    replaceIn(
      root,
      "src/Runs.ts",
      "  readonly retried: boolean;\n",
      "  /** Whether the host ran it again. */\n  readonly retried: boolean;\n",
    );
    const three = gate("--ci");
    expect(three.code).toBe(1);
    expect(three.stdout).toBe(
      [
        ...failed(
          3,
          "src/Extra.ts:1  Extra.ts  no module block",
          `src/Runs.ts:${lineOf(root, "src/Runs.ts", "export class Builds")}  Builds  no doc block`,
          line,
        ),
        "",
      ].join("\n"),
    );

    replaceIn(
      root,
      "src/Queue.ts",
      TAKE,
      `/**\n * Reads the value at the front.\n *\n * @stability stable\n * @category getters\n */\n${TAKE}`,
    );
    const pruned = gate("--ci");
    expect(pruned.code).toBe(1);
    expect(pruned.stdout).toBe(
      [
        ...failed(
          3,
          "src/Extra.ts:1  Extra.ts  no module block",
          `src/Runs.ts:${lineOf(root, "src/Runs.ts", "export class Builds")}  Builds  no doc block`,
          line,
        ),
        `pruned 1 entry from ${API_DOCS_LEDGER_FILENAME} — the declaration has no finding any more:`,
        "  src/Queue.ts  take",
        "",
      ].join("\n"),
    );
    expect(entries(root).map(({ block, name }) => `${block} ${name}`)).not.toContain("export take");
    expect(entries(root)).toHaveLength(18);
  });

  it("records a member under its own kind, keeps it excused while its findings change, and takes a renamed one as new", () => {
    gate("--accept-api-docs", "--reason", "baseline");
    expect(entries(root).filter(({ block }) => block === "member")).toHaveLength(10);
    expect(entries(root).find(({ name }) => name === "Run.url")).toEqual({
      block: "member",
      file: "src/Runs.ts",
      name: "Run.url",
      reason: "baseline",
      scope: ".",
    });

    replaceIn(
      root,
      "src/Runs.ts",
      "   * @category links\n",
      "   * @category web\n   * @deprecated\n",
    );
    expect(gate("--ci").stdout).toBe(
      "api docs ledger: PASS — scope ., 19 recorded declaration(s), none new.\n",
    );

    replaceIn(root, "src/Runs.ts", "  readonly url: string;\n", "  readonly link: string;\n");
    const renamed = gate("--ci");
    expect(renamed.code).toBe(1);
    expect(renamed.stdout).toBe(
      [
        ...failed(
          1,
          "src/Runs.ts:27  Run.link  the description is empty",
          "src/Runs.ts:27  Run.link  @category is forbidden",
          "src/Runs.ts:27  Run.link  @category comes before @deprecated",
        ),
        `pruned 1 entry from ${API_DOCS_LEDGER_FILENAME} — the declaration has no finding any more:`,
        "  src/Runs.ts  Run.url",
        "",
      ].join("\n"),
    );
  });
});
