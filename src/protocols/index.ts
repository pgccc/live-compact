import { anthropicAdapter } from "./anthropic.js";
import { chatAdapter } from "./chat.js";
import { geminiAdapter } from "./gemini.js";
import { responsesAdapter } from "./responses.js";
import type { ProtocolAdapter, ProtocolKind } from "../core/types.js";

const ADAPTERS: Record<ProtocolKind, ProtocolAdapter> = {
  anthropic: anthropicAdapter,
  responses: responsesAdapter,
  chat: chatAdapter,
  gemini: geminiAdapter,
};

export function getProtocolAdapter(protocol: ProtocolKind): ProtocolAdapter {
  return ADAPTERS[protocol];
}

export function detectProtocolFromPath(path: string): ProtocolKind | null {
  // Match the generation endpoint as the terminal segment only, so auxiliary
  // subpaths such as /v1/messages/count_tokens or /v1/responses/compact are
  // forwarded untouched instead of being rewritten as generation requests.
  const clean = (path.split("?")[0] || "").replace(/\/+$/, "");
  if (clean.endsWith("/messages")) return "anthropic";
  if (clean.endsWith("/responses")) return "responses";
  if (clean.endsWith("/chat/completions")) return "chat";
  if (clean.endsWith(":generateContent") || clean.endsWith(":streamGenerateContent")) return "gemini";
  return null;
}

export { anthropicAdapter, responsesAdapter, chatAdapter, geminiAdapter };
