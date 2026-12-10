import type { ProviderId } from "./types.js";

export const models: Record<ProviderId, string[]> = {
  openai: ["gpt-4.1-mini", "gpt-4o-mini", "gpt-4.1"],
  anthropic: [
    "claude-haiku-4-5-20251001",
    "claude-sonnet-4-5-20250929",
    "claude-3-7-sonnet-20250219",
    "claude-3-5-haiku-20241022",
  ],
};
