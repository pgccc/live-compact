import { isLocalHost } from "../core/tokens.js";
import { estimateCharge } from "../core/model-prices.js";
import type { ModelPrices } from "../core/types.js";

function price(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n;
}

export function parseCatalog(raw: unknown): Map<string, ModelPrices> {
  const result = new Map<string, ModelPrices>();
  const data = (raw as {data?: unknown} | null)?.data;
  if (!Array.isArray(data)) return result;
  for (const item of data) {
    if (typeof item?.id !== "string") continue;
    const input = price(item.pricing?.prompt);
    const cached = price(item.pricing?.input_cache_read);
    const output = price(item.pricing?.completion);
    if (!input || cached === undefined || cached > input || output === undefined ||
        !Number.isFinite(output / input)) continue;
    const contextWindow = price(item.context_length ?? item.context_window ?? item.contextWindow);
    result.set(item.id, {input, cached, output,
      ...(contextWindow && Number.isSafeInteger(contextWindow) ? {contextWindow} : {})});
  }
  return result;
}

// Query only the selected upstream. Never copy the model request, its headers,
// credentials, query string or redirects into the separate catalog request.
async function loadCatalog(url: string): Promise<Map<string, ModelPrices>> {
  const res = await fetch(url, {redirect:"error", signal:AbortSignal.timeout(1200)});
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    return new Map();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) return new Map();
    chunks.push(Buffer.from(chunk));
  }
  return parseCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export class GatewayPrices {
  private readonly entries = new Map<string, {expires:number; data:Promise<Map<string, ModelPrices>>}>();

  async lookup(target: string, model: string): Promise<ModelPrices | null> {
    const url = new URL(target);
    if (url.protocol !== "https:" || isLocalHost(url.hostname) || url.username || url.password) return null;
    const path = url.pathname.replace(/(?:\/backend-api\/codex|\/v1)?\/(?:responses|chat\/completions|messages)\/?$/, "/v1/models");
    if (path === url.pathname) return null;
    return this.fromCatalog(url.origin + path, model);
  }

  private async fromCatalog(key: string, model: string): Promise<ModelPrices | null> {
    let entry = this.entries.get(key);
    if (!entry || entry.expires <= Date.now()) {
      const next = { expires:Date.now()+900_000, data:loadCatalog(key).catch(() => new Map<string,ModelPrices>()) };
      void next.data.then(map => { if (!map.size) next.expires = Date.now()+60_000; });
      if (this.entries.size >= 16) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(key, next);
      entry = next;
    }
    return (await entry.data).get(model) ?? null;
  }
}

/** Per-token catalog rates. Never infer missing cache counts or price another route. */
export function responseCostUSD(reply: unknown, model?: string, quote?: ModelPrices | null) {
  if (!quote || !model || !reply || typeof reply !== "object") return;
  type ResponseData = { model?: string; status?: string; usage?: {
    input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number };
    prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number; cache_read_input_tokens?: number;
    cache_write_input_tokens?: number; cache_creation_input_tokens?: number;
  }};
  const root = reply as ResponseData & {response?: ResponseData};
  const response = root.response ?? root;
  if ((response.model !== undefined && response.model !== model) ||
      (response.status !== undefined && response.status !== "completed")) return;
  const gemini = (response as {usageMetadata?: Record<string, unknown>}).usageMetadata;
  if (gemini) {
    const {promptTokenCount, cachedContentTokenCount, candidatesTokenCount, thoughtsTokenCount = 0} = gemini;
    if (typeof promptTokenCount !== "number" || typeof cachedContentTokenCount !== "number" ||
        typeof candidatesTokenCount !== "number" || typeof thoughtsTokenCount !== "number") return;
    return estimateCharge(quote, promptTokenCount, cachedContentTokenCount, candidatesTokenCount + thoughtsTokenCount, model);
  }
  const usage = response.usage;
  if (!usage || usage.cache_write_input_tokens || usage.cache_creation_input_tokens) return;
  const cached = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens;
  const input = usage.cache_read_input_tokens !== undefined && typeof usage.input_tokens === "number"
    ? usage.input_tokens + usage.cache_read_input_tokens : usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  if (input === undefined || output === undefined || cached === undefined || cached > input ||
      ![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  return estimateCharge(quote, input, cached, output, model);
}

/** A gateway can route to an offer different from the catalog. Keep sources disjoint. */
export function responseCharge(reply: unknown, model?: string, quote?: ModelPrices | null) {
  const root = reply as {response?: {usage?: {cost_usd?: unknown}}; usage?: {cost_usd?: unknown}} | undefined;
  const cost = (root?.response ?? root)?.usage?.cost_usd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) return {reportedUSD: cost};
  const estimatedUSD = responseCostUSD(reply, model, quote);
  return estimatedUSD === undefined ? {} : {estimatedUSD};
}
