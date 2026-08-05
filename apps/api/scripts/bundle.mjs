import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.resolve(root, "../dist/bundle");

await mkdir(outdir, { recursive: true });

await build({
  entryPoints: {
    api: path.resolve(root, "../src/lambda/api.ts"),
    worker: path.resolve(root, "../src/lambda/worker.ts"),
  },
  outdir,
  entryNames: "[name]",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  sourcemap: true,
  external: ["sharp"],
});

console.log(`Bundled API lambdas into ${outdir}`);
