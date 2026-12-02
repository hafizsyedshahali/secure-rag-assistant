// Tries the chat providers in order (CHAT_PROVIDER_ORDER). The caller (the chat route) puts
// every piece through the same marker check and output filter, whichever provider produced it.
//
// - Each candidate is prepared only when its turn comes: it is skipped when it is not
//   configured, over its daily budget, its budget store is unreachable, or it failed recently
//   (cooldown). Preparing late means a budget is only used when that provider is really called.
// - A provider that fails with 402, 429, 5xx, a timeout, an empty or cut-off answer or any other
//   error is left and the next one gets the same question, if enough time is left before the
//   deadline. Text already streamed from a failed attempt is dropped with a `reset` piece, so the
//   visitor sees one answer, never two.
// - A safety stop ("blocked") is not retried; the caller shows its fixed reply.
// The visitor never sees which provider answered; that goes to server logs and counters only.

import { MIN_FALLBACK_MS, type ProviderId } from '../config.ts';
import { ProviderError, type ChatProvider, type ProviderErrorKind, type StreamStats } from './types.ts';

export { ProviderError, type ChatProvider, type ProviderErrorKind, type StreamStats } from './types.ts';

export type Piece = { text: string } | { reset: true };

/** Why a provider was not used: not configured, budget used up, budget store down, cooldown, dev override. */
export type SkipReason = 'no-key' | 'budget' | 'unavailable' | 'cooldown' | 'forced' | 'model';

export interface Candidate {
  id: ProviderId;
  /** Returns the provider, or why it is skipped. Called only when this provider's turn comes. */
  prepare(): Promise<ChatProvider | { skip: SkipReason }>;
}

/** What happened, for logs and counters (no text). */
export interface AnswerRun {
  /** The provider that produced the answer (or the last one tried). */
  provider?: ProviderId;
  /** Every provider in order: skipped (with the reason) or tried (with the error kind and status if it failed). */
  steps: { id: ProviderId; skip?: SkipReason; error?: ProviderErrorKind; status?: number; ms?: number }[];
}

export interface AnswerOptions {
  candidates: Candidate[];
  /** Absolute time by which the answer must be complete. */
  deadline: number;
  run: AnswerRun;
  stats: StreamStats;
  /** Clock, replaceable in tests. */
  now?: () => number;
}

// ─── Cooldown: a provider that just failed is skipped for a short time (per server instance) ──

const cooldownUntil = new Map<ProviderId, number>();

/** How long a provider is skipped after an error: long for account problems, short for overload. */
export function cooldownMs(kind: ProviderErrorKind, status: number): number {
  if (kind === 'credits' || status === 401 || status === 403) return 5 * 60_000;
  if (kind === 'quota' || kind === 'overloaded') return 30_000;
  return 0;
}

export function inCooldown(id: ProviderId, now = Date.now()): boolean {
  return (cooldownUntil.get(id) ?? 0) > now;
}

export function resetCooldowns(): void {
  cooldownUntil.clear();
}

function clear(stats: StreamStats) {
  for (const k of Object.keys(stats) as (keyof StreamStats)[]) delete stats[k];
}

export async function* answerWithProviders(systemInstruction: string, userMessage: string, o: AnswerOptions): AsyncGenerator<Piece> {
  const now = o.now ?? Date.now;
  let lastError: ProviderError | null = null;
  let tried = 0;
  for (const c of o.candidates) {
    if (tried > 0 && o.deadline - now() < MIN_FALLBACK_MS) {
      throw lastError && lastError.kind === 'timeout' ? lastError : new ProviderError('timeout');
    }
    if (inCooldown(c.id, now())) {
      o.run.steps.push({ id: c.id, skip: 'cooldown' });
      continue;
    }
    const p = await c.prepare();
    if ('skip' in p) {
      o.run.steps.push({ id: c.id, skip: p.skip });
      continue;
    }
    tried++;
    o.run.provider = c.id;
    clear(o.stats);
    const started = now();
    let sent = false;
    let recorded = false;
    try {
      for await (const text of p.stream(systemInstruction, userMessage, o.stats, { deadline: o.deadline })) {
        sent = true;
        yield { text };
      }
      recorded = true;
      o.run.steps.push({ id: c.id, ms: now() - started });
      return;
    } catch (err) {
      const e = err instanceof ProviderError ? err : new ProviderError('error');
      recorded = true;
      o.run.steps.push({ id: c.id, error: e.kind, status: e.status, ms: now() - started });
      const cool = cooldownMs(e.kind, e.status);
      if (cool > 0) cooldownUntil.set(c.id, now() + cool);
      if (e.kind === 'blocked') throw e;
      lastError = e;
      if (sent) yield { reset: true };
    } finally {
      // The caller stopped reading early (a refusal marker, or the output filter): this provider
      // produced the answer, so it is still recorded for logs and counters.
      if (!recorded) o.run.steps.push({ id: c.id, ms: now() - started });
    }
  }
  throw lastError ?? new ProviderError('error');
}

/** Short log summary: "compat:quota>gemini". */
export function stepsSummary(run: AnswerRun): string {
  return run.steps.map((s) => `${s.id}${s.skip ? `:${s.skip}` : s.error ? `:${s.error}` : ''}`).join('>');
}
