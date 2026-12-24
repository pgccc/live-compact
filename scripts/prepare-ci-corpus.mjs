// Extract verified public source packages as data. Never install or run their code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "./paired-corpus.json" with { type: "json" };

const root = mkdtempSync(join(tmpdir(), "lc-corpus-"));
try {
  for (const [project, spec] of Object.entries(manifest)) {
    const cached = join(".build/paired/source", project + ".pkg");
    const archive = existsSync(cached) ? cached : join(root, project + ".pkg");
    if (archive !== cached) execFileSync("curl", ["--proto", "=https", "--fail", "--location",
      "--retry", "3", "--max-time", "90", "-o", archive, spec.url]);
    const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (hash !== spec.sha256) throw Error("Archive checksum mismatch for " + project);
    const dest = join(root, project);
    if (project === "gin") {
      execFileSync("unzip", ["-q", archive, "-d", root]);
      renameSync(join(root, "github.com/gin-gonic/gin@v" + spec.version), dest);
    } else {
      mkdirSync(dest);
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", dest]);
    }
  }
  execFileSync(process.execPath, ["scripts/paired-prepare.mjs", root, ".build/paired/corpus"], {stdio: "inherit"});
} finally {
  rmSync(root, {recursive: true, force: true});
}
