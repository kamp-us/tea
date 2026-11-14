import { stableStringify } from "../../render/json.js";
import type { ApiDocGap } from "./gaps.js";
import type { ApiDocsReport, JudgedDeclaration } from "./judge.js";
import { BLOCK_KINDS, type BlockKind, findingWords } from "./kinds.js";

export function declarationFindingLines({
  block,
  file,
  line,
  name,
  findings,
}: JudgedDeclaration): string[] {
  return findings.map((finding) => `${file}:${line}  ${name}  ${findingWords(finding, block)}`);
}

export function renderApiDocs(report: ApiDocsReport): string {
  const lines = report.declarations.flatMap(declarationFindingLines);
  const counts = (Object.keys(BLOCK_KINDS) as BlockKind[]).flatMap((kind) => {
    const count = report.judged[kind];
    const nouns = BLOCK_KINDS[kind];
    return count === undefined ? [] : [`${count} ${count === 1 ? nouns.singular : nouns.plural}`];
  });
  const counted =
    counts.length < 2 ? counts.join("") : `${counts.slice(0, -1).join(", ")} and ${counts.at(-1)}`;
  lines.push(`api docs: ${counted} judged, ${report.declarations.length} with a finding`);
  return `${lines.join("\n")}\n`;
}

export function apiDocsJson(
  report: ApiDocsReport,
  gaps: readonly ApiDocGap[],
  pretty: boolean,
): string {
  return `${stableStringify({ ...report, gaps }, pretty)}\n`;
}
