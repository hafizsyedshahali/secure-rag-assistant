// Minimal Gemini REST client using fetch (no SDK). The API key goes in a header,
// never in the URL, so it cannot end up in request logs.
// Embeddings live here; the Gemini chat model is in providers/gemini.ts.

import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EMBEDDING_TIMEOUT_MS, GEMINI_API_BASE } from './config.ts';
import { kindForStatus, kindForThrown, ProviderError, type QuotaInfo } from './providers/types.ts';

/** Reads the quota id and limit from a 429 body. */
export function quotaInfo(body: unknown): QuotaInfo {
  const details = (body as { error?: { details?: unknown[] } } | null)?.error?.details;
  if (!Array.isArray(details)) return {};
  for (const d of details as { '@type'?: string; violations?: { quotaId?: unknown; quotaValue?: unknown }[] }[]) {
    const v = d?.['@type']?.includes('QuotaFailure') ? d.violations?.[0] : undefined;
    if (v) {
      return {
        quotaId: String(v.quotaId ?? '').replace(/[^\w.-]/g, '').slice(0, 100),
        quotaValue: String(v.quotaValue ?? '').replace(/\D/g, '').slice(0, 12),
      };
    }
  }
  return {};
}

export function geminiHeaders(apiKey: string): HeadersInit {
  return { 'content-type': 'application/json', 'x-goog-api-key': apiKey };
}

/** Error for a failed Gemini response: only the category, the status and (429) the quota id. */
export async function geminiErrorFor(res: Response): Promise<ProviderError> {
  // 504 from Gemini means overloaded, like 500/503; other 5xx too.
  const kind = kindForStatus(res.status);
  if (res.status !== 429) return new ProviderError(kind, res.status);
  const body = await res.json().catch(() => null);
  return new ProviderError('quota', 429, quotaInfo(body));
}

function normalise(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n > 0 ? v.map((x) => x / n) : v;
}

/** Query format for gemini-embedding-2 (documents use "title: ... | text: ..."). */
export function queryText(question: string): string {
  return `task: question answering | query: ${question}`;
}

export async function embedQuery(question: string, apiKey: string): Promise<number[]> {
  let res: Response;
  try {
    res = await fetch(`${GEMINI_API_BASE}/models/${EMBEDDING_MODEL}:embedContent`, {
      method: 'POST',
      headers: geminiHeaders(apiKey),
      body: JSON.stringify({
        content: { parts: [{ text: queryText(question) }] },
        output_dimensionality: EMBEDDING_DIMENSIONS,
      }),
      signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (err) {
    throw new ProviderError(kindForThrown(err));
  }
  if (!res.ok) throw await geminiErrorFor(res);
  const data = (await res.json()) as { embedding?: { values?: number[] } };
  const values = data.embedding?.values;
  if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) throw new ProviderError('error', res.status);
  return normalise(values);
}
