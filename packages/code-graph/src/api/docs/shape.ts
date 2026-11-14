import { z } from "zod";
import { GlobSyntaxError, globToRegExp } from "../../kinds/glob.js";
import { ApiInputError, issueText } from "../map.js";
import { TAG } from "./block.js";
import { BLOCK_KIND_ORDER, type BlockKind } from "./kinds.js";

const TagsSchema = z
  .array(z.string().regex(new RegExp(`^${TAG}$`), "expected @ and a tag name"))
  .refine((tags) => new Set(tags).size === tags.length, "a tag is listed twice")
  .default([]);

const DocRuleSchema = z
  .strictObject({
    block: z.enum(["required", "optional"]),
    description: z.enum(["required", "optional"]),
    required: TagsSchema,
    forbidden: TagsSchema,
  })
  .refine(
    (rule) => !rule.required.some((tag) => rule.forbidden.includes(tag)),
    "a tag is both required and forbidden",
  );

export type DocRule = z.infer<typeof DocRuleSchema>;

const GlobSchema = z
  .string()
  .min(1)
  .superRefine((glob, context) => {
    try {
      globToRegExp(glob);
    } catch (error) {
      if (!(error instanceof GlobSyntaxError)) throw error;
      context.addIssue({ code: "custom", message: error.message });
    }
  });

const rules = Object.fromEntries(
  BLOCK_KIND_ORDER.map((key) => [key, DocRuleSchema.optional()]),
) as {
  [Key in BlockKind]: z.ZodOptional<typeof DocRuleSchema>;
};

export const ApiDocsShapeSchema = z
  .strictObject({ skip: z.array(GlobSchema).default([]), order: TagsSchema, ...rules })
  .superRefine((shape, context) => {
    const present = BLOCK_KIND_ORDER.flatMap((key) => {
      const rule = shape[key];
      return rule === undefined ? [] : [rule];
    });
    if (present.length === 0) {
      context.addIssue({ code: "custom", message: "the shape holds no block rule" });
      return;
    }
    const asks = present.some(
      (rule) =>
        rule.block === "required" ||
        rule.description === "required" ||
        rule.required.length > 0 ||
        rule.forbidden.length > 0,
    );
    if (!asks && shape.order.length === 0) {
      context.addIssue({ code: "custom", message: "the shape's rules ask for nothing" });
    }
  });

export type ApiDocsShape = z.infer<typeof ApiDocsShapeSchema>;

export function apiDocsShape(value: unknown): ApiDocsShape {
  const parsed = ApiDocsShapeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiInputError(`invalid API docs shape: ${issueText(parsed.error)}`);
  }
  return parsed.data;
}
