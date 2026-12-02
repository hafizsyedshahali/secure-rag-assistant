// OpenAI-compatible provider: any chat completions API with streaming (LLM_BASE_URL, LLM_MODEL),
// fetch only, no SDK. The key goes in the Authorization header only.
//
// Cost: every call reports its cost through onCost exactly once, from the returned token usage
// and the configured prices. A call that started but ended without usage figures (timeout,
// cut-off stream) is charged the most one answer can cost, so the daily budget never
// under-counts. A call rejected before it started (402, 429, 5xx, network) costs nothing.

import { maxAnswerUsd, MAX_OUTPUT_TOKENS, PROVIDER_LIMITS, TEMPERATURE, type Prices } from '../config.ts';
import { streamCompatible, type CompatUsage } from './openai-compat.ts';
import { costUsd } from './pricing.ts';
import type { ChatProvider, StreamOptions, StreamStats } from './types.ts';

/** Request body (exported for tests). No tools, no functions: the model can only return text. */
export function compatBody(model: string, systemInstruction: string, userMessage: string) {
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: userMessage },
    ],
    temperature: TEMPERATURE,
    max_tokens: MAX_OUTPUT_TOKENS,
  };
}

export interface CompatConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  prices: Prices;
}

export function compatProvider(c: CompatConfig, onCost: (usd: number) => void, fetchImpl: typeof fetch = fetch): ChatProvider {
  const limits = PROVIDER_LIMITS.compat;
  return {
    id: 'compat',
    async *stream(systemInstruction: string, userMessage: string, stats: StreamStats, { deadline }: StreamOptions) {
      let started = false;
      let usage: CompatUsage | null = null;
      try {
        yield* streamCompatible({
          url: `${c.baseUrl}/chat/completions`,
          headers: { authorization: `Bearer ${c.apiKey}` },
          body: compatBody(c.model, systemInstruction, userMessage),
          fetchImpl,
          deadline,
          firstTextMs: limits.firstTextMs,
          totalMs: limits.totalMs,
          stats,
          onStarted: () => {
            started = true;
          },
          onUsage: (u) => {
            usage = u;
          },
        });
      } finally {
        const cost = usage ? costUsd(c.prices, usage) : null;
        const usd = cost ?? (started ? maxAnswerUsd(c.prices) : 0);
        if (usd > 0) stats.cost = usd;
        onCost(usd);
      }
    },
  };
}
