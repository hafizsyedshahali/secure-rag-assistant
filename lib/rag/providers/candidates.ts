// Builds the provider candidates for one question, in CHAT_PROVIDER_ORDER. Each one checks its
// configuration and budget only when its turn comes (see answerWithProviders).

import { compatBaseUrl, compatModel, compatPrices, geminiChatModel, maxAnswerUsd, type ProviderId } from '../config.ts';
import { canSpend, type BudgetEnv } from './budget.ts';
import { compatProvider } from './compat.ts';
import { geminiProvider } from './gemini.ts';
import type { Candidate } from './index.ts';

export interface CandidateEnv extends BudgetEnv {
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_PRICE_INPUT_PER_M?: string;
  LLM_PRICE_OUTPUT_PER_M?: string;
  GEMINI_API_KEY?: string;
  GEMINI_CHAT_MODEL?: string;
}

export interface CandidateOptions {
  order: ProviderId[];
  env: CandidateEnv;
  /** Receives the cost of each paid call (USD), to be added to the daily budget. */
  onCost: (usd: number) => void;
  /** Replaceable in tests. */
  fetchImpl?: typeof fetch;
  checks?: { canSpend?: typeof canSpend };
}

export function buildCandidates(o: CandidateOptions): Candidate[] {
  const f = o.fetchImpl ?? fetch;
  const spend = o.checks?.canSpend ?? canSpend;
  const make: Record<ProviderId, Candidate> = {
    compat: {
      id: 'compat',
      async prepare() {
        const apiKey = o.env.LLM_API_KEY;
        if (!apiKey) return { skip: 'no-key' };
        const baseUrl = compatBaseUrl(o.env.LLM_BASE_URL);
        const model = compatModel(o.env.LLM_MODEL);
        // No prices, no call: an answer that cannot be costed is never requested.
        const prices = compatPrices(o.env.LLM_PRICE_INPUT_PER_M, o.env.LLM_PRICE_OUTPUT_PER_M);
        if (!baseUrl || !model || !prices) return { skip: 'model' };
        const check = await spend(maxAnswerUsd(prices), o.env);
        if (check !== 'ok') return { skip: check };
        return compatProvider({ baseUrl, apiKey, model, prices }, o.onCost, f);
      },
    },
    gemini: {
      id: 'gemini',
      async prepare() {
        const key = o.env.GEMINI_API_KEY;
        if (!key) return { skip: 'no-key' };
        return geminiProvider(key, geminiChatModel(o.env.GEMINI_CHAT_MODEL), f);
      },
    },
  };
  return o.order.map((id) => make[id]);
}
