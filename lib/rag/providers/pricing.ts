// Cost of one answer from the token usage the provider returns and the configured prices.

import type { Prices } from '../config.ts';
import type { CompatUsage } from './openai-compat.ts';

/**
 * Cost in USD. Cached prompt tokens are charged at the full input price (this over-counts for
 * providers that discount them, which is the safe side). Null when the provider sent no figures.
 */
export function costUsd(prices: Prices, usage: CompatUsage): number | null {
  const prompt = usage.prompt_tokens ?? (usage.prompt_cache_hit_tokens ?? 0) + (usage.prompt_cache_miss_tokens ?? 0);
  const out = usage.completion_tokens;
  if (usage.prompt_tokens === undefined && out === undefined && prompt === 0) return null;
  return (prompt * prices.input + (out ?? 0) * prices.output) / 1_000_000;
}

/** USD as whole micro-dollars (what Redis counts), rounded up so the budget never under-counts. */
export function toMicroUsd(usd: number): number {
  return Math.ceil(usd * 1_000_000);
}
