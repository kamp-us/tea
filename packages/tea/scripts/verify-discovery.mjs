// Follow every recommendation from an installed copy of the package, the way a
// reader does: the row in docs/README.md, its import, its links, and the program
// it says runs. Reads only what the tarball ships. `verify-optional-peer-install.mjs`
// calls it last, with the clean consumer it has already installed tea into.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TSC = [
  "--noEmit",
  "--strict",
  "--target",
  "ES2022",
  "--lib",
  "ES2022,DOM,DOM.Iterable",
  "--module",
  "NodeNext",
  "--moduleResolution",
  "NodeNext",
  "--verbatimModuleSyntax",
  "--skipLibCheck",
];

// A how-to page is held to what its program does, not to all it prints, so a
// page can gain a log line (ADR 0007). These run after the page's own steps. A
// reference example is held to its `// Prints:` lines exactly.
export const PAGE_CHECKS = {
  "docs/how-to/turn-a-lifecycle-into-a-machine.md": `
check.deepEqual(decided._tag === "Err" && decided.error.acceptedTypes, []);`,
  // Its commands run in processes of their own, in verifyRestart below.
  "docs/how-to/restart-a-node-run.md": `
check.equal(existsSync(dir), false, "the program acted with no command");`,
  "docs/how-to/find-a-lost-draft.md": `
const lost = /editing\\.removed_remotely lost "Dear all"/;
check.match(firstLoss(recorded, whole), lost);
check.match(firstLoss(recorded, windowed), lost);
check.doesNotMatch(firstLoss(recorded, guessed), lost);
check.equal(draftOf(editor.actual), "Dear all");
check.equal(viewer.actual._tag, "closed");`,
  "docs/how-to/preview-an-edit.md": `
check.deepEqual(acceptedTypes(doc, opened), acceptsOf(doc, "viewing"));
check.equal(decide(opened, edit).allowed, true);
check.equal(current._tag, "closed");
check.equal(decide(current, edit).allowed, false);
check.match(outcomeOf(kept, edit), /^refused/);
check.match(outcomeOf(kept, removal), /^unchanged/);
check.match(outcomeOf(kept, stale), /^dropped/);
check.equal(again.state._tag === "editing" && again.state.draft, "Dear all");`,
  "docs/how-to/ignore-a-late-answer.md": `
check.deepEqual([broken, fixed, manual].map((s) => s.results[0]), ["result 1", "result 3", "result 3"]);
check.equal(matchesIdentity(definedSearch.identity, latestState, oldReply), false);
check.equal(matchesIdentity(definedSearch.identity, latestState, newReply), true);`,
};
export const CHECKED = "every page check passed";
export const withCheck = (code, check) =>
  `import check from "node:assert/strict";\n${code}\n${check}\nconsole.log("${CHECKED}");\n`;

// make-durable.md, steps 1 to 4, is the restart a reader can follow in Node.
// The page's own flow is held to its shape: B resumes what A stopped at. Then
// its machine and store run on a second file with the inputs below, the process
// is killed mid-download, and the next process loads that exact checkpoint.
const RESTART_PAGE = "docs/how-to/make-durable.md";
const BEFORE_KILL = `
check.notEqual(resumed._tag as string, "idle");
check.deepEqual(resumed, a.getState());
check.equal(takenOver, true);
const own = await run(downloader, {
  store: fileStore(process.env.RESTART_FILE ?? "", parse, { fenced: true }),
  onError,
}).ready;
await own.dispatch({ _tag: "start", total: 3 });
await own.dispatch({ _tag: "chunk", size: 1 });
process.kill(process.pid, "SIGKILL");`;
const AFTER_RESTART = `
import { fileStore } from "@kampus/tea/node";
import { run } from "@kampus/tea/promise";
const again = await run(downloader, {
  store: fileStore(process.env.RESTART_FILE ?? "", parse, { fenced: true }),
  onError: (error) => { throw error; },
}).ready;
check.deepEqual(again.getState(), { _tag: "downloading", received: 1, total: 3 });
await again.dispatch({ _tag: "chunk", size: 2 });
check.deepEqual(again.getState(), { _tag: "done", total: 3 });
await again.stop();`;

