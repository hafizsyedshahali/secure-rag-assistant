// Settings for the assistant. No secrets here: keys come from environment variables.
// Deployment-specific values (the subject, fixed replies, links, canary, global cap) live in
// config/assistant.ts, your private copy of config/assistant.example.ts.

import { DEFAULT_ALLOWED_ORIGINS as DEFAULT_ORIGINS } from '../../config/assistant.ts';

export {
  ALLOWED_EMAILS,
  ALLOWED_LINKS,
  ANSWERS,
  CANARY,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DAILY_USD,
  GLOBAL_DAILY_CAP,
  IDENTITY,
  LEAK_WINDOW_WORDS,
  MENTIONABLE_DOMAINS,
  MIXED_NOTE,
  PUBLIC_EMAIL,
  STARTERS,
  SUBJECT,
} from '../../config/assistant.ts';

// ─── Chat providers ───────────────────────────────────────────────────────────
// Tried in CHAT_PROVIDER_ORDER (default "compat,gemini"):
// - compat: any OpenAI-compatible chat completions API (LLM_BASE_URL, LLM_MODEL), paid per token,
//   with a daily USD budget. It is called only when its prices are configured.
// - gemini: the Gemini API (GEMINI_CHAT_MODEL), also used for embeddings.

export const PROVIDER_IDS = ['compat', 'gemini'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const DEFAULT_PROVIDER_ORDER: readonly ProviderId[] = ['compat', 'gemini'];

/** CHAT_PROVIDER_ORDER as known provider ids, duplicates removed; unset, empty or nothing valid = the default. */
export function providerOrder(value: string | undefined = process.env.CHAT_PROVIDER_ORDER): ProviderId[] {
  const names = (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ProviderId => (PROVIDER_IDS as readonly string[]).includes(s));
  const unique = [...new Set(names)];
  return unique.length ? unique : [...DEFAULT_PROVIDER_ORDER];
}

export const DEFAULT_GEMINI_CHAT_MODEL = 'gemini-3.5-flash-lite';

/** The Gemini chat model from GEMINI_CHAT_MODEL if it is a valid Gemini model name, otherwise the default. */
export function geminiChatModel(value: string | undefined = process.env.GEMINI_CHAT_MODEL): string {
  const name = value?.trim();
  return name && /^gemini-[a-z0-9][a-z0-9.-]{0,60}$/.test(name) ? name : DEFAULT_GEMINI_CHAT_MODEL;
}

/** The OpenAI-compatible model id from LLM_MODEL, or null when it is missing or malformed. */
export function compatModel(value: string | undefined = process.env.LLM_MODEL): string | null {
  const name = value?.trim();
  return name && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/.test(name) ? name : null;
}

/** LLM_BASE_URL: https only (http only for localhost), no credentials, no query or fragment. Null otherwise. */
export function compatBaseUrl(value: string | undefined = process.env.LLM_BASE_URL): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, '');
}

export interface Prices {
  /** USD per 1 million input tokens. */
  input: number;
  /** USD per 1 million output tokens. */
  output: number;
}

/**
 * LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M as numbers, or null when either is missing or
 * invalid. A model without prices is never called: an answer that cannot be costed is never requested.
 */
export function compatPrices(input = process.env.LLM_PRICE_INPUT_PER_M, output = process.env.LLM_PRICE_OUTPUT_PER_M): Prices | null {
  const parse = (v: string | undefined) => (v !== undefined && /^\d{1,3}(\.\d{1,6})?$/.test(v.trim()) ? Number(v.trim()) : null);
  const i = parse(input);
  const o = parse(output);
  return i === null || o === null ? null : { input: i, output: o };
}

/** Most prompt tokens one question can use (instructions, five chunks, history, question). */
export const MAX_PROMPT_TOKENS = 8_000;

/** Most one answer can cost at these prices: MAX_PROMPT_TOKENS input and MAX_OUTPUT_TOKENS output. */
export function maxAnswerUsd(p: Prices): number {
  return (MAX_PROMPT_TOKENS * p.input + MAX_OUTPUT_TOKENS * p.output) / 1_000_000;
}

/** Upper bound for LLM_DAILY_USD_BUDGET, so a typo ("250") cannot open the budget wide. */
export const MAX_DAILY_USD = 5;

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const EMBEDDING_DIMENSIONS = 768;
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

// ─── Generation ───────────────────────────────────────────────────────────────
export const TEMPERATURE = 0.2;
/** Output tokens per answer (Gemini's minimal thinking included). Answers are also capped by MAX_ANSWER_CHARS. */
export const MAX_OUTPUT_TOKENS = 800;
export const THINKING_LEVEL: 'minimal' | 'low' = 'minimal';

/**
 * Time limits per provider. firstTextMs: answer text must start within this time; totalMs: the
 * whole answer. All attempts together must finish within ANSWER_DEADLINE_MS.
 */
export const PROVIDER_LIMITS: Record<ProviderId, { firstTextMs: number; totalMs: number }> = {
  compat: { firstTextMs: 8_000, totalMs: 20_000 },
  gemini: { firstTextMs: 25_000, totalMs: 25_000 },
};
/** Everything after the request arrived must finish within this time, inside the route's maxDuration (60 s). */
export const ANSWER_DEADLINE_MS = 55_000;
/** A fallback provider is not started with less time than this left (the visitor gets "busy" instead). */
export const MIN_FALLBACK_MS = 8_000;
export const EMBEDDING_TIMEOUT_MS = 8_000;
/** Hard cap on the answer length sent to the browser, whatever the model returns. */
export const MAX_ANSWER_CHARS = 2_000;

// ─── Retrieval ────────────────────────────────────────────────────────────────
export const TOP_K = 5;
/**
 * Minimum cosine similarity for a chunk to be sent to the model. Deliberately low, so informal
 * or misspelt questions still find their chunks; below it the model is not called at all.
 * Tune it on your own knowledge base.
 */
export const MIN_SIMILARITY = 0.6;
/** Weight of the keyword (BM25) score, normalised to 0..1, added to the cosine score. */
export const KEYWORD_WEIGHT = 0.15;
/** A strong keyword match (exact or typo-corrected) lets a chunk through below MIN_SIMILARITY. */
export const KEYWORD_RESCUE_SIMILARITY = 0.52;
export const KEYWORD_RESCUE_SCORE = 0.6;

// ─── Input limits ─────────────────────────────────────────────────────────────
export const MAX_QUESTION_CHARS = 500;
export const MAX_HISTORY_TURNS = 6;
export const MAX_HISTORY_TURN_CHARS = 500;
export const MAX_BODY_BYTES = 8 * 1024;

// ─── Rate limits per visitor (salted IP hash) ─────────────────────────────────
/** Questions per visitor in any rolling 24 hours. */
export const PER_IP_PER_24H = 10;
export const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Questions per visitor in any rolling 60 seconds, so a script cannot send the whole quota at once. */
export const PER_IP_PER_BURST = 4;
export const BURST_WINDOW_MS = 60 * 1000;

/** Allowed browser origins: CHAT_ALLOWED_ORIGINS (comma-separated exact origins) or the configured default. */
export function allowedOrigins(value: string | undefined = process.env.CHAT_ALLOWED_ORIGINS, fallback: readonly string[] = DEFAULT_ORIGINS): Set<string> {
  const list = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(s));
  return new Set(list.length ? list : fallback);
}
