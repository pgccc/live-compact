/** Lexical hints only. A lookup needs an explicit symbol, or two independent
 * concepts in a declaration name. Never evaluate archived code. */
const concepts: [RegExp, string][] = [
  [/查找|检索|搜索|\b(?:find|search|lookup)\b/i, "search find lookup locate bisect"],
  [/最近|最接近|邻近|就近|\b(?:nearest|closest)\b/i, "closest near nearest proximity distance center"],
  [/索引|下标|\bindex\b/i, "index offset position"],
  [/排序|有序|升序|降序|\bsort(?:ed|ing)?\b/i, "sort sorted order ascending descending"],
  [/合并|拼接|\b(?:merge|join)\b/i, "merge join concat combine"],
  [/去重|唯一|\b(?:unique|duplicate)\b/i, "unique dedup distinct deduplicate"],
  [/解析|\bpars(?:e|es|ing)\b/i, "parse parser decode"],
  [/格式化|序列化|\b(?:format|serialize)\b/i, "format serialize stringify"],
  [/字符串|文本|\b(?:string|text)\b/i, "string str text"],
  [/样式|\b(?:styles?|css)\b/i, "style styles css"],
  [/日期|时间|\b(?:date|time)\b/i, "date time timestamp"],
  [/校验|验证|\b(?:validate|check)\b/i, "validate verify check valid"],
  [/缓存|\bcach(?:e|ing)\b/i, "cache cached memoize"],
  [/过期|超时|\b(?:expire|timeout)\b/i, "expiry expire expired timeout ttl"],
  [/重试|\bretr(?:y|ies)\b/i, "retry retries backoff"],
  [/请求|\brequest\b/i, "request fetch http"],
  [/分隔|拆分|分割|\bsplit\b/i, "split tokenize divide"],
  [/边界|限制|截断|\b(?:clamp|limit)\b/i, "clamp bound limit truncate"],
];

