// Follow every recommendation from an installed copy of the package, the way a
// reader does: the row in docs/README.md, its import, its links, and the program
// it says runs. Reads only what the tarball ships. `verify-optional-peer-install.mjs`
// calls it last, with the clean consumer it has already installed tea into.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

// A how-to page states its results in prose or comments, so each page's check
// is written here. A reference example ends in its own `// Prints:` lines.
const PAGE_CHECKS = {
  "docs/how-to/turn-a-lifecycle-into-a-machine.md": [
    "console.log(decided._tag, JSON.stringify(decided._tag === 'Err' && decided.error.acceptedTypes));",
    "Err []\n",
  ],
  "docs/how-to/ignore-a-late-answer.md": [
    `console.log(JSON.stringify([broken, fixed, manual].map((s) => s.results[0])));
console.log([oldReply, newReply].map((m) => matchesIdentity(definedSearch.identity, latestState, m)).join());`,
    '["result 1","result 3","result 3"]\nfalse,true\n',
  ],
};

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
 * The program a how-to page shows in its numbered sections 1 to `steps`: their
 * `ts` blocks, in order. A step the page has lost is an error.
 */
export function pageProgram(text, steps) {
  const sections = text.split(/^(?=## )/m);
  return Array.from({ length: steps }, (_, i) => {
    const section = sections.find((s) => s.startsWith(`## ${i + 1}. `));
    assert.ok(section, `the page has no step ${i + 1}`);
    return [...section.matchAll(/^```ts\n([\s\S]*?)^```/gm)]
      .map((block) => block[1])
      .join("\n");
  }).join("\n");
}

export function verifyDiscovery(project) {
  const installed = join(project, "node_modules/@kampus/tea");
  const read = (path) => readFileSync(join(installed, path), "utf8");
  const write = (name, text) => writeFileSync(join(project, name), text);
  const exec = (...args) =>
    spawnSync(process.execPath, args, { cwd: project, encoding: "utf8" });
  const tsc = (...files) =>
    exec("node_modules/typescript/bin/tsc", ...TSC, ...files);

  const rows = [
    ...read("docs/README.md").matchAll(
      /^\| <a id="([^"]+)"><\/a>(.+?) \| `(import .+?;)` \| (.+?) \| (.+) \|$/gm,
    ),
  ].map(([, id, when, statement, tier, answer]) => ({
    id,
    when,
    statement,
    tier,
    answer,
  }));
  assert.ok(rows.length >= 14, `only ${rows.length} recommendations found`);

  const agents = read("AGENTS.md").split("\n");
  const programs = new Map();
  for (const { id, when, tier, answer } of rows) {
    const agentRow = agents.find((line) => line.startsWith(`| ${when} | `));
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
        const [probe, printed] = PAGE_CHECKS[page] ?? [];
        assert.ok(probe, `${id}: ${page} has no check in PAGE_CHECKS`);
        assert.ok(steps, `${id}: ${page} runs, but the index names no steps`);
        const code = pageProgram(read(page), Number(steps));
        programs.set(target.replace(/\W+/g, "-"), [
          `${code}\n${probe}\n`,
          printed,
        ]);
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
  const checked = tsc(
    ...rows.map((_, i) => `import-${i}.ts`),
    ...[...programs.keys()].map((name) => `run-${name}.ts`),
  );
  assert.equal(checked.status, 0, checked.stdout);
  for (const [name, [, printed]] of programs) {
    const ran = exec("--experimental-strip-types", `run-${name}.ts`);
    assert.equal(ran.status, 0, `${name}: ${ran.stderr}`);
    assert.equal(ran.stdout, printed, `${name} printed something else`);
  }

  // The mistake the rowStore example warns about, and an editor's view of it.
  const [rowStore] = programs.get("rowStore");
  write("mistake.ts", rowStore.replace("  fenced: true,\n", ""));
  const refused = tsc("mistake.ts");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /Property 'fenced' is missing in type/);
  const editor = editorView(project, "run-rowStore.ts", rowStore);
  assert.ok(editor.completions.includes("rowStore"), "no rowStore completion");
  for (const [where, tags] of Object.entries(editor.tags))
    assert.ok(
      tags.includes("experimental"),
      `${where} hides the tier: ${tags}`,
    );

  console.log(
    `verify-discovery: ${rows.length} recommendations resolve, ${programs.size} programs print what they document, rowStore reads experimental in the editor`,
  );
}

/** What TypeScript's language service offers for `rowStore`: completion, its details, hover. */
function editorView(project, file, text) {
  const ts = createRequire(pathToFileURL(join(project, "x.js")))("typescript");
  const path = join(project, file);
  // The import's own braces, with the name not yet typed.
  const edited = text.replace("type RowPort, rowStore }", "type RowPort,  }");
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
  const hover = service.getQuickInfoAtPosition(
    path,
    text.indexOf("rowStore }"),
  );
  current = edited;
  const at = edited.indexOf("type RowPort, ") + "type RowPort, ".length;
  const completions = service.getCompletionsAtPosition(path, at, {});
  const details = service.getCompletionEntryDetails(
    path,
    at,
    "rowStore",
    {},
    undefined,
    {},
    undefined,
  );
  return {
    completions: (completions?.entries ?? []).map((entry) => entry.name),
    tags: { hover: names(hover), completion: names(details) },
  };
}
