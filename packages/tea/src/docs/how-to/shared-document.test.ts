/**
 * The programs `find-a-lost-draft.md` and `preview-an-edit.md` print, run from
 * the pages' own text and held to the output they show. `../page-mirrors.ts`
 * ties that text to `examples/`; `scripts/verify-discovery.mjs` runs it from an
 * installed package.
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

const { pageProgram, printedOn } = await import(
  /* @vite-ignore */ join(ROOT, "scripts/verify-discovery.mjs")
);
const read = (name: string) =>
  readFileSync(join(ROOT, `docs/how-to/${name}.md`), "utf8");
let runs = 0;

/** What the page's program prints, with one piece of it changed. */
async function output(name: string, line = "", instead = ""): Promise<string> {
  const program: string = pageProgram(read(name), 4);
  if (line !== "") expect(program.split(line), line).toHaveLength(2);
  const id = `run-${runs++}`;
  writeFileSync(
    join(work, `${id}.ts`),
    program.replace(line, () => instead),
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
  const ran = spawnSync(process.execPath, [join(work, `${id}.mjs`)], {
    encoding: "utf8",
  });
  expect(ran.stderr).toBe("");
  return ran.stdout;
}

describe("the shared-document guides", { timeout: 60_000 }, () => {
  it.each([
    "find-a-lost-draft",
    "preview-an-edit",
  ])("%s prints what it shows", async (name) => {
    expect(await output(name)).toBe(printedOn(read(name)));
  });

  it("reports a fix that keeps the phase but not the exact draft", async () => {
    const printed = await output(
      "find-a-lost-draft",
      '{ ...s, decision: "keep_draft" }',
      '{ ...s, draft: s.draft.trim().toLowerCase(), decision: "keep_draft" }',
    );
    expect(printed).toContain(
      'fixed:    step 2, editing.removed_remotely lost "Dear all"',
    );
  });

  it("shows a viewer who stays open when the fix changes that row too", async () => {
    const printed = await output(
      "find-a-lost-draft",
      "  ...recordedTable,\n",
      "  ...recordedTable,\n  viewing: { removed_remotely: (s) => [s, []] },\n",
    );
    expect(printed).toContain('viewer:   {"_tag":"viewing"');
  });

  it("finds the loss in a short history once it has its own anchor", async () => {
    const printed = await output(
      "find-a-lost-draft",
      "{ ...whole, msgs: shown,",
      "{ ...whole, loaded: windowed.loaded, msgs: shown,",
    );
    expect(printed).toContain(
      "guessed:  step 1, editing.removed_remotely lost",
    );
  });

  it("allows the delivery only while the document is still there", async () => {
    const printed = await output(
      "preview-an-edit",
      'current = decide(current, { _tag: "removed_remotely", id: "notes" }).state;',
      'current = decide(current, { _tag: "removed_remotely", id: "other" }).state;',
    );
    expect(printed).toContain('delivered:  {"allowed":true');
  });

  it("cannot call a removal stale without the machine's identity", async () => {
    const printed = await output(
      "preview-an-edit",
      '(m._tag === "removed_remotely" ? m.id : undefined)',
      "undefined",
    );
    expect(printed).toContain("stale:      unchanged, its cell chose that");
  });
});
