// Post-build guard: `@kampus/tea/node` must import with NO optional peer
// installed. 0.12.0 shipped a static `import WebSocket from "ws"` in
// dist/node/index.js while declaring `ws` an optional peer, so a consumer who
// followed the tutorial's three-package install line got ERR_MODULE_NOT_FOUND
// on the first line of the only tutorial (#113). The repo's own node_modules
// has `ws`, which is exactly why typecheck, lint, tests and CI all stayed
// green: nothing here ever ran the missing case.
//
// So this runs the missing case for real — pack the tarball, install it into a
// throwaway project that declares only the tutorial's dependencies, and import
// the subpath. No mock of a clean install; the clean install itself.
//
// `@opentelemetry/api` is the second optional peer held to the same rule
// (#331): `@kampus/tea/agent` must import without it, and only
// `@kampus/tea/otel` may name it — and once a consumer installs it, that subpath
// must import and hand back `traceAgent`.
//
// `effect` is the third (#321): `.`, `./promise` and `./testing` must import
// without it.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDiscovery } from "./verify-discovery.mjs";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

const fail = (msg) => {
  console.error(`verify-optional-peer-install: ${msg}`);
  process.exit(1);
};

// ── 1. The static-import check, read straight off the built artifact. ────────
const nodeEntryPath = join(pkgDir, "dist/node/index.js");
if (!existsSync(nodeEntryPath))
  fail(`${nodeEntryPath} missing — run \`pnpm build\` first`);
