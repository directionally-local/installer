import { parseUsage, type Usage } from "./quota.js";

const validCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Inferact alone also reports cache hits as a top-level counter. Never change the wire object. */
export function parseInferactUsage(value: unknown): Usage | undefined {
  if (!value || typeof value !== "object") return parseUsage(value);
  const usage = value as { prompt_tokens_details?: { cached_tokens?: unknown } | null; prompt_cache_hit_tokens?: unknown };
  if (validCount(usage.prompt_tokens_details?.cached_tokens) || !validCount(usage.prompt_cache_hit_tokens)) return parseUsage(value);
  return parseUsage({
    ...value,
    prompt_tokens_details: {
      ...(usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object" ? usage.prompt_tokens_details : {}),
      cached_tokens: usage.prompt_cache_hit_tokens,
    },
  });
}