/** Follow restart-a-node-run.md: its own commands, on its own program (shape only, ADR 0007). */
function verifyRestart(project, page, { exec, tsc, write, env }) {
  const program = pageProgram(page, 3);
  write("restart.ts", program);
  const lines = [...page.matchAll(/^```sh\n([\s\S]*?)^```/gm)].flatMap(
    (block) => block[1].trimEnd().split("\n"),
  );
  const command = (pattern) => {
    const line = lines.find((text) => pattern.test(text));
    assert.ok(line, `the guide has no command matching ${pattern}`);
    return line;
  };
  command(/RUN_DIR=.*mktemp -d/);
  const runDir = mkdtempSync(join(project, "restart-"));
  const sh = (line) =>
    spawnSync("sh", ["-c", line], {
      cwd: project,
      encoding: "utf8",
      env: { ...env, RUN_DIR: runDir },
    });
  const tally = (name) => {
    const file = join(runDir, name);
    return readFileSync(file, "utf8").trimEnd().split("\n");
  };
  const counts = () =>
    ["handler-calls", "listener-starts", "receiver-writes"].map(
      (name) => tally(name).length,
    );
  const journal = () =>
    readdirSync(join(runDir, "journal")).map((name) =>
      readFileSync(join(runDir, "journal", name), "utf8"),
    );
  const started = sh(command(/restart\.ts start$/));
  assert.notEqual(started.status, 0, "the first process did not die");
  const before = counts();
  const logged = journal();
  const looked = sh(command(/restart\.ts inspect$/));
  assert.equal(looked.status, 0, looked.stderr);
  assert.deepEqual(journal(), logged, "inspecting changed the journal");
  assert.deepEqual(counts(), before, "inspecting started something");
  const woken = sh(command(/restart\.ts wake$/));
  assert.equal(woken.status, 0, woken.stderr);
  const [handlers, listeners] = counts();
  assert.ok(handlers > before[0] && listeners > before[1], "the wake was idle");
  const writes = tally("receiver-writes");
  assert.deepEqual([...new Set(writes)], writes, "a request was written twice");
  assert.equal(sh(command(/^rm .*RUN_DIR/)).status, 0);
  assert.equal(existsSync(runDir), false, "the guide leaves its run behind");

  // The mistake the guide shows, and an editor's view of the import.
  const [, removed, added] = page.match(/^```diff\n-(.+)\n\+(.+)\n```/m);
  assert.ok(program.includes(`\n${removed}\n    interpret`));
  write(
    "restart-mistake.ts",
    program.replace(`\n${removed}\n    interpret`, `\n${added}\n    interpret`),
  );
  const refused = tsc("restart-mistake.ts");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /TS2322: Type 'Journal' is not assignable/);
  // The guide's own compiler options check every declaration, and `./node`'s name
  // `ws`, so its install line has to bring the types.
  assert.match(page, /^npm install --save-dev .*@types\/ws/m);
  const options = page.match(/```json\n([\s\S]*?)```/)[1];
  const config = JSON.parse(options);
  write(
    "tsconfig.json",
    JSON.stringify({ ...config, include: ["restart.ts"] }),
  );
  const strict = exec("node_modules/typescript/bin/tsc");
  rmSync(join(project, "tsconfig.json"));
  assert.equal(strict.status, 0, strict.stdout);
  assertExperimental(project, "restart.ts", program, "fileJournal");
}

/** The outcomes a page shows, compiler errors aside, that `stdout` lacks. It may hold more. */
export function unprinted(page, stdout) {
  const printed = new Set(stdout.split("\n"));
  return [...page.matchAll(/^```text\n([\s\S]*?)^```/gm)]
    .flatMap((block) => block[1].trimEnd().split("\n"))
    .filter((line) => !/ error TS\d+: /.test(line) && !printed.has(line));
}

/** Follow the two shared-document guides' own commands (shape only, ADR 0007). */
function verifySharedDocument(project, read, { env, tsc, write }) {
  const sh = (line) =>
    spawnSync("sh", ["-c", line], { cwd: project, encoding: "utf8", env });
  const pages = {
    "draft.ts": "find-a-lost-draft",
    "preview.ts": "preview-an-edit",
  };
  for (const [file, name] of Object.entries(pages)) {
    const page = read(`docs/how-to/${name}.md`);
    write(file, pageProgram(page, 4));
    const commands = [...page.matchAll(/^```sh\n([\s\S]*?)^```/gm)]
      .map((block) => block[1])
      .find((text) => text.includes("npx tsc"));
    assert.ok(commands, `${name} shows no command that checks its program`);
    const ran = sh(`set -e\n${commands}`);
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.deepEqual(unprinted(page, ran.stdout), [], name);
  }

  // The mistake the guide shows, its correction, and the editor's answers.
  const page = read("docs/how-to/preview-an-edit.md");
  const program = pageProgram(page, 4);
  const [, removed, added] = page.match(/^```diff\n-(.+)\n\+(.+)\n```/m);
  assert.ok(program.includes(removed));
  write("preview.ts", program.replace(removed, added));
  const refused = tsc("preview.ts");
  assert.notEqual(refused.status, 0);
  for (const text of [refused.stdout, page])
    assert.match(text, /error TS2345: .*call acceptsOf\(machine, stateType\)/);
  write(
    "preview.ts",
    program.replace(removed, added.replace("acceptedTypes", "acceptsOf")),
  );
  const corrected = tsc("preview.ts");
  assert.equal(corrected.status, 0, corrected.stdout);
  for (const [call, answers] of [
    ["acceptedTypes(doc", /state: Doc\)/],
    ["acceptsOf(doc", /stateType: string\)/],
    ["msgKeysOf(doc", /across all of its\s+states/],
  ]) {
    const name = call.split("(")[0];
    const editor = editorView(project, "preview.ts", program, name, call);
    assert.ok(editor.completions.includes(name), `no ${name} completion`);
    assert.match(editor.hover, answers);
  }
}