export function functionQuery(text: string, keys: string[], previous: string) {
  if (/原行|逐字|完整一行|原样|所在[的哪]?行|\b(?:verbatim|exact line|line number)\b/i.test(text)) return;
  if (!/函数|方法|实现|调用链|根因|定位|为什么|为何|返回|\b(?:function|method|implementation|why|returns?|diagnose|how does)\b/i.test(text)) return;
  const names = keys.filter(key => /^[a-zA-Z_$]/.test(key));
  const hints = concepts.filter(([pattern]) => pattern.test(text)).map(([,words]) => words.split(" "));
  // Calls in example input (e.g. a template expression) are weak hints.
  if (hints.length < 2) for (const match of text.matchAll(/\b([a-zA-Z_$][\w$]{1,79})\s*\(/g)) names.push(match[1]!);
  if (!names.length && hints.length < 2 && /(?:这|该|上面|刚才|上述|之前)(?:个|一|的)?(?:函数|方法)|\b(?:this|that|previous) (?:function|method)\b/i.test(text)) {
    const prior = previous.slice(0, 4096);
    const refs = new Set([...prior.matchAll(/`([a-zA-Z_$][\w$]{1,79})`|\b([a-zA-Z_$][\w$]{1,79})\s*\(|\b([a-z]+[A-Z][\w$]*)/g)].map(m => m[1] ?? m[2] ?? m[3]!));
    if (refs.size === 1) names.push(...refs);
  }
  if (!names.length && hints.length < 2) return;
  return { names: new Set(names), hints };
}

type Query = NonNullable<ReturnType<typeof functionQuery>>;
type Definition = { name: string; at: number; kind: "function" | "def" | "value"; indent: number };
const definition = /^(?:export\s+)?(?:default\s+)?(?:pub\s+)?(?:async\s+)?(?:(function\b\s*\*?|def\b|fn\b|func\b)\s*([a-zA-Z_$][\w$]*)\s*\(|(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*)/;
const alias = /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*([\w$]+)(?:\([^()]*\))?(?:\.([\w$]+))?\s*;?$/;

/** Stay within a single tool output. Partial reads, unusually long lines and
 * sibling definitions are boundaries, even if the closing brace is missing. */
function body(lines: string[], def: Definition, limit = 48) {
  const first = lines[def.at]!;
  const block = [first];
  if (def.kind === "value" && !/(?:=>|function\b.*\))\s*\{\s*$/.test(first)) return block;
  if (def.kind !== "def" && !/\{\s*$/.test(first)) return block;
  for (let i = def.at + 1; i < Math.min(lines.length, def.at + 1 + limit); i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    if (line.length > 320) break;
    if (trimmed && line.length - trimmed.length <= def.indent) {
      if (def.kind !== "def" && /^\}\s*;?\s*$/.test(trimmed)) block.push(line);
      break;
    }
    block.push(line);
  }
  while (block.length > 1 && !block.at(-1)!.trim()) block.pop();
  return block;
}

export class FunctionSource {
  private readonly definitions = new Map<string, Definition[]>();
  constructor(private readonly lines: string[]) {
    for (let at = 0; at < lines.length; at++) {
      const line = lines[at]!;
      if (line.length > 320) continue;
      const trimmed = line.trimStart();
      const match = definition.exec(trimmed);
      if (!match) continue;
      const name = match[2] ?? match[3]!;
      const entries = this.definitions.get(name) ?? [];
      if (entries.length < 48) entries.push({name, at, indent:line.length - trimmed.length,
        kind: !match[1] ? "value" : match[1] === "def" ? "def" : "function"});
      this.definitions.set(name, entries);
    }
  }

  find(q: Query) {
    let best: { def: Definition; relevance: number } | undefined;
    let tied = false;
    for (const [name, defs] of this.definitions) {
      const exact = q.names.has(name);
      if (!exact && (q.names.size || q.hints.length < 2)) continue;
      const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
      const count = q.hints.filter(group => group.some(word => words.includes(word))).length;
      if (!exact && count < 2) continue;
      for (const def of defs) {
        const line = this.lines[def.at]!.trim();
        // Prefer a specific callable over a factory result with the same
        // number of matching concepts. An unresolved alias must not mask a
        // definition later in the same tool output.
        let concrete = true;
        if (def.kind === "value" && !/(?:=>|\bfunction\b)/.test(line)) {
          const link = alias.exec(line);
          if (!link || !this.definitions.get(link[1]!)?.some(d => d.kind !== "value")) continue;
          concrete = !!link[2];
        }
        const relevance = exact ? 100 : count + (concrete ? 0.5 : 0);
        if (!best || best.relevance < relevance) {
          best = {def, relevance};
          tied = false;
        } else if (best.relevance === relevance && best.def.name !== name) {
          tied = true;
        }
      }
    }
    if (!best) return;
    const parts: { at: number; lines: string[] }[] = [];
    const append = (def: Definition) => {
      const lines = body(this.lines, def);
      parts.push({at:def.at, lines});
      return lines;
    };
    const root = best.def;
    const link = root.kind === "value" && alias.exec(this.lines[root.at]!.trim());
    let target = root;
    let scope: { at: number; lines: string[] } | undefined;
    if (link) {
      const factory = this.definitions.get(link[1]!)?.find(d => d.kind !== "value");
      if (!factory) return;
      const member = link[2];
      const setup = member ? body(this.lines, factory, 160) : [];
      const end = factory.at + setup.length;
      const method = member && this.definitions.get(member)?.find(d => d.at > factory.at && d.at < end);
      if (member && !method) return;
      append(root);
      target = method || factory;
      if (method) scope = {at:factory.at, lines:setup};
    }
    const block = append(target);
    // Keep closure setup before helper bodies. Separate spans preserve original
    // line numbers when documentation comments would consume the entire budget.
    if (scope) {
      const setup = scope.lines;
      const boundary = setup.findIndex((line,i) => i > 0 && /^\s*(?:function|def|fn)\b/.test(line));
      for (let i = 0; i < boundary && parts.length < 5; i++) {
        if (!setup[i]!.trim() || /^\s*(?:\/\/|#)/.test(setup[i]!)) continue;
        const start = i;
        while (i + 1 < boundary && setup[i+1]!.trim() && !/^\s*(?:\/\/|#)/.test(setup[i+1]!)) i++;
        parts.push({ at:scope.at + start, lines:setup.slice(start, i + 1) });
      }
    }
    // Include direct local helpers and constants only. Do not recursively expand
    // generic names, shadowed variables or references into a different file.
    const helpers = (source: string, owner: Definition, start: number, end: number) => {
      // Property names such as items.length are not references to a local
      // variable named length. Stay inside the enclosing factory if known.
      for (const match of source.matchAll(/(?<![\w$.])[a-zA-Z_$][\w$]*/g)) {
        if (parts.length >= 6) break;
        const entries = this.definitions.get(match[0]);
        if (entries?.length !== 1) continue;
        const other = entries[0]!;
        if (other.indent !== owner.indent || other.at < start || other.at >= end || Math.abs(other.at - owner.at) > 128) continue;
        if (parts.some(p => other.at >= p.at && other.at < p.at + p.lines.length)) continue;
        append(other);
      }
    };
    helpers(block.join("\n"), target, scope?.at ?? 0, scope ? scope.at + scope.lines.length : this.lines.length);
    if (scope) {
      const args = this.lines[root.at]!.match(/\(([^()]*)\)/)?.[1];
      if (args) helpers(args, root, 0, this.lines.length);
    }
    // The identifier bound at the call site can differ from both the factory
    // and its inner method. Keep it attached to the originating declaration.
    return {relevance: best.relevance, parts, target: target.at, binding: tied ? undefined : root.name};
  }
}
