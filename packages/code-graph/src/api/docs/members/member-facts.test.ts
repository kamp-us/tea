import { afterEach, describe, expect, it } from "vitest";
import { type ApiDocFact, readApiDocFacts } from "../../../api.js";
import { packageOf, removePackage } from "../docs-package.fixture.js";

// Which members a published declaration writes, how each is named and which comment is its doc
// block (SPEC §13.10), read from small packages written for each case.
const MAP = { ".": { entry: "src/index.ts" } };

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) removePackage(root);
  root = undefined;
});

function membersOf(files: Readonly<Record<string, string>>, map: unknown = MAP): ApiDocFact[] {
  root = packageOf(files);
  const { facts, gaps } = readApiDocFacts(root, map);
  expect(gaps).toEqual([]);
  return facts.filter((fact) => fact.block === "member");
}
const membersIn = (source: string): ApiDocFact[] => membersOf({ "src/index.ts": source });
const placed = (facts: readonly ApiDocFact[]): string[] =>
  facts.map(({ line, name }) => `${line} ${name}`).sort((a, b) => a.localeCompare(b, "en"));
const textOf = (facts: readonly ApiDocFact[], name: string): string | null | undefined =>
  facts.find((fact) => fact.name === name)?.text;
const reaches = (fact: ApiDocFact | undefined): string[] =>
  (fact?.reachedBy ?? []).map(({ subpath, name }) => `${subpath} ${name}`).sort();

