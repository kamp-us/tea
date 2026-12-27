/**
 * The programs `find-a-lost-draft.md` and `preview-an-edit.md` show, run from
 * the pages' own text with the checks `scripts/verify-discovery.mjs` runs on
 * them from an installed package. Those checks hold the decisions and the draft,
 * not all that is printed (ADR 0007). Here each is shown to fail when it should.
 */

import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const work = realpathSync(mkdtempSync(join(tmpdir(), "tea-shared-document-")));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const { CHECKED, PAGE_CHECKS, pageProgram, unprinted, withCheck } =
  await import(/* @vite-ignore */ join(ROOT, "scripts/verify-discovery.mjs"));
const LOST = "docs/how-to/find-a-lost-draft.md";
const PREVIEW = "docs/how-to/preview-an-edit.md";
const read = (page: string) => readFileSync(join(ROOT, page), "utf8");
let runs = 0;

/** Run the page's program and its checks, with one piece of the program changed. */
async function follow(page: string, line: string, instead: string) {
  const program: string = pageProgram(read(page), 4);
  expect(program.split(line), line).toHaveLength(2);
  const id = `run-${runs++}`;
  writeFileSync(
    join(work, `${id}.ts`),
    withCheck(
      program.replace(line, () => instead),
      PAGE_CHECKS[page],
    ),
  );
  await build({
    configFile: join(ROOT, "vitest.config.ts"),
    logLevel: "error",
    ssr: { noExternal: true },
    build: {
      ssr: join(work, `${id}.ts`),
      outDir: work,
      emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: `${id}.mjs` } },
    },
  });
  return spawnSync(process.execPath, [join(work, `${id}.mjs`)], {
    encoding: "utf8",
  });
}

describe("the shared-document guides", { timeout: 60_000 }, () => {
  it.each([
    { page: LOST, line: "const draftOf =" },
    { page: PREVIEW, line: "const outcomeOf =" },
  ])("$page may print a line the page does not show", async ({
    page,
    line,
  }) => {
    const ran = await follow(page, line, `console.log("one more");\n${line}`);
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toContain("one more\n");
    expect(ran.stdout).toContain(CHECKED);
    expect(unprinted(read(page), ran.stdout)).toEqual([]);
  });

  it.each([
    {
      wrong: "a fix that loses the draft",
      page: LOST,
      line: '{ ...s, decision: "keep_draft" }',
      instead: '{ ...s, draft: "", decision: "keep_draft" }',
      shown: "editor:",
    },
    {
      wrong: "a fix that keeps a viewer open",
      page: LOST,
      line: "  ...recordedTable,\n",
      instead:
        "  ...recordedTable,\n  viewing: { removed_remotely: (s) => [s, []] },\n",
      shown: "viewer:",
    },
    {
      wrong: "a short history that already has its anchor",
      page: LOST,
      line: "{ ...whole, msgs: shown,",
      instead: "{ ...whole, loaded: windowed.loaded, msgs: shown,",
      shown: "guessed:",
    },
    {
      wrong: "an edit accepted by a closed document",
      page: PREVIEW,
      line: "closed: {},",
      instead: "closed: { edit: (s) => [s, []] },",
      shown: "delivered:",
    },
    {
      wrong: "a stale removal that is not dropped",
      page: PREVIEW,
      line: '(m._tag === "removed_remotely" ? m.id : undefined)',
      instead: "undefined",
      shown: "stale:",
    },
  ])("refuses $wrong", async ({ page, line, instead, shown }) => {
    const ran = await follow(page, line, instead);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("AssertionError");
    expect(ran.stdout).not.toContain(CHECKED);
    const missing: string[] = unprinted(read(page), ran.stdout);
    expect(missing.some((text) => text.startsWith(shown))).toBe(true);
  });
});
