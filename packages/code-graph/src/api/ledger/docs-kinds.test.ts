import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DocsRun,
  KIT_MAP,
  KIT_REPORT,
  KIT_SHAPE,
  kitPackage,
  removePackage,
  runDocsCli,
} from "../docs/docs-package.fixture.js";
import { API_DOCS_LEDGER_FILENAME } from "./docs.js";
import { entries, FAILED_TAIL, ledgerText, replaceIn } from "./docs-ledger.fixture.js";

// The doc gate over every block kind (SPEC §13.11), on the kit package: a module file, a barrel
// line and a member are entries like a declaration, keyed by their own kind.
let root: string;
beforeEach(() => {
  root = kitPackage();
});
afterEach(() => removePackage(root));

const gate = (...flags: string[]): DocsRun =>
  runDocsCli([root, "--api", KIT_MAP, "--api-docs", KIT_SHAPE, ...flags]);
const check = (): DocsRun => gate("--ci");
const accept = (reason: string): DocsRun => gate("--accept-api-docs", "--reason", reason);

const FINDING_LINES = KIT_REPORT.trimEnd().split("\n").slice(0, -1);
const MODULE_BLOCK = "/**\n * Holds values in order.\n *\n * @stability stable\n */\n";

describe(
  "code-graph --api-docs --ci on module files and barrel lines",
  { timeout: 240_000 },
  () => {
    it("fails on each kind by name, accepts them under their kind, prunes a fixed module, and fails on a new barrel line", () => {
      const first = check();
      expect(first.code).toBe(1);
      expect(first.stdout).toBe(
        [
          `API DOCS LEDGER FAILED — 19 declaration(s) in scope . not in ${API_DOCS_LEDGER_FILENAME}:`,
          ...FINDING_LINES.map((line) => `  ${line}`),
          FAILED_TAIL,
          "",
        ].join("\n"),
      );

      const baseline = accept("baseline");
      expect(baseline.code).toBe(0);
      expect(baseline.stdout).toBe(
        [
          `accepted 19 declaration(s) of scope . into ${API_DOCS_LEDGER_FILENAME}, reason "baseline":`,
          "  src/Cache.ts  Cache.ts",
          "  src/Cache.ts  Cache.entries",
          "  src/Clock.ts  Clock.read",
          "  src/Codec.ts  Codec.ts",
          "  src/Codec.ts  Codec.encode",
          "  src/Codec.ts  Codec.decode",
          "  src/Queue.ts  Queue.ts",
          "  src/Queue.ts  Queue.items",
          "  src/Queue.ts  take",
          "  src/Retry.ts  Policy.times",
          "  src/Retry.ts  Policy.wait",
          "  src/Runs.ts  Run.url",
          "  src/Trace.ts  Trace.ts",
          "  src/Trace.ts  Span.name",
          "  src/Trace.ts  Span.from",
          "  src/extras/index.ts  STARTED",
          "  src/index.ts  Queue",
          "  src/index.ts  Retry",
          "  src/testing/fakes.ts  fakeCache",
          "",
        ].join("\n"),
      );
      // Sorted by scope, block, file, then name.
      expect(entries(root).map(({ block, file, name }) => `${block} ${file} ${name}`)).toEqual([
        "barrel src/index.ts Queue",
        "barrel src/index.ts Retry",
        "export src/Queue.ts take",
        "export src/extras/index.ts STARTED",
        "export src/testing/fakes.ts fakeCache",
        "member src/Cache.ts Cache.entries",
        "member src/Clock.ts Clock.read",
        "member src/Codec.ts Codec.decode",
        "member src/Codec.ts Codec.encode",
        "member src/Queue.ts Queue.items",
        "member src/Retry.ts Policy.times",
        "member src/Retry.ts Policy.wait",
        "member src/Runs.ts Run.url",
        "member src/Trace.ts Span.from",
        "member src/Trace.ts Span.name",
        "module src/Cache.ts Cache.ts",
        "module src/Codec.ts Codec.ts",
        "module src/Queue.ts Queue.ts",
        "module src/Trace.ts Trace.ts",
      ]);
      const passed = check();
      expect(passed.stdout).toBe(
        "api docs ledger: PASS — scope ., 19 recorded declaration(s), none new.\n",
      );
      expect(passed.code).toBe(0);

      replaceIn(
        root,
        "src/Queue.ts",
        'import { pad } from "./internal/pad";',
        `${MODULE_BLOCK}import { pad } from "./internal/pad";`,
      );
      const pruned = check();
      expect(pruned.code).toBe(0);
      expect(pruned.stdout).toBe(
        [
          "api docs ledger: PASS — scope ., 18 recorded declaration(s), none new.",
          `pruned 1 entry from ${API_DOCS_LEDGER_FILENAME} — the declaration has no finding any more:`,
          "  src/Queue.ts  Queue.ts",
          "",
        ].join("\n"),
      );

      fs.writeFileSync(path.join(root, "src/Extra.ts"), `${MODULE_BLOCK}export {};\n`);
      const at = fs.readFileSync(path.join(root, "src/index.ts"), "utf8").split("\n").length;
      fs.appendFileSync(path.join(root, "src/index.ts"), 'export * as Extra from "./Extra";\n');
      const settled = ledgerText(root);
      const added = check();
      expect(added.code).toBe(1);
      expect(added.stdout).toBe(
        [
          `API DOCS LEDGER FAILED — 2 declaration(s) in scope . not in ${API_DOCS_LEDGER_FILENAME}:`,
          "  src/Extra.ts:1  Extra.ts  no module block",
          `  src/index.ts:${at}  Extra  no doc block`,
          FAILED_TAIL,
          "",
        ].join("\n"),
      );
      expect(ledgerText(root)).toBe(settled);
    });

    it("keeps an excused module file excused while its findings change", () => {
      accept("baseline");
      replaceIn(
        root,
        "src/Trace.ts",
        " * @stability stable\n * @category tracing\n",
        " * @since 1.0.0\n",
      );
      const run = check();
      expect(run.stdout).toBe(
        "api docs ledger: PASS — scope ., 19 recorded declaration(s), none new.\n",
      );
      expect(gate().stdout).toContain("src/Trace.ts:3  Trace.ts  missing @stability\n");
    });

    it("takes a renamed barrel line as a new declaration, and leaves the module behind it as it was", () => {
      accept("baseline");
      replaceIn(root, "src/index.ts", "export * as Retry from", "export * as Again from");
      const run = check();
      expect(run.code).toBe(1);
      expect(run.stdout).toBe(
        [
          `API DOCS LEDGER FAILED — 1 declaration(s) in scope . not in ${API_DOCS_LEDGER_FILENAME}:`,
          "  src/index.ts:29  Again  missing @stability",
          "  src/index.ts:29  Again  @category is forbidden",
          FAILED_TAIL,
          `pruned 1 entry from ${API_DOCS_LEDGER_FILENAME} — the declaration has no finding any more:`,
          "  src/index.ts  Retry",
          "",
        ].join("\n"),
      );
      expect(entries(root)).toHaveLength(18);
    });
  },
);
