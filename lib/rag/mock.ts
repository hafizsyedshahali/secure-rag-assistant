// Dev-only mock mode for the chat route (CHAT_MOCK=true under `next dev`).
// Answers come from the knowledge index by keyword match, without any API call, so the page
// can be tried without keys. Never active in a production build or on Vercel.

import { ANSWERS } from './config.ts';
import { trimToLastSentence } from './guard.ts';
import { keywordScores, type Chunk } from './retrieve.ts';

interface MockEnv {
  NODE_ENV?: string;
  VERCEL?: string;
  CHAT_MOCK?: string;
}

/** Works only under `next dev` on a local machine (same rule as the dev rate-limit switch). */
export function mockAllowed(env: MockEnv = process.env as MockEnv): boolean {
  return env.NODE_ENV === 'development' && !env.VERCEL && env.CHAT_MOCK === 'true';
}

/**
 * States the page must handle. Type "mock:<state>" as the question to see one:
 *   slow          answers after 20 s (shows the "still working on it" note after 15 s)
 *   busy          503 busy (provider quota or global cap)
 *   rate-limit    429 burst limit
 *   disabled      503 kill switch
 *   error         500 server error
 *   stream-error  starts answering, then fails mid-stream
 */
export const MOCK_STATES = ['slow', 'busy', 'rate-limit', 'disabled', 'error', 'stream-error'] as const;
export type MockState = (typeof MOCK_STATES)[number];

export function mockState(question: string): MockState | null {
  const m = /^mock:([a-z-]+)$/i.exec(question.trim());
  const state = m?.[1].toLowerCase();
  return (MOCK_STATES as readonly string[]).includes(state ?? '') ? (state as MockState) : null;
}

export interface MockAnswer {
  text: string;
  sources: { title: string; url: string }[];
}

/** Minimum normalised keyword score for a chunk to count as a source. */
const MIN_KEYWORD = 0.35;

/**
 * A grounded canned answer: the text of the best keyword match (the FAQ answer when
 * there is one), with up to three sources. Null when nothing matches.
 */
export function mockAnswer(question: string, chunks: Chunk[]): MockAnswer | null {
  const scores = keywordScores(question, chunks);
  const ranked = chunks
    .map((chunk, i) => ({ chunk, score: scores[i] }))
    .filter((c) => c.score >= MIN_KEYWORD)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (ranked.length === 0) return null;

  const best = ranked[0].chunk.text;
  const answer = best.includes('\nA: ') ? best.slice(best.indexOf('\nA: ') + 4) : best;
  const text = answer.length <= 900 ? answer.trim() : trimToLastSentence(answer.slice(0, 900));

  const seen = new Set<string>();
  const sources: MockAnswer['sources'] = [];
  for (const { chunk } of ranked) {
    if (seen.has(chunk.url)) continue;
    seen.add(chunk.url);
    sources.push({ title: chunk.sourceTitle ?? chunk.title, url: chunk.url });
  }
  return { text: text || ANSWERS.noInfo, sources };
}
