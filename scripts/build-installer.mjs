// Ship a readable ESM entrypoint that can install itself without npm or a checkout.
import { build } from "esbuild";
import { chmodSync, readFileSync } from "node:fs";
import { VERSION } from "../dist/version.js";

for (const path of ["package.json", "agy-plugin/plugin.json"]) {
  if (JSON.parse(readFileSync(path, "utf8")).version !== VERSION) throw Error("Version mismatch in " + path);
}
await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/live-compact.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.18",
  banner: { js: "// live-compact standalone runtime v" + VERSION },
  define: { LIVE_COMPACT_SINGLE_FILE: "true" },
});
chmodSync("dist/live-compact.mjs", 0o755);
