import { NextRequest, NextResponse } from 'next/server';
import knowledge from '@/knowledge/index.json';
import {
  ANSWER_DEADLINE_MS,
  ANSWERS,
  compatModel,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  geminiChatModel,
  MAX_BODY_BYTES,
  providerOrder,
} from '@/lib/rag/config';
import { embedQuery } from '@/lib/rag/gemini';
import { newFilteredState, streamFiltered } from '@/lib/rag/providers/filtered';
import { answerWithProviders, ProviderError, stepsSummary, type AnswerRun, type StreamStats } from '@/lib/rag/providers';
import { buildCandidates, type CandidateEnv } from '@/lib/rag/providers/candidates';
import { charge } from '@/lib/rag/providers/budget';
import { devDiagnosticsAllowed, devOverrides } from '@/lib/rag/providers/dev';
import type { QuotaInfo } from '@/lib/rag/providers/types';
import { markerText } from '@/lib/rag/markers';
import {
  isAllowedOrigin,
  isClarifyingQuestion,
  isVague,
  mentionsSubject,
  makeLeakDetector,
  OutputStreamFilter,
  preCheck,
  readBodyCapped,
  trimToLastSentence,
  validateChatRequest,
  type HistoryTurn,
} from '@/lib/rag/guard';
import { ALLOWED_REPEATS, buildUserMessage, CANARY, LEAK_CHECK_TEXT, SYSTEM_INSTRUCTION } from '@/lib/rag/prompt';
import { mockAllowed, mockAnswer, mockState, type MockState } from '@/lib/rag/mock';
import { createLimiter } from '@/lib/rag/rate-limit';
import { retrieveMany, type KnowledgeIndex, type ScoredChunk } from '@/lib/rag/retrieve';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// All providers in order must finish inside ANSWER_DEADLINE_MS (55 s, lib/rag/config.ts).
// Next needs a literal here.
export const maxDuration = 60;

const index = knowledge as KnowledgeIndex;
const isLeak = makeLeakDetector(LEAK_CHECK_TEXT, CANARY, ALLOWED_REPEATS);

// ─── Responses ────────────────────────────────────────────────────────────────
// Stream format: one JSON object per line (NDJSON).
//   {"t":"delta","v":"text"}       append text
//   {"t":"replace","v":"text"}     replace all text so far (output check failed, busy, error)
//   {"t":"sources","v":[{title,url}]}
//   {"t":"done"}
// Errors before streaming are JSON: {"error": code, "message": text}.

type ErrorCode = 'invalid' | 'forbidden' | 'rate_limited' | 'quota' | 'busy' | 'disabled' | 'error';

const NO_STORE = { 'cache-control': 'no-store' };

function errorResponse(status: number, error: ErrorCode, message: string) {
  return NextResponse.json({ error, message }, { status, headers: NO_STORE });
}

function invalid(message = 'Invalid request.') {
  return errorResponse(400, 'invalid', message);
}

function log(outcome: string, status: number, started: number, extra: Record<string, number | string | undefined> = {}) {
  // Outcome, status, latency, counts and provider steps only. Never question or answer text,
  // never an IP address.
  const ms = Date.now() - started;
  console.info(JSON.stringify({ route: 'chat', outcome, status, ms, ...extra }));
}

type Event =
  | { t: 'delta' | 'replace'; v: string }
  | { t: 'sources'; v: { title: string; url: string }[] }
  // Dev only (CHAT_DEV_DIAGNOSTICS under next dev, never on Vercel): which provider answered.
  | { t: 'dev'; v: Record<string, string | number | undefined> }
  | { t: 'done' };

function ndjsonStream(run: (send: (e: Event) => void) => Promise<void>) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: Event) => controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
      try {
        await run(send);
      } catch {
        send({ t: 'replace', v: ANSWERS.error });
      }
      send({ t: 'done' });
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'x-content-type-options': 'nosniff', ...NO_STORE },
  });
}

function cannedResponse(answer: string) {
  return ndjsonStream(async (send) => send({ t: 'delta', v: answer }));
}

function clientIp(request: NextRequest): string {
  // Trust x-forwarded-for only behind a proxy that overwrites it, as Vercel does. Self-hosted
  // without such a proxy, a client could send its own value and get a fresh quota each time.
  return (
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    request.headers.get('x-real-ip') ||
    'unknown'
  );
}

/** The question together with the previous one, for follow-ups ("why can't you answer that?"). */
function retrievalQuery(question: string, history: HistoryTurn[]): string {
  const lastUser = [...history].reverse().find((t) => t.role === 'user');
  return lastUser ? `${lastUser.text}\n${question}` : question;
}

/** Retrieval texts: the question alone, plus the question with the previous one when there is history. */
function retrievalQueries(question: string, history: HistoryTurn[]): string[] {
  const combined = retrievalQuery(question, history);
  return combined === question ? [question] : [question, combined];
}

