import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(scriptDir, "..");
const outRoot = path.join(uiRoot, "assets", "build");

const entries = [
  ["components/icons.jsx", "components/icons.js"],
  ["components/landing.jsx", "components/landing.js"],
  ["components/chat-panel.jsx", "components/chat-panel.js"],
  ["components/planning-panel.jsx", "components/planning-panel.js"],
  ["components/preview-pane.jsx", "components/preview-pane.js"],
  ["components/code-pane.jsx", "components/code-pane.js"],
  ["components/workspace.jsx", "components/workspace.js"],
  ["app.jsx", "app.js"],
];

await fs.mkdir(outRoot, { recursive: true });
await Promise.all(entries.map(([, outFile]) =>
  fs.mkdir(path.dirname(path.join(outRoot, outFile)), { recursive: true })
));

for (const [srcFile, outFile] of entries) {
  const srcPath = path.join(uiRoot, srcFile);
  const outPath = path.join(outRoot, outFile);
  const source = await fs.readFile(srcPath, "utf8");
  const result = await transform(source, {
    loader: "jsx",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2019",
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: false,
    legalComments: "none",
    sourcefile: srcFile,
  });
  await fs.writeFile(outPath, `${result.code}\n`, "utf8");
}

console.log(`Built ${entries.length} AG3NT JavaScript assets.`);
