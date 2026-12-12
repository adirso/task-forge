// Test loader: TypeScript via tsx (with the app tsconfig, so .tsx components use the automatic JSX
// runtime), and CSS modules as a proxy that maps each class name to itself, since Node cannot
// import stylesheets and render tests only assert on markup.
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { register as registerTsx } from "tsx/esm/api";

registerTsx({ tsconfig: fileURLToPath(new URL("../../tsconfig.app.json", import.meta.url)) });

register("data:text/javascript," + encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => typeof key === 'string' ? key : undefined });" };
  }
  return nextLoad(url, context);
}
`));
