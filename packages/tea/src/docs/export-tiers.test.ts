/**
 * `docs/explanation/export-tiers.md` names the tier `MAINTAINING.md` stamps
 * (#542).
 *
 * `MAINTAINING.md`'s tier table is the canonical stamp per subpath, and
 * `scripts/check-export-stamps.mjs` holds it to the export map. The
 * explanation page names tiers a second time, for consumers: a row per
 * battery subpath, and the experimental subpaths in one paragraph. Nothing held
 * the two together, and the page fell behind when `./jev` and `./otel` were
 * stamped. Here every battery and experimental stamp must be named on the
 * page under that tier, and the page must name no other subpath there.
 * `stable` is every subpath left over, which the page leaves to the table.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PKG_ROOT } from "./in-memory-program";

const read = (path: string) => readFile(join(PKG_ROOT, path), "utf8");

/** The subpaths `MAINTAINING.md`'s tier table stamps `tier`, sorted. */
function stamped(maintaining: string, tier: string): string[] {
  return [...maintaining.matchAll(/^\| `(\.\/[^`]+)` \| ([a-z]+) \|/gm)]
    .filter((row) => row[2] === tier)
    .map((row) => row[1] ?? "")
    .sort();
}

/** The paragraph of the page that opens `**\`<tier>\``. */
function paragraphOf(page: string, tier: string): string {
  const paragraph = page
    .split("\n\n")
    .find((text) => text.startsWith(`**\`${tier}\``));
  if (paragraph === undefined)
    throw new Error(`export-tiers.md has no \`${tier}\` paragraph`);
  return paragraph;
}

describe("docs/explanation/export-tiers.md agrees with MAINTAINING.md", async () => {
  const maintaining = await read("MAINTAINING.md");
  const page = await read("docs/explanation/export-tiers.md");

  it("gives every battery subpath a subpath row, and no other subpath one", () => {
    const subpaths = [...page.matchAll(/^\| `@kampus\/tea\/([^`]+)` \|/gm)]
      .map((row) => `./${row[1]}`)
      .sort();

    expect(subpaths).toEqual(stamped(maintaining, "battery"));
  });

  it("names every experimental subpath in the experimental paragraph, and no other", () => {
    const named = [
      ...paragraphOf(page, "experimental").matchAll(/`(\.\/[^`]+)`/g),
    ]
      .map((mention) => mention[1] ?? "")
      .sort();

    expect(named).toEqual(stamped(maintaining, "experimental"));
  });

  it("names every experimental export of the stable `./persistence` that is stamped by name", () => {
    /** The names in the paragraph that opens with `eventSourcedStore`, up to its subpath. */
    const named = (text: string) =>
      [
        ...(text
          .split("\n\n")
          .find((paragraph) => paragraph.startsWith("`eventSourcedStore`"))
          ?.split("`./persistence`")[0]
          ?.matchAll(/`([^`]+)`/g) ?? []),
      ]
        .map((mention) => mention[1])
        .sort();

    expect(named(maintaining)).toContain("LogGuard");
    expect(named(page)).toEqual(named(maintaining));
  });

  it("names the root's experimental log reads, which its reference page stamps the same", async () => {
    const named = (text: string) =>
      [
        ...(text
          .split("\n\n")
          .find((paragraph) => paragraph.startsWith("`logOwed`"))
          ?.matchAll(/`(log\w+|Stored\w+)`/g) ?? []),
      ]
        .map((mention) => mention[1])
        .sort();
    const stamps = [
      ...(await read("docs/reference/tea.md")).matchAll(
        /^\| \[`(log\w+|Stored\w+)`\]\([^)]+\) \| \w+ \| experimental \|/gm,
      ),
    ]
      .map((row) => row[1])
      .sort();

    expect(stamps).toContain("logOwed");
    expect(named(maintaining)).toEqual(stamps);
    expect(named(page)).toEqual(stamps);
  });
});
