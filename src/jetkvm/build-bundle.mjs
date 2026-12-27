import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.dirname(fileURLToPath(import.meta.url));
// The tests pass a path of their own.
const outFile = path.resolve(process.argv[2] ?? path.join(pkgRoot, "../../jetkvm/scripts/jetkvm.mjs"));

fs.mkdirSync(path.dirname(outFile), { recursive: true });

await build({
  entryPoints: [path.join(pkgRoot, "src", "cli.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  keepNames: true,
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    js: [
      'import { createRequire as __jetkvmCreateRequire } from "node:module";',
      "const require = __jetkvmCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

try {
  fs.chmodSync(outFile, 0o755);
} catch {
  // Windows ignores chmod
}

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`Bundled ${outFile} (${sizeKb} KB)`);
