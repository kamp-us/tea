/**
 * The program `docs/how-to/restart-a-node-run.md` shows, run as its reader runs
 * it: one Node process per command, over a real `fileJournal`. The page shows
 * `examples/restart-a-node-run.ts` verbatim (`../page-mirrors.ts` holds the row).
 */

import { spawnSync } from "node:child_process";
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const work = mkdtempSync(join(tmpdir(), "tea-restart-"));
const program = join(work, "restart.mjs");
let runs = 0;

beforeAll(async () => {
  await build({
    configFile: fileURLToPath(
      new URL("../../../vitest.config.ts", import.meta.url),
    ),
    logLevel: "error",
    ssr: { noExternal: true, external: ["ws"] },
    build: {
      ssr: fileURLToPath(
        new URL("../../../examples/restart-a-node-run.ts", import.meta.url),
      ),
      outDir: work,
      emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: "restart.mjs" } },
    },
  });
}, 60_000);
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The program with one line of its handler or receiver broken. */
function broken(line: string, instead: string): string {
  const text = readFileSync(program, "utf8");
  expect(text.split(line), line).toHaveLength(2);
  const file = join(work, `broken-${runs}.mjs`);
  writeFileSync(file, text.replace(line, instead));
  return file;
}

/** A run folder of its own, and what its files hold. */
function freshRun() {
  const dir = join(work, `run-${runs++}`);
  mkdirSync(dir);
  const lines = (name: string) =>
    existsSync(join(dir, name))
      ? readFileSync(join(dir, name), "utf8").trimEnd().split("\n")
      : [];
  return {
    call: (command: string, file = program) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [file, command],
        { encoding: "utf8", env: { ...process.env, RUN_DIR: dir } },
      );
      return { status, stdout, stderr };
    },
    journal: () =>
      readdirSync(join(dir, "journal")).map((name) =>
        readFileSync(join(dir, "journal", name), "utf8"),
      ),
    /** Cut the log's last frames, as a process that died before writing them. */
    cut: (frames: number): string[] => {
      const [name = "", ...others] = readdirSync(join(dir, "journal"));
      expect(others).toEqual([]);
      const file = join(dir, "journal", name);
      const all = readFileSync(file, "utf8").trimEnd().split("\n");
      const gone = all.splice(-frames);
      writeFileSync(file, `${all.join("\n")}\n`);
      return gone.map((frame) => JSON.parse(JSON.parse(frame)[0]).record._tag);
    },
    handlers: () => lines("handler-calls"),
    listeners: () => lines("listener-starts"),
    writes: () => lines("receiver-writes"),
  };
}

/** The values a command printed under one of its headings, by label. */
function printed(stdout: string, heading: string) {
  const block = stdout.split(`${heading}:\n`)[1] ?? "";
  const value = (label: string) =>
    block.match(new RegExp(`^ {2}${label} +(.*)$`, "m"))?.[1];
  return {
    state: value("state"),
    owed: value("owed"),
    counts: value("so far"),
  };
}

