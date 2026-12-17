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
    const path = url.pathname.replace(/(?:\/backend-api\/codex|\/v1)?\/responses\/?$/, "/v1/models");
    if (path === url.pathname) return null;
    return this.fromCatalog(url.origin + path, model);
  }

  // DSH exposes a provider name, not the original HTTP request. Only use the
  // local Magpie catalog. A model identifier is a map key, never a URL.
  async magpie(route: { provider: string; model: string }): Promise<ModelPrices | null> {
    if (route.provider !== "magpie" || !route.model) return null;
    return this.fromCatalog("http://127.0.0.1:3425/v1/models", route.model);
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
