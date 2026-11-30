import { z } from "zod";
import { nonEmptyStringSchema } from "./config-schema";

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export const sandboxToolDeclarationSchema = z
  .strictObject({
    name: nonEmptyStringSchema,
    package: z.string().regex(NPM_PACKAGE_NAME_PATTERN, "expected a lowercase npm package name").optional(),
    entry: nonEmptyStringSchema.optional(),
    path: nonEmptyStringSchema.optional(),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    config: z.unknown().optional(),
  })
  .refine(
    (value) => value.package !== undefined || value.path !== undefined,
    "a sandbox tool needs a package or a path",
  )
  .refine(
    (value) => value.entry === undefined || value.package !== undefined,
    "an entry belongs to the package form",
  )
  .refine(
    (value) => !value.name.includes("*") && !value.name.includes("?"),
    "a sandbox tool needs a concrete tool name",
  );

export const sandboxToolsSchema = z.array(sandboxToolDeclarationSchema).superRefine((tools, context) => {
  const names = new Set<string>();
  tools.forEach((tool, index) => {
    if (names.has(tool.name)) {
      context.addIssue({
        code: "custom",
        path: [index, "name"],
        message: `duplicate sandbox tool name: ${tool.name}`,
      });
      return;
    }
    names.add(tool.name);
  });
});

export type SandboxToolDeclaration = z.infer<typeof sandboxToolDeclarationSchema>;
