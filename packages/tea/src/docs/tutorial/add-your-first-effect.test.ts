/**
 * The second tutorial is followed in CI (#551).
 * `docs/tutorial/add-your-first-effect.md` continues the first lesson's
 * project. Each test gets a copy of the reader's folder. Omissions after the
 * first effect can start from that checked run, with its file still open.
 */

import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTea, FENCE, follow, type Printed } from "./follow";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const firstLesson = join(repo, "docs/tutorial/build-your-first-machine.md");
const page = join(repo, "docs/tutorial/add-your-first-effect.md");

const RUN = "node --experimental-strip-types effects.ts";

/** What the page must say the program prints once the first effect is in. */
const ONE_EFFECT = `start -> downloading
fetch_file_ok -> done
start -> downloading
fetch_file_err -> failed
{ _tag: 'failed', reason: 'not_found' }
`;

/** What it must say the finished program prints: two effects, then the failure. */
const TWO_EFFECTS = `start -> downloading
fetch_file_ok -> saving
save_file_ok -> done
start -> downloading
fetch_file_err -> failed
{ _tag: 'failed', reason: 'not_found' }
`;

const markdown = await readFile(page, "utf8");
const blocks = [...markdown.matchAll(FENCE)];
const firstOutput = blocks.find(
  ([, lang, body]) => lang === "text" && body === ONE_EFFECT,
);
assert(firstOutput, "the page never states what the first effect prints");
const resumeAt = firstOutput.index + firstOutput[0].length;

/** Every block of the page that puts code in the reader's file, in page order. */
const steps = blocks
  .filter(([, lang]) => lang === "ts" || lang === "diff")
  .map(({ 0: block, index: at }, index) => ({
    block,
    at,
    name: `step ${index + 1} (${block.split("\n")[1]?.trim()})`,
  }));

describe(
  "docs/tutorial/add-your-first-effect.md, followed after the first lesson",
  { timeout: 120_000 },
  () => {
    let cache: string;
    let tea: string;
    let work: string;
    let finished: string;
    let copies = 0;

    const copy = async (source: string): Promise<string> => {
      const dir = join(work, `reader-${copies++}`);
      await cp(source, dir, { recursive: true, verbatimSymlinks: true });
      return dir;
    };

    /** Follow the page; a stated output that is not what ran printed rejects. */
    const lesson = async (
      text: string,
      cwd: string,
      after?: Printed,
    ): Promise<Printed[]> => {
      const stated = await follow(text, cwd, tea, after);
      for (const run of stated)
        if (run.printed !== run.pageSays)
          throw new Error(
            `\`${run.command}\` printed:\n${run.printed}\nthe page says:\n${run.pageSays}`,
          );
      return stated.filter((run) => run.command === RUN);
    };

    beforeAll(async () => {
      // Built INSIDE the repo so the bundle's and the declarations' own imports
      // resolve from the repo's `node_modules`; the reader's folder links to it.
      cache = join(
        repo,
        "node_modules/.cache/tea-first-effect",
        String(process.pid),
      );
      tea = join(cache, "tea");
      await mkdir(tea, { recursive: true });
      await buildTea(tea);

      work = await mkdtemp(join(tmpdir(), "tea-first-effect-"));
      finished = join(work, "first-lesson");
      await mkdir(finished);
      await follow(await readFile(firstLesson, "utf8"), finished, tea);
    }, 240_000);

    afterAll(async () => {
      await rm(work, { recursive: true, force: true });
      await rm(cache, { recursive: true, force: true });
    });

    it("runs two effects in order, handles the failure, and prints what the page says", async () => {
      const cwd = await copy(finished);

      const ran = await lesson(markdown, cwd);
      expect(ran.map((run) => run.printed)).toEqual([ONE_EFFECT, TWO_EFFECTS]);
      expect(await readFile(join(cwd, "copy.json"), "utf8")).toBe(
        await readFile(join(cwd, "package.json"), "utf8"),
      );
    });

    it("finds the steps it takes off the page one at a time", () => {
      expect(steps.length).toBeGreaterThan(0);
    });

    // Only later omissions need this run. Concurrent tests share the promise
    // and each takes a private copy of the folder after the run succeeds.
    const runFirstEffect = async () => {
      const folder = await copy(finished);
      const [after] = await lesson(markdown.slice(0, resumeAt), folder);
      assert(
        after?.printed === ONE_EFFECT,
        "the first effect did not run as shown",
      );
      return { folder, after };
    };
    let checked: ReturnType<typeof runFirstEffect> | undefined;
    const firstEffect = () => {
      checked ??= runFirstEffect();
      return checked;
    };

    it.concurrent.each(
      steps,
    )("does not get there once $name is taken off the page", async ({
      block,
      at,
    }) => {
      const { folder, after } =
        at < resumeAt
          ? { folder: finished, after: undefined }
          : await firstEffect();
      const from = after ? resumeAt : 0;
      expect(markdown.slice(from)).toContain(block);
      const without =
        markdown.slice(from, at) + markdown.slice(at + block.length);
      // A broken copy or a diff applied to the wrong file must fail the test.
      await expect(lesson(without, await copy(folder), after)).rejects.toThrow(
        /error TS\d+:|the page says:/,
      );
    });
  },
);
