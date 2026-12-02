// Streaming client for OpenAI-compatible chat completions.
// fetch only, no SDK. Provider error text is never kept: only status codes and categories.

import { deadlineSignal, sseData } from './sse.ts';
import { kindForStatus, kindForThrown, ProviderError, type StreamStats } from './types.ts';

export interface CompatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
}

interface Chunk {
  choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: CompatUsage | null;
  error?: { code?: number | string };
}

/** Maps an OpenAI-style finish reason to the names the route uses (Gemini's). */
export function finishName(reason: string): string {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  // Some providers report an interrupted answer with these reasons → incomplete.
  if (reason === 'insufficient_system_resource' || reason === 'aborted' || reason === 'error') return 'INCOMPLETE';
  return 'STOP';
}

function errorFromCode(code: number | string | undefined): ProviderError {
  const status = typeof code === 'number' ? code : Number.parseInt(String(code ?? ''), 10) || 0;
  return new ProviderError(status ? kindForStatus(status) : 'error', status);
}

export interface CompatRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  fetchImpl: typeof fetch;
  deadline: number;
  firstTextMs: number;
  totalMs: number;
  stats: StreamStats;
  /** Called once with the final usage figures (when the provider sends them). */
  onUsage?: (usage: CompatUsage) => void;
  /** Called once when the response started (status 200), before any text. */
  onStarted?: () => void;
}

/**
 * Streams answer text. Throws ProviderError on any failure: HTTP errors, an error event in the
 * stream, a safety stop (blocked), no text in time (timeout), no text at all (empty), or text
 * without a finish reason (error: cut off).
 */
export async function* streamCompatible(r: CompatRequest): AsyncGenerator<string> {
  const startedAt = Date.now();
  const firstText = new AbortController();
  const timer = setTimeout(() => firstText.abort(), r.firstTextMs);
  const signal = AbortSignal.any([deadlineSignal(r.deadline, r.totalMs), firstText.signal]);
  try {
    let res: Response;
    try {
      res = await r.fetchImpl(r.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...r.headers },
        body: JSON.stringify(r.body),
        signal,
        cache: 'no-store',
      });
    } catch (err) {
      throw new ProviderError(kindForThrown(err));
    }
    if (!res.ok) {
      // The body may hold provider error text: it is discarded, only the status is kept.
      await res.body?.cancel().catch(() => {});
      throw new ProviderError(kindForStatus(res.status), res.status);
    }
    if (!res.body) throw new ProviderError('error', res.status);
    r.onStarted?.();

    let text = 0;
    try {
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') break;
        let chunk: Chunk;
        try {
          chunk = JSON.parse(data) as Chunk;
        } catch {
          continue;
        }
        if (chunk.error) throw errorFromCode(chunk.error.code);
        const choice = chunk.choices?.[0];
        const piece = choice?.delta?.content;
        if (piece) {
          if (text === 0) {
            clearTimeout(timer);
            r.stats.firstTextMs = Date.now() - startedAt;
          }
          text += piece.length;
          yield piece;
        }
        if (chunk.usage) {
          r.stats.promptTokens = chunk.usage.prompt_tokens;
          r.stats.outputTokens = chunk.usage.completion_tokens;
          r.stats.thoughtTokens = chunk.usage.completion_tokens_details?.reasoning_tokens;
          if (typeof chunk.usage.prompt_cache_hit_tokens === 'number') r.stats.cacheHitTokens = chunk.usage.prompt_cache_hit_tokens;
          if (typeof chunk.usage.cost === 'number') r.stats.cost = chunk.usage.cost;
          r.onUsage?.(chunk.usage);
        }
        if (choice?.finish_reason) {
          const name = finishName(choice.finish_reason);
          if (name === 'INCOMPLETE') throw new ProviderError('error', res.status);
          r.stats.finishReason = name;
          if (name === 'SAFETY') throw new ProviderError('blocked', res.status);
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(kindForThrown(err));
    }
    // No answer text (only reasoning, or nothing): the next provider answers instead.
    if (text === 0) throw new ProviderError('empty', res.status);
    // Text but no finish reason: the stream was cut off; the next provider answers instead.
    if (!r.stats.finishReason) throw new ProviderError('error', res.status);
  } finally {
    clearTimeout(timer);
  }
}
