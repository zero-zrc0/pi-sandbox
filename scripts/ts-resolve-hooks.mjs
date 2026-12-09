/**
 * Minimal ESM resolver for the schema script.
 *
 * The production modules use TypeScript's extensionless relative imports and
 * the package `#approve-chain`/`#sandbox`/`#config` maps, which `node --experimental-strip-types` does not
 * resolve on its own. Node already strips the types; this hook only retries a
 * failed lookup with a `.ts` suffix.
 *
 * `ERR_UNSUPPORTED_DIR_IMPORT` counts as that failed lookup: a directory named
 * like a module specifier (the `src/approve-chain/contracts/` implementation
 * files behind the `#approve-chain/contracts` aggregate file) shadows the
 * exact-path lookup, so the suffixed retry is what reaches the `.ts` file.
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      error?.code !== "ERR_MODULE_NOT_FOUND" &&
      error?.code !== "ERR_UNSUPPORTED_DIR_IMPORT"
    ) {
      throw error;
    }
    if (!specifier.startsWith(".") && !specifier.startsWith("#")) throw error;
    return nextResolve(`${specifier}.ts`, context);
  }
}
