/**
 * What a developer reads when they pass `acceptedTypes` a phase name, and what
 * the three calls they could have meant answer.
 *
 * `accepted-types-query.test-d.ts` proves which calls are refused. Here one is
 * compiled the way a user compiles it, importing `@kampus/tea`, to read where
 * the error sits and what it says.
 */

import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { cacheDir, inMemoryProgram } from "./docs/in-memory-program";
import { acceptedTypes, acceptsOf, defineMachine, msgKeysOf } from "./index";

type Doc =
  | { readonly _tag: "open" }
  | { readonly _tag: "closed" }
  | { readonly _tag: "archived" };
type DocMsg = { readonly _tag: "close" | "idle" | "reopen" };

const doc = defineMachine<Doc, DocMsg, never, never, unknown>({
  init: (loaded) => [loaded ?? { _tag: "open" }, []],
  update: {
    open: { close: () => [{ _tag: "closed" }, []] },
    closed: {
      idle: (s) => [s, []],
      reopen: () => [{ _tag: "open" }, []],
    },
    archived: {},
  },
});

describe(
  "asking a phased machine what it accepts",
  { timeout: 120_000 },
  () => {
    it("answers for one phase by State or by name, and for every phase together", () => {
      expect(acceptedTypes(doc, { _tag: "closed" })).toEqual([
        "idle",
        "reopen",
      ]);
      expect(acceptsOf(doc, "closed")).toEqual(["idle", "reopen"]);
      expect(acceptedTypes(doc, { _tag: "archived" })).toEqual([]);
      expect(acceptsOf(doc, "archived")).toEqual([]);
      expect(msgKeysOf(doc)).toEqual(["close", "idle", "reopen"]);
    });

    it("still answers an untyped caller's phase name with no Msg at all", () => {
      const untyped: { update: object } = doc;
      expect(acceptedTypes(untyped, "closed")).toEqual([]);
    });

    // The State is long and unnamed on purpose: a diagnostic that printed it would
    // be cut off before the guidance.
    it("puts the compile error on the phase name and names acceptsOf", () => {
      const call = 'acceptedTypes(doc, "closed")';
      const text = `import { acceptedTypes, type Cmd, type Machine, type Sub } from "@kampus/tea";
type Msg = { readonly _tag: "idle" } | { readonly _tag: "reopen" };
declare const doc: Machine<
  | { readonly _tag: "draft"; readonly title: string; readonly body: string }
  | { readonly _tag: "review"; readonly reviewer: string; readonly since: number }
  | { readonly _tag: "approved"; readonly by: string; readonly at: number }
  | { readonly _tag: "published"; readonly url: string; readonly at: number }
  | { readonly _tag: "closed"; readonly by: string; readonly reason: string },
  Msg, Cmd<never>, Sub<never>, unknown>;
export const answer = ${call};
`;
      const dir = join(cacheDir("tea-accepted-types-diagnostics"), "doc");
      const program = inMemoryProgram(
        dir,
        new Map([[join(dir, "a.ts"), text]]),
      );
      const diagnostics = ts.getPreEmitDiagnostics(program);

      expect(diagnostics).toHaveLength(1);
      const [refusal] = diagnostics as [ts.Diagnostic];
      const start = refusal.start ?? 0;
      expect(text.slice(start, start + (refusal.length ?? 0))).toBe('"closed"');
      expect(
        ts.flattenDiagnosticMessageText(refusal.messageText, "\n"),
      ).toContain("To ask by phase name, call acceptsOf(machine, stateType)");
    });
  },
);