const nodeEntry = readFileSync(nodeEntryPath, "utf8");
if (/^\s*import\s[^;]*?["']ws["']/m.test(nodeEntry)) {
  fail('dist/node/index.js has a static top-level import of "ws"');
}

// Every built file but the otel subpath must leave `@opentelemetry/api` alone. A
// shared chunk naming it would pull it into every subpath that loads the chunk.
const OTEL_API =
  /from\s*["']@opentelemetry\/api["']|import\s*\(?\s*["']@opentelemetry\/api["']/;
const builtJs = readdirSync(join(pkgDir, "dist"), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".js"));
const otelImporters = builtJs.filter((f) =>
  OTEL_API.test(readFileSync(join(pkgDir, "dist", f), "utf8")),
);
if (otelImporters.join() !== join("otel", "index.js")) {
  fail(
    `only dist/otel/index.js may import "@opentelemetry/api"; found it in: ${otelImporters.join(", ") || "(none)"}`,
  );
}

// ── 2. The clean install, end to end. ───────────────────────────────────────
// `pnpm pack`, because that is what publish.yaml packs with: it rewrites each
// `catalog:` specifier to the pnpm-workspace.yaml range (#358), and `npm pack`
// ships the `catalog:` string verbatim, which no consumer's npm can install.
const work = mkdtempSync(join(tmpdir(), "tea-clean-install-"));
// The tarball and both consumers belong to this check, including when fail() exits.
process.once("exit", () => rmSync(work, { recursive: true, force: true }));
run("pnpm", ["pack", "--pack-destination", work], pkgDir);
const tarball = readdirSync(work).find((f) => f.endsWith(".tgz"));
if (!tarball) fail("pnpm pack produced no tarball");
const packedManifest = run(
  "tar",
  ["-xOzf", join(work, tarball), "package/package.json"],
  work,
);
const workspaceOnly = packedManifest.match(/"(catalog|workspace):[^"]*"/);
if (workspaceOnly) {
  fail(
    `the packed package.json still carries ${workspaceOnly[0]}; a consumer cannot install it`,
  );
}

const project = join(work, "consumer");
mkdirSync(project, { recursive: true });
writeFileSync(
  join(project, "package.json"),
  `${JSON.stringify({ name: "tea-clean-install-consumer", private: true, type: "module" }, null, 2)}\n`,
);

// The tutorial's install line, minus the two packages this check does not need
// to prove anything about. `ws` is an OPTIONAL peer, so npm leaves it out —
// which is the whole condition under test.
run(
  "npm",
  ["install", "--no-audit", "--no-fund", join(work, tarball)],
  project,
);

for (const peer of [
  "ws",
  "@opentelemetry/api",
  "effect",
  "fast-check",
  "vitest",
]) {
  if (existsSync(join(project, "node_modules", peer))) {
    fail(
      `the clean install pulled in \`${peer}\` — the test proves nothing; is it still an optional peer?`,
    );
  }
}

const probe = join(project, "probe.mjs");
writeFileSync(
  probe,
  [
    'import { fileStore, fileJournal } from "@kampus/tea/node";',
    'import { agentEvents } from "@kampus/tea/agent";',
    'if (typeof fileStore !== "function") throw new Error("fileStore is not a function");',
    'if (typeof fileJournal !== "function") throw new Error("fileJournal is not a function");',
    'if (typeof agentEvents !== "function") throw new Error("agentEvents is not a function");',
    "",
  ].join("\n"),
);
run("node", [probe], project);

// ── 3. The Effect-free subpaths import with no `effect` installed. ─────────────
// `effect` is the optional peer only `./effect` and `./testing/effect` may
// import (#321). `./testing` needs `vitest`, its own
// optional peer, so it goes in first — and must not bring `effect` with it.
run("npm", ["install", "--no-audit", "--no-fund", "vitest@^5"], project);
for (const peer of ["effect", "fast-check"]) {
  if (existsSync(join(project, "node_modules", peer))) {
    fail(
      `installing \`vitest\` pulled in \`${peer}\` — the check below proves nothing`,
    );
  }
}
const effectFreeProbe = join(project, "probe-effect-free.mjs");
writeFileSync(
  effectFreeProbe,
  [
    'import { defineMachine } from "@kampus/tea";',
    'import { run } from "@kampus/tea/promise";',
    'import { drive, expectFinalState, lawTrace } from "@kampus/tea/testing";',
    "for (const [name, value] of Object.entries({ defineMachine, run, expectFinalState, drive, lawTrace })) {",
    '  if (typeof value !== "function") throw new Error(`${name} is not a function`);',
    "}",
    "",
  ].join("\n"),
);
run("node", [effectFreeProbe], project);
console.log(
  "verify-optional-peer-install: ./testing imports with vitest and without fast-check",
);

// A separate consumer proves the converse: ./testing/pbt needs fast-check, not vitest.
const pbtProject = join(work, "pbt-consumer");
mkdirSync(pbtProject);
writeFileSync(
  join(pbtProject, "package.json"),
  `${JSON.stringify({ name: "tea-pbt-consumer", private: true, type: "module" }, null, 2)}\n`,
);
run(
  "npm",
  ["install", "--no-audit", "--no-fund", join(work, tarball), "fast-check@^4"],
  pbtProject,
);
for (const peer of ["vitest", "effect"]) {
  if (existsSync(join(pbtProject, "node_modules", peer))) {
    fail(
      `the pbt consumer pulled in \`${peer}\` — the check below proves nothing`,
    );
  }
}
const pbtProbe = join(pbtProject, "probe-pbt.mjs");
writeFileSync(
  pbtProbe,
  [
    'import { journalConformance } from "@kampus/tea/testing/pbt";',
    'if (typeof journalConformance !== "function") throw new Error("journalConformance is not a function");',
    "",
  ].join("\n"),
);
run("node", [pbtProbe], pbtProject);
console.log(
  "verify-optional-peer-install: ./testing/pbt imports with fast-check and without vitest",
);

// ── 4. With the peer installed, the otel subpath imports. ─────────────────────
run(
  "npm",
  ["install", "--no-audit", "--no-fund", "@opentelemetry/api@^1.9.0"],
  project,
);
const otelProbe = join(project, "probe-otel.mjs");
writeFileSync(
  otelProbe,
  [
    'import { traceAgent } from "@kampus/tea/otel";',
    'if (typeof traceAgent !== "function") throw new Error("traceAgent is not a function");',
    "",
  ].join("\n"),
);
run("node", [otelProbe], project);

console.log(
  "verify-optional-peer-install: @kampus/tea/node and /agent import with no `ws` or `@opentelemetry/api` installed; ., /promise, and /testing with no `effect`; /otel imports once `@opentelemetry/api` is",
);

// ── 5. Every recommendation works from the installed package. ─────────────────
// The versions this repo builds with, so the consumer checks the same compiler.
const pinned = [
  "typescript",
  "zod",
  "fast-check",
  "@types/node",
  "@types/ws",
  "@cloudflare/workers-types",
  // Newer than the SDK accepts is what step 4 may have picked.
  "@opentelemetry/api",
  "@opentelemetry/sdk-trace-base",
].map((name) => {
  const manifest = join(pkgDir, "node_modules", name, "package.json");
  return `${name}@${JSON.parse(readFileSync(manifest, "utf8")).version}`;
});
run("npm", ["install", "--no-audit", "--no-fund", ...pinned], project);
verifyDiscovery(project);

// ── 6. Two installs of tea in one app: `tool` from one, the engine from the other. ──
// The log is copied while the tool's first call is out, as a killed process leaves it.
run(
  "npm",
  [
    "install",
    "--no-audit",
    "--no-fund",
    `tea-other@file:${join(work, tarball)}`,
  ],
  project,
);
const twoInstalls = join(project, "probe-two-installs.mjs");
writeFileSync(
  twoInstalls,
  `import assert from "node:assert/strict";
import { cpSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Outcome, logOwed, owed as ownOwed } from "@kampus/tea";
import * as own from "@kampus/tea/agent";
import { fileJournal } from "@kampus/tea/node";
import { eventSourcedStore } from "@kampus/tea/persistence";
import { UnresolvedDeliveryNotice } from "@kampus/tea/promise";
import * as other from "tea-other/agent";
import { owed as otherOwed } from "tea-other";
import { z } from "zod";

assert.notEqual(own.tool, other.tool, "both names load one install");
const any = z.any();
const fresh = () => mkdtempSync(join(process.cwd(), "two-installs-"));

async function start({ tool }, dir, snapshotEvery, use, deadlineMs) {
  const journal = fileJournal(dir);
  const store = eventSourcedStore(journal, {
    state: any, message: any, command: any, snapshotEvery,
  });
  const send = tool(
    "send",
    {
      description: "Send.", input: z.object({}), ok: z.string(), err: ["refused"],
      recovery: { _tag: "receipt", key: (call) => call.callId },
    },
    use,
  );
  const reports = [];
  const agent = own.defineAgent({
    model: async (messages) =>
      messages.some((m) => m.role === "tool")
        ? { content: "done", toolCalls: [] }
        : { content: "", toolCalls: [{ callId: "c1", name: "send", args: {} }] },
    modelRecovery: { _tag: "repeat" },
    tools: [send],
    instructions: "",
    deadlineMs,
  });
  let stalled;
  const phase = await agent
    .run("go", { store, runId: "r", onError: (e) => void reports.push(e) })
    .then(({ run }) => run.phase, (e) => { stalled = e.cause; return e.name; });
  const owed = (await logOwed(store)).length;
  await journal.close?.();
  const notices = reports.filter((e) => e instanceof UnresolvedDeliveryNotice);
  return { phase, owed, notices, stalled };
}
const offline = async () => { throw new Error("offline during lookup"); };
const refused = async () => { throw { _tag: "refused" }; };

for (const from of [own, other])
  for (const snapshotEvery of [1, 100]) {
    const lost = fresh();
    const source = fresh();
    await start(from, source, snapshotEvery, async () => {
      cpSync(source, lost, { recursive: true });
      return Outcome.ok("sent");
    });
    const wake = (use) => {
      const dir = fresh();
      cpSync(lost, dir, { recursive: true });
      return start(from, dir, snapshotEvery, use);
    };
    const held = await wake(offline);
    assert.deepEqual([held.phase, held.owed, held.notices.length], ["DriveStalledError", 1, 1]);
    assert.equal(held.notices[0].key, "c1");
    assert.match(held.notices[0].message, /offline during lookup.*Next check: /s);
    const settled = { phase: "done", owed: 0, notices: [], stalled: undefined };
    assert.deepEqual(await wake(async () => Outcome.ok("sent")), settled);
    assert.deepEqual(await wake(refused), settled);
    assert.deepEqual(await start(from, fresh(), snapshotEvery, offline), settled);
    // A first call that hands its work over: the run ends on it at once, and either install wakes it.
    for (const deadlineMs of [undefined, 60_000])
      for (const to of [own, other]) {
        const dir = fresh();
        const began = Date.now();
        const handed = await start(
          from, dir, snapshotEvery,
          async () => (from === own ? ownOwed() : otherOwed()), deadlineMs,
        );
        assert.ok(Date.now() - began < 10_000, "waited for the deadline");
        assert.deepEqual([handed.phase, handed.owed, handed.notices.length], ["DriveStalledError", 1, 0]);
        assert.equal(handed.stalled.key, "c1");
        assert.match(handed.stalled.nextCheck, /answerTo/);
        assert.deepEqual(await start(to, dir, snapshotEvery, async () => Outcome.ok("sent")), settled);
      }
  }
`,
);
run("node", [twoInstalls], project);
console.log(
  "verify-optional-peer-install: a tool built by a second install leaves an unread receipt owed and hands work over with its own owed(), as one install does",
);
