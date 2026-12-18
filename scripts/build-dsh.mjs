import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../packages/dsh-live-compact-pro/", import.meta.url));
const pkg = JSON.parse(await readFile(dir + "package.json", "utf8"));
await build({
  entryPoints: [dir + "plugin.js"], outfile: dir + "dist/index.js",
  bundle: true, platform: "node", format: "esm", target: "node22",
  external: Object.keys(pkg.peerDependencies),
});
// DSH resolves these imports from the running client, including its React instance.
await build({
  entryPoints: [dir + "client.jsx"], outfile: dir + pkg.exports["./client"],
  bundle: true, platform: "browser", format: "cjs", target: "es2022",
  external: pkg.dsh.client.external,
  banner: { js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory(require) { const module = { exports: {} };` },
  footer: { js: "return module.exports; } });" },
});
await copyFile(new URL("../LICENSE", import.meta.url), dir + "dist/LICENSE");
const out = fileURLToPath(new URL("../.build/dsh/", import.meta.url));
await mkdir(out, { recursive: true });
const icon = await readFile(dir + pkg.icon);
const description = async lang => JSON.parse(await readFile(dir + "locale/" + lang + ".json", "utf8")).meta.description;
const index = {
  format: 1, title: "Live Compact",
  plugins: [{
    name: pkg.name, title: { en: "Live Compact Pro", zh: "Live Compact Pro · 边做边压" },
    description: { en: await description("en"), zh: await description("zh") },
    author: pkg.author, homepage: pkg.homepage, icon: "data:image/svg+xml;base64," + icon.toString("base64"),
    versions: [{
      version: pkg.version, engines: { dsh: pkg.engines.dsh },
      publishTimestamp: Math.floor(Date.now() / 1000), source: { type: "npm" },
    }],
  }],
};
await writeFile(out + "index.json", JSON.stringify(index, null, 2) + "\n");
