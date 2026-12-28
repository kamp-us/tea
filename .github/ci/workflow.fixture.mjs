import { readFileSync } from "node:fs";
import { parse } from "yaml";

export const workflow = parse(
  readFileSync(new URL("../workflows/build.yaml", import.meta.url), "utf8"),
);
export const selectorCheckout = workflow.jobs.changes.steps.find((step) =>
  String(step.uses).startsWith("actions/checkout"),
).with;
