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
  const clean = path.split("?")[0] || "";
  if (clean.endsWith("/messages") || clean.includes("/v1/messages")) return "anthropic";
  if (clean.endsWith("/responses") || clean.includes("/responses")) return "responses";
  if (clean.endsWith("/chat/completions") || clean.includes("/chat/completions")) return "chat";
  if (clean.includes(":generateContent") || clean.includes(":streamGenerateContent")) return "gemini";
  return null;
}

export { anthropicAdapter, responsesAdapter, chatAdapter, geminiAdapter };