/** Hover and completion both offer `name` and say it is experimental. */
function assertExperimental(project, file, text, name) {
  const editor = editorView(project, file, text, name);
  assert.ok(editor.completions.includes(name), `no ${name} completion`);
  for (const [where, tags] of Object.entries(editor.tags))
    assert.ok(
      tags.includes("experimental"),
      `${where} hides the tier of ${name}: ${tags}`,
    );
}

const slug = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, "")
    .replace(/ /g, "-");

/** The text of an anchor's section, or `undefined` when the page has no such anchor. */
function sectionAt(text, anchor) {
  const id = `<a id="${anchor}"></a>`;
  if (text.includes(id)) return text.split(id)[1].split('<a id="')[0];
  return [...text.matchAll(/^#{1,6} (.+)$/gm)].some(
    (m) => slug(m[1]) === anchor,
  )
    ? text
    : undefined;
}

/**
 * The program a how-to page shows from its top through numbered step `steps`:
 * those sections' `ts` blocks, in order. A step the page has lost is an error.
 */
export function pageProgram(text, steps) {
  const [top, ...sections] = text.split(/^(?=## )/m);
  const named = Array.from({ length: steps }, (_, i) => {
    const section = sections.find((s) => s.startsWith(`## ${i + 1}. `));
    assert.ok(section, `the page has no step ${i + 1}`);
    return section;
  });
  return [top, ...named]
    .flatMap((s) => [...s.matchAll(/^```ts\n([\s\S]*?)^```/gm)])
    .map((block) => block[1])
    .join("\n");
}

export function verifyDiscovery(project) {
  const installed = join(project, "node_modules/@kampus/tea");
  const read = (path) => readFileSync(join(installed, path), "utf8");
  const write = (name, text) => writeFileSync(join(project, name), text);
  const env = {
    ...process.env,
    DOWNLOAD_FILE: join(project, "page-download.json"),
    RESTART_FILE: join(project, "restart-download.json"),
  };
  const exec = (...args) =>
    spawnSync(process.execPath, args, { cwd: project, encoding: "utf8", env });
  const runTs = (name) => exec("--experimental-strip-types", name);
  const tsc = (...files) =>
    exec("node_modules/typescript/bin/tsc", ...TSC, ...files);

  const rows = [
    ...read("docs/README.md").matchAll(
      /^\| <a id="([^"]+)"><\/a>(.+?) \| (.+?) \| `(import .+?;)` \| (.+?) \| (.+) \|$/gm,
    ),
  ].map(([, id, when, use, statement, tier, answer]) => ({
    id,
    when,
    use,
    statement,
    tier,
    answer,
  }));
  assert.ok(rows.length >= 14, `only ${rows.length} recommendations found`);

  const agents = read("AGENTS.md").split("\n");
  const programs = new Map();
  for (const { id, when, use, tier, answer } of rows) {
    const agentRow = agents.find((line) =>
      line.startsWith(`| ${when} | ${use} | `),
    );
    assert.ok(agentRow?.includes(` | ${tier} | `), `${id}: the indexes differ`);
    for (const [, label, target, anchor, steps] of answer.matchAll(
      /\[([^\]]+)\]\(\.\/([^)#]+)(?:#([^)]+))?\)(?: \(steps 1–(\d+)\))?/g,
    )) {
      const page = `docs/${target}`;
      assert.ok(existsSync(join(installed, page)), `${id}: no ${page}`);
      const text = anchor ? sectionAt(read(page), anchor) : read(page);
      assert.ok(text !== undefined, `${id}: no ${page}#${anchor}`);
      if (!label.endsWith("run")) continue;
      if (page.startsWith("docs/reference/")) {
        const code = text.match(
          /Complete example:\n\n```ts\n([\s\S]*?)```/,
        )?.[1];
        assert.ok(code, `${id}: ${page}#${anchor} prints no complete example`);
        const printed = code.split("// Prints:\n")[1];
        assert.ok(printed, `${id}: the example documents no result`);
        programs.set(anchor, [code, printed.replace(/^\/\/ /gm, "")]);
      } else {
        const probe = PAGE_CHECKS[page];
        assert.ok(probe, `${id}: ${page} has no check in PAGE_CHECKS`);
        assert.ok(steps, `${id}: ${page} runs, but the index names no steps`);
        const code = pageProgram(read(page), Number(steps));
        programs.set(target.replace(/\W+/g, "-"), [withCheck(code, probe)]);
      }
    }
  }

  rows.forEach(({ statement }, i) => {
    write(`import-${i}.ts`, `${statement}\n`);
  });
  // A deliberate type error belongs in the negative case below, never in a
  // program a reader copies.
  for (const [name, [code]] of programs)
    assert.doesNotMatch(code, /@ts-(expect-error|ignore|nocheck)/, name);
  for (const [name, [code]] of programs) write(`run-${name}.ts`, code);
  const restart = read(RESTART_PAGE);
  write("restart-1.ts", withCheck(pageProgram(restart, 4), BEFORE_KILL));
  write("restart-2.ts", withCheck(pageProgram(restart, 1), AFTER_RESTART));
  const checked = tsc(
    "restart-1.ts",
    "restart-2.ts",
    ...rows.map((_, i) => `import-${i}.ts`),
    ...[...programs.keys()].map((name) => `run-${name}.ts`),
  );
  assert.equal(checked.status, 0, checked.stdout);
  for (const [name, [, printed]] of programs) {
    const ran = runTs(`run-${name}.ts`);
    assert.equal(ran.status, 0, `${name}: ${ran.stderr}`);
    if (printed === undefined) assert.ok(ran.stdout.includes(CHECKED), name);
    else assert.equal(ran.stdout, printed, `${name} printed something else`);
  }
  for (const file of [env.DOWNLOAD_FILE, env.RESTART_FILE])
    rmSync(file, { force: true });
  const killed = runTs("restart-1.ts");
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  const restarted = runTs("restart-2.ts");
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.ok(restarted.stdout.includes(CHECKED), "the restart did not finish");

  // The mistake the rowStore example warns about, and an editor's view of it.
  const [rowStore] = programs.get("rowStore");
  write("mistake.ts", rowStore.replace("  fenced: true,\n", ""));
  const refused = tsc("mistake.ts");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /Property 'fenced' is missing in type/);
  assertExperimental(project, "run-rowStore.ts", rowStore, "rowStore");
  verifyRestart(project, read("docs/how-to/restart-a-node-run.md"), {
    exec,
    tsc,
    write,
    env,
  });
  verifySharedDocument(project, read, { env, tsc, write });

  console.log(
    `verify-discovery: ${rows.length} recommendations resolve, ${programs.size} programs do what they document, a killed Node run restarts from its file and from its log, rowStore and fileJournal read experimental in the editor, the shared-document guides print what they show`,
  );
}

/** What TypeScript's language service offers for `name` where `text` first has `place`. */
function editorView(project, file, text, name, place = `${name} }`) {
  const ts = createRequire(pathToFileURL(join(project, "x.js")))("typescript");
  const path = join(project, file);
  // The same place, with the name not yet typed.
  const edited = text.replace(place, place.slice(name.length));
  let current = text;
  const service = ts.createLanguageService({
    getScriptFileNames: () => [path],
    getScriptVersion: () => String(current.length),
    getScriptSnapshot: (name) => {
      const read = name === path ? current : ts.sys.readFile(name);
      return read === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(read);
    },
    getCurrentDirectory: () => project,
    getCompilationSettings: () => ({
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    }),
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  });
  const names = (info) => (info?.tags ?? []).map((tag) => tag.name);
  const at = text.indexOf(place);
  const hover = service.getQuickInfoAtPosition(path, at);
  current = edited;
  const completions = service.getCompletionsAtPosition(path, at, {});
  const details = service.getCompletionEntryDetails(
    path,
    at,
    name,
    {},
    undefined,
    {},
    undefined,
  );
  return {
    completions: (completions?.entries ?? []).map((entry) => entry.name),
    hover: [hover?.displayParts, hover?.documentation]
      .map((parts) => ts.displayPartsToString(parts))
      .join("\n"),
    tags: { hover: names(hover), completion: names(details) },
  };
}
