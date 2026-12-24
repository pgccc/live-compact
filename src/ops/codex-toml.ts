function parseTomlStringAssign(line: string): { key: string; value: string; indent: string } | null {
  const m = line.match(
    /^([ \t]*)(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')[ \t]*(?:#.*)?$/,
  );
  if (!m) return null;
  const indent = m[1] ?? "";
  const key = (m[2] ?? m[3] ?? m[4])!;
  const value = m[5] !== undefined ? m[5].replaceAll('\\"', '"').replaceAll("\\\\", "\\") : (m[6] ?? "");
  return { key, value, indent };
}

function parseTomlTableHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[")) return null;
  const end = trimmed.indexOf("]");
  if (end < 0) return null;
  const raw = trimmed.slice(1, end).trim();
  return raw
    .split(".")
    .map((seg) => {
      const s = seg.trim();
      if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        return s.slice(1, -1);
      }
      return s;
    })
    .join(".");
}

function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Section-aware line-by-line inspection of the Codex TOML configuration.
 */
export function inspectCodexToml(toml: string): {
  openaiBaseUrl: string | null;
  magpieBaseUrl: string | null;
  hasLiveCompactMcp: boolean;
  hasInlineMcpServersTable: boolean;
} {
  let section = "";
  let openaiBaseUrl: string | null = null;
  let magpieBaseUrl: string | null = null;
  let hasLiveCompactMcp = false;
  let hasInlineMcpServersTable = false;

  for (const line of toml.split(/\r?\n/)) {
    const header = parseTomlTableHeader(line);
    if (header !== null) {
      section = header;
      if (section === "mcp_servers.live_compact" || section.startsWith("mcp_servers.live_compact.")) {
        hasLiveCompactMcp = true;
      }
      continue;
    }
    const codePart = stripTomlInlineComment(line);
    if (
      section === "mcp_servers" &&
      /^[ \t]*(?:"live_compact"|'live_compact'|live_compact)[ \t]*(?:=|\.)/.test(codePart)
    ) {
      hasLiveCompactMcp = true;
    } else if (section === "") {
      if (
        /^[ \t]*(?:"mcp_servers"|'mcp_servers'|mcp_servers)[ \t]*\.[ \t]*(?:"live_compact"|'live_compact'|live_compact)[ \t]*(?:=|\.)/.test(
          codePart,
        )
      ) {
        hasLiveCompactMcp = true;
      } else if (/^[ \t]*(?:"mcp_servers"|'mcp_servers'|mcp_servers)[ \t]*=[ \t]*\{/.test(codePart)) {
        hasInlineMcpServersTable = true;
        if (/(?:^|[{,\s])(?:"live_compact"|'live_compact'|live_compact)[ \t]*=/.test(codePart)) {
          hasLiveCompactMcp = true;
        }
      }
    }
    const assign = parseTomlStringAssign(line);
    if (!assign) continue;
    if (section === "" && assign.key === "openai_base_url" && openaiBaseUrl === null) {
      openaiBaseUrl = assign.value;
    } else if (section === "model_providers.magpie" && assign.key === "base_url" && magpieBaseUrl === null) {
      magpieBaseUrl = assign.value;
    }
  }

  return { openaiBaseUrl, magpieBaseUrl, hasLiveCompactMcp, hasInlineMcpServersTable };
}

export function patchCodexToml(
  src: string,
  proxyOrigin: string,
  nodePath: string,
  cliEntryPath: string,
): { text: string; addedMcp: boolean } {
  const codexEndpoint = `${proxyOrigin}/backend-api/codex`;
  const v1Endpoint = `${proxyOrigin}/v1`;
  const lines = src.length > 0 ? src.split(/\r?\n/) : [];
  const inspected = inspectCodexToml(src);

  let section = "";
  let replacedTopBase = false;

  const outLines: string[] = [];
  for (const line of lines) {
    const header = parseTomlTableHeader(line);
    if (header !== null) {
      section = header;
      outLines.push(line);
      continue;
    }

    const assign = parseTomlStringAssign(line);
    if (assign && section === "" && assign.key === "openai_base_url" && !replacedTopBase) {
      outLines.push(`${assign.indent}openai_base_url = ${JSON.stringify(codexEndpoint)}`);
      replacedTopBase = true;
      continue;
    }
    if (assign && section === "model_providers.magpie" && assign.key === "base_url") {
      outLines.push(`${assign.indent}base_url = ${JSON.stringify(v1Endpoint)}`);
      continue;
    }

    outLines.push(line);
  }

  if (!replacedTopBase) {
    outLines.unshift(`openai_base_url = ${JSON.stringify(codexEndpoint)}`);
  }

  let addedMcp = false;
  if (!inspected.hasLiveCompactMcp) {
    addedMcp = true;
    // Append at EOF so we never hijack inline keys under an existing [mcp_servers] parent table
    while (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
    if (outLines.length > 0) outLines.push("");
    outLines.push(
      "[mcp_servers.live_compact]",
      `command = ${JSON.stringify(nodePath)}`,
      `args = [${JSON.stringify(cliEntryPath)}, "mcp"]`,
    );
  }

  const joined = outLines.join("\n");
  return { text: joined.endsWith("\n") ? joined : `${joined}\n`, addedMcp };
}

export function revertCodexTomlSurgically(
  src: string,
  originalValues: Record<string, string | null>,
  addedMcp: boolean,
): string {
  const lines = src.split(/\r?\n/);
  const outLines: string[] = [];
  let section = "";
  let skippingMcp = false;

  for (const line of lines) {
    const header = parseTomlTableHeader(line);
    if (header !== null) {
      section = header;
      if (
        addedMcp &&
        (section === "mcp_servers.live_compact" || section.startsWith("mcp_servers.live_compact."))
      ) {
        skippingMcp = true;
        continue;
      }
      if (skippingMcp) skippingMcp = false;
      outLines.push(line);
      continue;
    }

    if (skippingMcp) continue;

    const assign = parseTomlStringAssign(line);
    if (assign && section === "" && assign.key === "openai_base_url") {
      const origOpenai = originalValues.openaiBaseUrl;
      if (origOpenai) {
        outLines.push(`${assign.indent}openai_base_url = ${JSON.stringify(origOpenai)}`);
      }
      continue;
    }
    if (assign && section === "model_providers.magpie" && assign.key === "base_url") {
      const origMagpie = originalValues.magpieBaseUrl;
      if (origMagpie) {
        outLines.push(`${assign.indent}base_url = ${JSON.stringify(origMagpie)}`);
      }
      continue;
    }

    outLines.push(line);
  }

  const joined = outLines.join("\n");
  return joined.endsWith("\n") ? joined : `${joined}\n`;
}
