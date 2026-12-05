/** Loads the app's module registry (src/lib/modules.ts) into plain Node, resolving extensionless and "@/" imports. */
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) spec = pathToFileURL(path.join(SRC, spec.slice(2))).href;
    try {
      return next(spec, ctx);
    } catch (e) {
      if (spec.startsWith(".") || spec.startsWith("file:")) return next(spec + ".ts", ctx);
      throw e;
    }
  },
});
export const { MODULES } = await import(pathToFileURL(path.join(SRC, "lib/modules.ts")).href);
