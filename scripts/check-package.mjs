import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [manifest] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {encoding: "utf8"}));
const files = new Set(manifest.files.map(f => f.path));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const required = new Set([...Object.values(pkg.bin), ...Object.values(pkg.exports), "dist/live-compact.mjs"]);
for (const readme of ["README.md", "README.en.md"]) {
  required.add(readme);
  const text = readFileSync(readme, "utf8");
  for (const link of text.matchAll(/\]\(([^)]+)\)|(?:href|src)="([^"]+)"/g)) {
    const path = (link[1] ?? link[2]).split("#")[0];
    if (path && !/^https?:\/\//.test(path)) required.add(path);
  }
}
const missing = [...required].filter(path => !files.has(path.replace(/^\.\//, "")));
if (missing.length) throw Error("Missing from npm package: " + missing.join(", "));
console.log("Package entrypoints and bilingual README files verified.");

// Inspect both npm manifests, including files automatically added by npm.
const plugin = "packages/dsh-live-compact-pro";
const [dsh] = JSON.parse(execFileSync("npm", ["pack", "./" + plugin, "--dry-run", "--ignore-scripts", "--json"], {encoding:"utf8"}));
for (const path of ["dist/index.js","dist/client.js","cordis.patch.yml"]) {
  if (!dsh.files.some(f => f.path === path)) throw Error("Missing DSH entrypoint: " + path);
}
for (const [dir, list] of [[".", manifest.files], [plugin, dsh.files]]) {
  for (const {path} of list) {
    if (path.startsWith("src/") && !path.endsWith(".ts")) throw Error("Unexpected source artifact: " + path);
    if (path.startsWith("dist/") && !/\.(?:m?js|d\.ts|js\.map)$/.test(path) && path !== "dist/LICENSE")
      throw Error("Unexpected build artifact: " + path);
    if (/(^|\/)(?:\.env(?:\..*)?|\.build|test-results|\.live-compact|\.dsh|\.codex|shadow|ledgers|sessions|stats\.json|proxy\.json|result\.json)(?:\/|$)|\.(?:csv|log|jsonl|sqlite|db|tgz)$/i.test(path))
      throw Error("Local data in release manifest: " + path);
    if (/\.(?:js|ts|mjs|json|md|map|ya?ml)$/.test(path)) {
      const body = readFileSync(dir + "/" + path, "utf8");
      if (/(?:\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/|[A-Z]:\\+Users\\+[^\\]+\\+|127\.0\.0\.1:3425\b)/i.test(body))
        throw Error("Local path or fixed development gateway in " + path);
    }
  }
}
console.log("Release manifests checked for local state and machine paths.");