describe(
  "docs/how-to/restart-a-node-run.md — it runs",
  {
    timeout: 60_000,
  },
  () => {
    it("looks twice without acting, then wakes with no second write", () => {
      const run = freshRun();
      expect(run.call("start").status).toBe(1);
      expect(run.handlers()).toEqual(["note-1", "note-2", "note-3", "text-1"]);
      expect(run.listeners()).toHaveLength(1);
      // `note-3` never arrived. The other two were written with no reply.
      expect(run.writes()).toEqual(["note-1", "note-2", "text-1"]);

      const journal = run.journal();
      const look = run.call("inspect");
      expect(look.stderr).toBe("");
      const first = printed(look.stdout, "first look");
      expect(first.owed).toBe("note-2, note-3, text-1");
      expect(first.counts).toBe(
        "4 commands, 4 handler calls, 1 listener starts, 3 receiver writes",
      );
      expect(printed(look.stdout, "second look")).toEqual(first);
      expect(look.stdout).toContain("journal unchanged: true");
      expect(run.journal()).toEqual(journal);
      expect(run.handlers()).toHaveLength(4);
      expect(run.listeners()).toHaveLength(1);

      const wake = run.call("wake");
      expect(wake.stderr).toBe("");
      expect(wake.status).toBe(0);
      expect(printed(wake.stdout, "before the wake")).toEqual(first);
      // The listener starts before the first owed request is handed out, and its
      // Msg is in State while `text-1` is still owed.
      expect(wake.stdout.indexOf("bell:")).toBeLessThan(
        wake.stdout.indexOf("note-2:"),
      );
      const after = printed(wake.stdout, "after the wake");
      expect(JSON.parse(after.state ?? "")).toEqual({
        open: true,
        rings: 2,
        receipts: {
          "note-1": "receipt-note-1",
          "note-2": "receipt-note-2",
          "note-3": "receipt-note-3",
          "text-1": null,
        },
      });
      expect(after.owed).toBe("text-1");
      expect(after.counts).toBe(
        "4 commands, 5 handler calls, 2 listener starts, 4 receiver writes",
      );
      // Only the note the receiver does not have reaches the handler.
      expect(run.handlers().slice(4)).toEqual(["note-3"]);
      expect(wake.stdout).toContain(
        "note-2: already written, so only its receipt is kept",
      );
      expect(wake.stdout).toContain(
        "text-1: cannot be looked up, so not sent again",
      );
      expect(run.listeners()).toHaveLength(2);
      expect(run.writes()).toEqual(["note-1", "note-2", "text-1", "note-3"]);

      // What cannot be looked up is never sent again, however often it wakes.
      const again = run.call("wake");
      expect(again.status).toBe(0);
      expect(again.stdout).toContain("text-1: cannot be looked up");
      expect(printed(again.stdout, "after the wake").owed).toBe("text-1");
      expect(run.handlers()).toHaveLength(5);
      expect(run.writes()).toHaveLength(4);
    });

    it("fails on a note written twice, though State reads the same", () => {
      const good = freshRun();
      good.call("start");
      const { state, owed } = printed(
        good.call("wake").stdout,
        "after the wake",
      );

      const run = freshRun();
      run.call("start");
      const blind = broken(
        'linesOf("receiver-writes").includes(key) ?',
        "false ?",
      );
      const wake = run.call("wake", blind);
      expect(printed(wake.stdout, "after the wake")).toMatchObject({
        state,
        owed,
      });
      expect(run.writes().filter((key) => key === "note-2")).toHaveLength(2);
      expect(wake.status).toBe(1);
      expect(wake.stderr).toContain("written twice: note-2");
    });

    it("fails on a text sent again when `ask` guesses that it never landed", () => {
      const run = freshRun();
      run.call("start");
      const wake = run.call(
        "wake",
        broken(
          'if (to === "phone")',
          'if (to === "phone") return { _tag: "cannot_land" }; else if (false)',
        ),
      );
      expect(wake.status).toBe(1);
      expect(wake.stderr).toContain("written twice: text-1");
    });

    // `text-1` is answered, and the process dies before its confirmation is logged.
    const answered = () =>
      broken('"text-1": "process dies before the reply"', "");
    const receiptOf = (state = "null") => JSON.parse(state).receipts["text-1"];

    it.each([
      { receipt: "applied", gone: ["confirmed"], seen: "receipt-text-1" },
      { receipt: "waiting", gone: ["applied", "confirmed"], seen: null },
    ])("confirms a text whose receipt was $receipt when the process died, and calls no handler", ({
      gone,
      seen,
    }) => {
      const run = freshRun();
      expect(run.call("start", answered()).status).toBe(0);
      expect(run.cut(gone.length)).toEqual(gone);
      const look = printed(run.call("inspect").stdout, "first look");
      expect(look.owed).toBe("note-2, note-3, text-1");
      expect(receiptOf(look.state)).toBe(seen);

      const wake = run.call("wake");
      expect(wake.stderr).toBe("");
      expect(wake.status).toBe(0);
      const after = printed(wake.stdout, "after the wake");
      expect(receiptOf(after.state)).toBe("receipt-text-1");
      expect(after.owed).toBe("nothing");
      expect(after.counts).toBe(
        "4 commands, 5 handler calls, 2 listener starts, 4 receiver writes",
      );
      expect(run.handlers().slice(4)).toEqual(["note-3"]);
      expect(run.writes()).toEqual(["note-1", "note-2", "text-1", "note-3"]);

      // Confirmed for good: the next wake only listens.
      expect(run.call("wake").status).toBe(0);
      expect(run.handlers()).toHaveLength(5);
      expect(run.writes()).toHaveLength(4);
    });

    it("sends a text once when it was logged and not yet applied, for nobody had", () => {
      const run = freshRun();
      // The process dies on its way in: the text never leaves, and the step that
      // would have issued it is not on the log.
      const lost = broken(
        '"text-1": "process dies before the reply"',
        '"text-1": "lost on the way"',
      );
      run.call("start", lost);
      expect(run.writes()).toEqual(["note-1", "note-2"]);
      expect(run.cut(1)).toEqual(["applied"]);
      const look = printed(run.call("inspect").stdout, "first look");
      expect(look.owed).toBe("note-2, note-3");

      const wake = run.call("wake");
      expect(wake.stderr).toBe("");
      expect(wake.stdout).not.toContain("text-1: cannot be looked up");
      const after = printed(wake.stdout, "after the wake");
      expect(after.owed).toBe("nothing");
      expect(receiptOf(after.state)).toBe("receipt-text-1");
      expect(run.writes().filter((key) => key === "text-1")).toHaveLength(1);
    });

    it("leaves that text owed for ever when restore ignores its receipt", () => {
      const run = freshRun();
      run.call("start", answered());
      run.cut(1);
      const wake = run.call(
        "wake",
        broken('=== "string" ? null : cmd', '=== "string" ? cmd : cmd'),
      );
      const after = printed(wake.stdout, "after the wake");
      expect(receiptOf(after.state)).toBe("receipt-text-1");
      expect(after.owed).toBe("text-1");
    });

    it("refuses to start over a run, or to wake one that is not there", () => {
      const run = freshRun();
      expect(run.call("wake").stderr).toContain("holds no run");
      run.call("start");
      const journal = run.journal();
      expect(run.call("start").stderr).toContain("already holds a run");
      expect(run.journal()).toEqual(journal);
      expect(run.handlers()).toHaveLength(4);
    });
  },
);