describe("readApiDocFacts: the members a declaration writes", { timeout: 120_000 }, () => {
  it("reads the named members of an interface body, and no signature without a name", () => {
    const members = membersIn(
      [
        "export interface Bag {",
        "  a: string;",
        "  readonly b?: number;",
        "  c(): void;",
        '  "d-e": 1;',
        "  7: 1;",
        "  [Symbol.iterator](): Iterator<number>;",
        "  (call: number): void;",
        "  new (make: number): Bag;",
        "  [key: string]: unknown;",
        "  get g(): number;",
        "  set g(value: number);",
        "}",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual([
      "11 Bag.g",
      "2 Bag.a",
      "3 Bag.b",
      "4 Bag.c",
      "5 Bag.d-e",
      "6 Bag.7",
      "7 Bag.[Symbol.iterator]",
    ]);
    expect(members.every((member) => member.file === "src/index.ts")).toBe(true);
  });

  it("reads a class body with its statics, and leaves out what is private, a constructor and a static block", () => {
    const members = membersIn(
      [
        "export abstract class Box {",
        "  a = 1;",
        "  static made = 0;",
        "  protected kept = 1;",
        "  private hidden = 1;",
        "  #secret = 1;",
        "  constructor(readonly given: number) {}",
        "  static {",
        "    Box.made = 1;",
        "  }",
        "  abstract shape(): { readonly sides: number };",
        "  get size(): number {",
        "    return this.a + this.hidden + this.#secret;",
        "  }",
        "  set size(value: number) {}",
        "  private deep(): { x: 1 } {",
        "    return { x: 1 };",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual([
      "11 Box.shape",
      "11 Box.shape.sides",
      "12 Box.size",
      "2 Box.a",
      "3 Box.made",
      "4 Box.kept",
    ]);
  });

  it("judges the first member of a path among a name's declarations, and reads nothing below a later one", () => {
    const members = membersIn(
      [
        "export interface Twice {",
        "  /** The first. */",
        "  read(): { a: 1 };",
        "  read(at: number): { b: 1 };",
        "}",
        "export interface Twice {",
        "  /** A later one. */",
        "  read(): number;",
        "  more: string;",
        "}",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual(["3 Twice.read", "3 Twice.read.a", "9 Twice.more"]);
    expect(textOf(members, "Twice.read")).toBe("/** The first. */");
  });

  it("finds a type literal through every kind of type the walk goes through", () => {
    const members = membersIn(
      [
        "export type T<X> =",
        '  | { kind: "a"; a: 1 }',
        '  | ({ kind: "b" } & Readonly<{ b: 1 }>)',
        "  | readonly { c: 1 }[]",
        "  | (X extends { d: 1 } ? { e: 1 } : never)",
        '  | { [K in "x"]: { f: 1 } }',
        '  | { h: 1 }["h"]',
        "  | (() => { i: 1 })",
        "  | (new () => { j: 1 })",
        "  | keyof { k: 1 };",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual([
      "10 T.k",
      "2 T.a",
      "2 T.kind",
      "3 T.b",
      "4 T.c",
      "5 T.d",
      "5 T.e",
      "6 T.f",
      "7 T.h",
      "8 T.i",
      "9 T.j",
    ]);
  });

  it("reads a variable's declared type and a function's return type, never a parameter, a value or an enum", () => {
    const members = membersIn(
      [
        'export const config: { a: string } = { a: "" };',
        "export const plain = { b: 1 };",
        "export function make(options: { c: 1 }): { d: 1 } {",
        "  return { d: options.c };",
        "}",
        "export const arrow = (options: { e: 1 }): { f: 1 } => ({ f: options.e });",
        "export const typed: (options: { g: 1 }) => { h: { deep: 1 } } = () => ({ h: { deep: 1 } });",
        "export enum Kind {",
        "  One,",
        "}",
        "export type Named = Pick<Wide, 'w'>;",
        "interface Wide {",
        "  w: 1;",
        "}",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual(["1 config.a", "3 make.d", "7 typed.h", "7 typed.h.deep"]);
  });

  it("reads the shape a class writes in its extends and implements clauses, on the base and on each call that builds it", () => {
    const members = membersIn(
      [
        "declare const Service: <Self, Shape>() => (id: string) => new () => object;",
        "declare const Tagged: (tag: string) => new <A>() => object;",
        "declare const lib: {",
        "  build: <A>() => { with: <B>() => (id: string) => new () => object };",
        "};",
        "declare class Base<A> {",
        "  base: A;",
        "}",
        "interface Port<A> {",
        "  port: A;",
        "}",
        "interface Shape {",
        "  named: 1;",
        "}",
        "export class Ci extends Service<",
        "  Ci,",
        "  {",
        "    /** Starts the checks. */",
        "    start(): void;",
        "    at: () => { ok: boolean };",
        "  }",
        '>()("Ci") {',
        "  own = 1;",
        "}",
        'export class Failed extends Tagged("Failed")<{ reason: string }> {}',
        "export class Both extends Base<{ a: 1 }> implements Port<{ b: 1 }> {",
        "  declare port: { b: 1 };",
        "}",
        'export class Chained extends lib.build<{ c: 1 }>().with<{ d: 1 }>()("x") {}',
        "export class OnlyNamed extends Base<Shape> {}",
        "",
      ].join("\n"),
    );
    expect(placed(members)).toEqual([
      "19 Ci.start",
      "20 Ci.at",
      "20 Ci.at.ok",
      "23 Ci.own",
      "25 Failed.reason",
      "26 Both.a",
      "26 Both.b",
      "27 Both.port",
      "27 Both.port.b",
      "29 Chained.c",
      "29 Chained.d",
    ]);
    expect(textOf(members, "Ci.start")).toBe("/** Starts the checks. */");
    expect(textOf(members, "Ci.at")).toBeNull();
  });
});

describe("readApiDocFacts: the doc block of a member", { timeout: 120_000 }, () => {
  it("is the last block that starts on a later line than the token before the member", () => {
    const members = membersIn(
      [
        "export interface Docs {",
        "  /** Above. */",
        "  above: 1;",
        "  /** First. */",
        "  /** Second. */",
        "  // A line comment.",
        "  last: 1;",
        "  /* Not a doc block. */",
        "  plain: 1;",
        "  /**/",
        "  empty: 1;",
        "  inline: { /** Same line. */ a: 1; /** Same line too. */ b: 1 };",
        "  before: 1; /** Trails the member before. */",
        "  next: 1;",
        "  /**",
        "   * Says what it holds.",
        "   *",
        "   * @since 1.0.0",
        "   */",
        "  readonly long: 1;",
        "}",
        "",
      ].join("\n"),
    );
    expect(Object.fromEntries(members.map(({ name, text }) => [name, text]))).toEqual({
      "Docs.above": "/** Above. */",
      "Docs.last": "/** Second. */",
      "Docs.plain": null,
      "Docs.empty": null,
      "Docs.inline": null,
      "Docs.inline.a": null,
      "Docs.inline.b": null,
      "Docs.before": null,
      "Docs.next": null,
      "Docs.long": "/**\n   * Says what it holds.\n   *\n   * @since 1.0.0\n   */",
    });
    expect(members.find(({ name }) => name === "Docs.long")?.line).toBe(20);
  });
});

describe("readApiDocFacts: a member's name and reach", { timeout: 120_000 }, () => {
  it("carries its declaration's namespaces, and the reach of a name that publishes a module", () => {
    const members = membersOf({
      "src/index.ts": [
        "export namespace Outer {",
        "  export interface Inner {",
        "    a: 1;",
        "  }",
        "}",
        "export default class {",
        "  b = 1;",
        "}",
        'export * as Ns from "./mod";',
        "",
      ].join("\n"),
      "src/mod.ts": "export interface I {\n  x: 1;\n}\n",
    });
    expect(members.map(({ file, line, name }) => `${file}:${line} ${name}`).sort()).toEqual([
      "src/index.ts:3 Outer.Inner.a",
      "src/index.ts:7 default.b",
      "src/mod.ts:2 I.x",
    ]);
    expect(reaches(members.find(({ name }) => name === "Outer.Inner.a"))).toEqual([
      ". Outer.Inner",
    ]);
    expect(reaches(members.find(({ name }) => name === "I.x"))).toEqual([". Ns.I"]);
  });

  it("is one fact under every name and subpath its declaration is reached by", () => {
    const members = membersOf(
      {
        "src/index.ts": "export interface A {\n  a: 1;\n}\nexport type { A as B };\n",
        "src/other.ts": 'export type { A } from "./index";\n',
      },
      { ".": { entry: "src/index.ts" }, "./other": { entry: "src/other.ts" } },
    );
    expect(placed(members)).toEqual(["2 A.a"]);
    expect(reaches(members[0])).toEqual([". A", ". B", "./other A"]);
  });

  it("reads no member from a declaration of the name in another file, or from a dependency's declaration", () => {
    const members = membersOf({
      "src/index.ts": 'export interface A {\n  a: 1;\n}\nexport type { Dep } from "dep";\n',
      "src/more.ts": 'declare module "./index" {\n  interface A {\n    b: 1;\n  }\n}\nexport {};\n',
      "node_modules/dep/package.json": '{ "name": "dep", "types": "index.d.ts" }\n',
      "node_modules/dep/index.d.ts": "export interface Dep {\n  d: 1;\n}\n",
    });
    expect(placed(members)).toEqual(["2 A.a"]);
  });
});