function sourcesOf(used: ScoredChunk[]) {
  const seen = new Set<string>();
  const out: { title: string; url: string }[] = [];
  for (const { chunk } of used) {
    if (seen.has(chunk.url)) continue;
    seen.add(chunk.url);
    out.push({ title: chunk.sourceTitle ?? chunk.title, url: chunk.url });
  }
  return out;
}

// ─── Dev-only mock mode (CHAT_MOCK=true under next dev; see lib/rag/mock.ts) ──

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mockErrorResponse(state: MockState) {
  if (state === 'busy') return errorResponse(503, 'busy', ANSWERS.busy);
  if (state === 'rate-limit') return errorResponse(429, 'rate_limited', ANSWERS.rateLimited);
  if (state === 'disabled') return errorResponse(503, 'disabled', ANSWERS.disabled);
  return errorResponse(500, 'error', ANSWERS.error);
}

/** Streams a grounded canned answer through the same output filter as real answers. */
function mockStream(question: string, state: MockState | null) {
  const found = mockAnswer(state ? 'What security projects has he built?' : question, index.chunks);
  return ndjsonStream(async (send) => {
    await sleep(state === 'slow' ? 20_000 : 700);
    if (!found) {
      send({ t: 'delta', v: ANSWERS.noInfo });
      return;
    }
    const filter = new OutputStreamFilter(isLeak);
    const words = found.text.split(/(?<=\s)/);
    for (let i = 0; i < words.length; i++) {
      if (state === 'stream-error' && i === 12) {
        send({ t: 'replace', v: ANSWERS.error });
        return;
      }
      const safe = filter.push(words[i]);
      if (safe) send({ t: 'delta', v: safe });
      await sleep(25);
    }
    const rest = filter.end();
    if (filter.failed) {
      send({ t: 'replace', v: ANSWERS.fallback });
      return;
    }
    if (rest) send({ t: 'delta', v: rest });
    send({ t: 'sources', v: found.sources });
  });
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const started = Date.now();

  if (process.env.CHAT_ENABLED !== 'true') {
    log('disabled', 503, started);
    return errorResponse(503, 'disabled', ANSWERS.disabled);
  }

  if (!isAllowedOrigin(request.headers.get('origin'))) {
    log('forbidden', 403, started);
    return errorResponse(403, 'forbidden', 'Forbidden.');
  }

  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(\s*;|$)/i.test(contentType)) {
    log('invalid', 400, started);
    return invalid();
  }

  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (raw === null) {
    log('too-large', 400, started);
    return invalid('Request too large.');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    log('invalid', 400, started);
    return invalid();
  }
  const parsed = validateChatRequest(body);
  if (!parsed.ok) {
    log('invalid', 400, started);
    return invalid(parsed.error);
  }
  const { question, history } = parsed.value;
  const done = (outcome: string, status: number, extra: Record<string, number | string | undefined> = {}) => log(outcome, status, started, extra);

  const mock = mockAllowed();
  const state = mock ? mockState(question) : null;
  if (state && state !== 'slow' && state !== 'stream-error') {
    done(`mock:${state}`, 0);
    return mockErrorResponse(state);
  }

  const limiter = createLimiter();
  const ipLimit = await limiter.checkIp(clientIp(request));
  if (ipLimit === 'unavailable') {
    // A Redis glitch is temporary: "busy" lets the visitor retry. "disabled" is only for the kill switch.
    done('limiter-unavailable', 503);
    return errorResponse(503, 'busy', ANSWERS.busy);
  }
  if (ipLimit === 'limited-day') {
    done('rate-limited-day', 429);
    return errorResponse(429, 'quota', ANSWERS.quota);
  }
  if (ipLimit === 'limited') {
    done('rate-limited', 429);
    return errorResponse(429, 'rate_limited', ANSWERS.rateLimited);
  }

  const pre = state ? ({ kind: 'pass' } as const) : preCheck(question, history);
  if (pre.kind === 'canned') {
    done(`canned:${pre.reason}`, 200);
    return cannedResponse(pre.answer);
  }

  // Too vague to answer ("what about that?", "tell me more") with no earlier conversation:
  // one clarifying question, without retrieval or a model call.
  if (!state && isVague(question, history)) {
    done('vague', 200);
    return cannedResponse(ANSWERS.clarify);
  }

  if (mock) {
    done(state ? `mock:${state}` : 'mock', 200);
    return mockStream(retrievalQuery(question, history), state);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  const dev = devOverrides(request.headers);
  // The index must match the embedding model and size, or answers would use the wrong vectors.
  if (!apiKey || index.model !== EMBEDDING_MODEL || index.dimensions !== EMBEDDING_DIMENSIONS) {
    done('misconfigured', 503);
    return errorResponse(503, 'disabled', ANSWERS.disabled);
  }

  const globalLimit = await limiter.reserveGlobal();
  if (globalLimit.result !== 'ok') {
    done(globalLimit.result === 'limited' ? 'global-cap' : 'limiter-unavailable', 503);
    return errorResponse(503, 'busy', ANSWERS.busy);
  }

  let used: ScoredChunk[];
  try {
    const texts = retrievalQueries(question, history);
    const vectors = await Promise.all(texts.map((t) => embedQuery(t, apiKey)));
    used = retrieveMany(
      texts.map((text, i) => ({ embedding: vectors[i], text })),
      index.chunks,
    );
  } catch (err) {
    const kind = err instanceof ProviderError ? err.kind : 'error';
    done(`embed-${kind}`, 503, err instanceof ProviderError ? { ...err.quota } : {});
    return errorResponse(503, 'busy', ANSWERS.busy);
  }

  if (used.length === 0) {
    // Nothing in the knowledge matches. About the subject → "I don't have that information";
    // not about them at all ("tell me a joke") → the out-of-scope text.
    if (mentionsSubject(question, history)) {
      done('no-match', 200);
      return cannedResponse(ANSWERS.noInfo);
    }
    done('no-match-scope', 200);
    return cannedResponse(ANSWERS.refuse);
  }

  const userMessage = buildUserMessage(
    question,
    used.map((u) => u.chunk),
    history,
  );

  // Providers in CHAT_PROVIDER_ORDER (dev eval: one provider only). Each is prepared only
  // when its turn comes, so a budget is used only when that provider is really called.
  const run: AnswerRun = { steps: [] };
  const charges: Promise<boolean>[] = [];
  const candidates = buildCandidates({
    order: dev.only ? [dev.only] : providerOrder(),
    env: process.env as CandidateEnv,
    onCost: (usd) => {
      charges.push(charge(usd));
    },
  });
  const deadline = started + ANSWER_DEADLINE_MS;

  return ndjsonStream(async (send) => {
    // Same output filter for every provider (lib/rag/providers/filtered.ts).
    const st = newFilteredState(isLeak);
    let outcome = 'answered';
    let quota: QuotaInfo = {};
    let sent = 0;
    const stats: StreamStats = {};
    try {
      await streamFiltered(answerWithProviders(SYSTEM_INSTRUCTION, userMessage, { candidates, deadline, run, stats }), isLeak, send, st);
      const { filter } = st;
      // Last check: anything marker-like that got past the stream check is treated as a marker.
      if (!st.marker && !filter.failed && /\[\[|\bOUT_OF_SCOPE\b/.test(st.answer)) st.marker = 'OUT_OF_SCOPE';
      if (st.marker) {
        // The model gave a refusal marker: the whole answer becomes the marker's fixed text.
        outcome = 'model-declined';
        st.answer = markerText(st.marker);
        send({ t: 'replace', v: st.answer });
      } else if (!filter.failed && stats.finishReason === 'MAX_TOKENS') {
        // Cut off at the token limit: never show half a sentence.
        outcome = 'truncated';
        const trimmed = trimToLastSentence(st.answer);
        if (trimmed) {
          st.answer = trimmed;
          send({ t: 'replace', v: trimmed });
        } else {
          filter.failed = true;
        }
      }
      if (st.marker) {
        // Handled above.
      } else if (filter.failed) {
        outcome = outcome === 'truncated' ? 'truncated-empty' : 'output-blocked';
        send({ t: 'replace', v: ANSWERS.fallback });
      } else if (st.answer.trim() === '') {
        outcome = 'empty';
        send({ t: 'replace', v: ANSWERS.noInfo });
      } else if (isClarifyingQuestion(st.answer)) {
        // One short question back to the visitor: no sources under it.
        outcome = 'clarify';
      } else if (!Object.values(ANSWERS).some((a) => st.answer.includes(a))) {
        send({ t: 'sources', v: sourcesOf(used) });
        sent = 1;
      } else {
        outcome = 'model-declined';
      }
    } catch (err) {
      // Every provider failed (or one stopped for safety). Provider error text never
      // reaches the visitor: a safety stop gets the fixed "can't answer reliably" reply,
      // everything else the friendly "busy" reply.
      const kind = err instanceof ProviderError ? err.kind : 'error';
      outcome = `gen-${kind}`;
      if (err instanceof ProviderError) quota = err.quota;
      send({ t: 'replace', v: kind === 'blocked' ? ANSWERS.fallback : ANSWERS.busy });
    }
    // Paid-model costs go into today's budget before the request ends.
    const recorded = (await Promise.all(charges)).every(Boolean);
    const k = st.filter.removedKinds;
    const steps = stepsSummary(run);
    if (devDiagnosticsAllowed()) {
      const model = run.provider === 'compat' ? compatModel() : run.provider === 'gemini' ? geminiChatModel() : undefined;
      send({ t: 'dev', v: { provider: run.provider, model: model ?? undefined, steps, firstTextMs: stats.firstTextMs, cost: stats.cost } });
    }
    done(outcome, 200, {
      chunks: used.length,
      chars: st.answer.length,
      provider: run.provider,
      steps,
      ...(recorded ? {} : { costNotRecorded: 1 }),
      ...stats,
      ...quota,
      sources: sent,
      ...(k.link ? { fLink: k.link } : {}),
      ...(k.email ? { fEmail: k.email } : {}),
      ...(k.phone ? { fPhone: k.phone } : {}),
      ...(st.filter.leaked ? { leak: 1 } : {}),
    });
  });
}
