// Builds the MCP App views into self-contained HTML files in build/ui/.
// Each view's TypeScript is bundled with esbuild (the ext-apps SDK included)
// and inlined into its HTML template, so the host loads one file with no
// network fetch for code. Run by `npm run build` after tsc. Lives in src/ui
// (not scripts/, which .gitignore excludes) so it ships with the repo.
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = path.join(root, "build", "ui");
mkdirSync(outDir, { recursive: true });

const views = [{ name: "products", entry: "src/ui/products-view.ts", placeholder: "/*__PRODUCTS_VIEW_JS__*/" }];

for (const view of views) {
  const result = await build({
    entryPoints: [path.join(root, view.entry)],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2020",
    minify: true,
    write: false,
    legalComments: "none",
  });
  // A literal "</script" inside the bundle would end the inline script early.
  const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const template = readFileSync(path.join(root, "src", "ui", `${view.name}.html`), "utf8");
  if (!template.includes(view.placeholder)) throw new Error(`${view.name}.html has no ${view.placeholder}`);
  const html = template.replace(view.placeholder, () => js);
  writeFileSync(path.join(outDir, `${view.name}.html`), html);
  console.log(`built build/ui/${view.name}.html (${Math.round(html.length / 1024)} KB)`);
}
