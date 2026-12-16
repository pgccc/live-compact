/** Serve only this build's index, manifest and archive on loopback for local Discover installs. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export async function serveMarket(port = 0) {
  const dir = new URL("../.build/dsh/", import.meta.url);
  const pkg = JSON.parse(await readFile(new URL("../../packages/dsh-live-compact-pro/package.json", dir)));
  const tgz = await readFile(new URL(pkg.name + "-" + pkg.version + ".tgz", dir));
  const index = JSON.parse(await readFile(new URL("index.json", dir)));
  const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64");
  const server = createServer((req, res) => {
    const json = data => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
    if (req.url === "/index.json") return json(index);
    if (req.url === "/" + pkg.name) return json({
      name: pkg.name, "dist-tags": { latest: pkg.version },
      versions: { [pkg.version]: { ...pkg, dist: { tarball: base + "/plugin.tgz", integrity } } },
    });
    if (req.url === "/plugin.tgz") return res.end(tgz);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  index.plugins[0].versions[0].source.registry = base + "/";
  return { server, url: base + "/index.json", pkg };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await serveMarket(Number(process.env.PORT || 3437));
  console.log("在 DSH 插件 → 发现 → 添加索引源中粘贴 " + url + "\n安装后可按 Ctrl+C 关闭本机索引。");
}
