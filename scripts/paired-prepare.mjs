import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import corpus from "./paired-corpus.json" with { type: "json" };
import { projects, verifyReads } from "./paired-fixture.mjs";

// Read the fixed ranges directly, without loading any code from the unpacked archives.
function sourceReads(root, project) {
  const dir = realpathSync(join(root, project));
  const files = new Map();
  function source(name) {
    if (!files.has(name)) {
      const path = realpathSync(join(dir, name));
      const local = relative(dir, path);
      if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
        throw new Error("Source escapes project directory: " + name);
      }
      files.set(name, readFileSync(path, "utf8").replace(/\r\n?/g, "\n"));
    }
    return files.get(name);
  }
  return corpus[project].reads.map(({ cmd }) => {
    if (cmd.startsWith("cat ")) return [cmd, cmd.slice(4).split(" ").map(source).join("")];
    const match = /^sed -n '(\d+),(\d+)p' (\S+)$/.exec(cmd);
    if (!match) throw new Error("Unsupported command label: " + cmd);
    const [, start, end, name] = match;
    const lines = source(name).split(/(?<=\n)/);
    return [cmd, lines.slice(Number(start) - 1, Number(end)).join("")];
  });
}

const [root, output] = process.argv.slice(2);
if (!root || !output || process.argv.length !== 4) {
  throw new Error("Usage: node scripts/paired-prepare.mjs <unpacked-root> <corpus-dir>");
}

// Validate every input and existing output before publishing new files.
const pending = new Map();
for (const project of projects) {
  const reads = sourceReads(root, project);
  verifyReads(project, reads);
  const path = join(output, project + ".reads.json");
  if (existsSync(path)) verifyReads(project, JSON.parse(readFileSync(path, "utf8")));
  else pending.set(path, reads);
}
mkdirSync(output, { recursive: true });
for (const [path, reads] of pending) writeFileSync(path, JSON.stringify(reads), { flag: "wx" });
console.log("Verified " + projects.length + " projects in " + output);
