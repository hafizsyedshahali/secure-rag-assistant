import type { ProviderId } from '../config.ts';

export type { ProviderId } from '../config.ts';

// One interface for every chat model provider (OpenAI-compatible, Gemini).
// Provider error text is never kept: errors carry only a category, a status code and,
// for Gemini 429, the quota id (server logs only).

/**
 * quota = 429 (rate or daily limit); credits = 402 (balance or key limit);
 * overloaded = 5xx; timeout; blocked = safety stop; empty = no answer text; error = anything else.
 */
export type ProviderErrorKind = 'quota' | 'credits' | 'overloaded' | 'timeout' | 'blocked' | 'empty' | 'error';

/** Which quota a Gemini 429 hit (for server logs only). */
export interface QuotaInfo {
  quotaId?: string;
  quotaValue?: string;
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status: number;
  readonly quota: QuotaInfo;
  constructor(kind: ProviderErrorKind, status = 0, quota: QuotaInfo = {}) {
    super(`provider ${kind}`);
    this.kind = kind;
    this.status = status;
    this.quota = quota;
  }
}

/** Maps an HTTP status to an error kind (shared by both providers). */
export function kindForStatus(status: number): ProviderErrorKind {
  if (status === 429) return 'quota';
  if (status === 402) return 'credits';
  if (status >= 500 && status <= 599) return 'overloaded';
  return 'error';
}

/** Kind for a thrown fetch/stream error (abort by timeout vs anything else). */
export function kindForThrown(err: unknown): ProviderErrorKind {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'error';
}

/** Filled while streaming, for logs (no text). finishReason uses Gemini's names: STOP, MAX_TOKENS. */
export interface StreamStats {
  finishReason?: string;
  promptTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  /** Milliseconds from the request to the first answer text (main model; logs only). */
  firstTextMs?: number;
  /** Prompt tokens served from the provider's cache, when it reports them. */
  cacheHitTokens?: number;
  /** Cost in USD, computed from the token usage and the configured prices. */
  cost?: number;
}

export interface StreamOptions {
  /** Absolute time (ms since epoch) by which the answer must be complete. */
  deadline: number;
}

export interface ChatProvider {
  /** Which provider this is. Server logs and counters only; never shown to the visitor. */
  readonly id: ProviderId;
  /** Streams answer text. Throws ProviderError. */
  stream(systemInstruction: string, userMessage: string, stats: StreamStats, options: StreamOptions): AsyncGenerator<string>;
}
