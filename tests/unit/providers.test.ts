// Provider layer: fallback in CHAT_PROVIDER_ORDER, the price guard and daily USD budget of the
// OpenAI-compatible model, one output filter for every provider, and no provider names or
// provider error text towards the client. No network calls: fetch is replaced by fakes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { ANSWERS, compatBaseUrl, compatModel, compatPrices, maxAnswerUsd, MAX_DAILY_USD, providerOrder, type ProviderId } from '../../lib/rag/config.ts';
import { makeLeakDetector } from '../../lib/rag/guard.ts';
import { ALLOWED_REPEATS, CANARY, LEAK_CHECK_TEXT } from '../../lib/rag/prompt.ts';
import { budgetKey, canSpend, charge, dailyUsd, utcDay, type UsdStore } from '../../lib/rag/providers/budget.ts';
import { buildCandidates } from '../../lib/rag/providers/candidates.ts';
import { compatBody, compatProvider } from '../../lib/rag/providers/compat.ts';
import { devDiagnosticsAllowed, devOverrides } from '../../lib/rag/providers/dev.ts';
import { newFilteredState, streamFiltered, type TextEvent } from '../../lib/rag/providers/filtered.ts';
import { geminiProvider } from '../../lib/rag/providers/gemini.ts';
import { answerWithProviders, cooldownMs, inCooldown, resetCooldowns, stepsSummary, type AnswerRun, type Candidate, type Piece, type SkipReason } from '../../lib/rag/providers/index.ts';
import { costUsd } from '../../lib/rag/providers/pricing.ts';
import { ProviderError, type ChatProvider, type ProviderErrorKind, type StreamStats } from '../../lib/rag/providers/types.ts';

const isLeak = makeLeakDetector(LEAK_CHECK_TEXT, CANARY, ALLOWED_REPEATS);
const PROVIDER_NAMES = /gemini|google|openai|gpt|llama|mistral|compat|provider/i;
const SECRET_ERROR_TEXT = 'upstream says: key sk-test-abc rejected for model x';
const PRICES = { input: 0.3, output: 1.2 };
const COMPAT = { baseUrl: 'https://llm.example.com/v1', apiKey: 'secret-key', model: 'model-x', prices: PRICES };

// ─── Fakes ────────────────────────────────────────────────────────────────────

function fake(id: ProviderId, script: { pieces?: string[]; fail?: ProviderErrorKind; failAfter?: number }) {
  const calls = { n: 0 };
  const provider: ChatProvider = {
    id,
    async *stream() {
      calls.n++;
      const pieces = script.pieces ?? [];
      for (let i = 0; i < pieces.length; i++) {
        if (script.fail && script.failAfter === i) throw new ProviderError(script.fail, 500);
        yield pieces[i];
      }
      if (script.fail && (script.failAfter === undefined || script.failAfter >= pieces.length)) {
        const status = { quota: 429, credits: 402, overloaded: 503, timeout: 0, blocked: 200, empty: 200, error: 400 }[script.fail];
        throw new ProviderError(script.fail, status);
      }
    },
  };
  return { provider, calls };
}

async function collect(gen: AsyncIterable<Piece>) {
  const out: Piece[] = [];
  for await (const p of gen) out.push(p);
  return out;
}

const text = (pieces: Piece[]) => pieces.map((p) => ('text' in p ? p.text : '|RESET|')).join('');
const far = () => Date.now() + 25_000;

function sse(lines: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const l of lines) c.enqueue(new TextEncoder().encode(`${l}\n\n`));
      c.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function jsonError(status: number): Response {
  return new Response(JSON.stringify({ error: { code: status, message: SECRET_ERROR_TEXT } }), { status });
}

async function drain(p: ChatProvider, stats: StreamStats = {}) {
  let out = '';
  for await (const t of p.stream('sys', 'user', stats, { deadline: far() })) out += t;
  return out;
}

async function errorOf(p: ChatProvider): Promise<ProviderError> {
  try {
    await drain(p);
  } catch (err) {
    assert.ok(err instanceof ProviderError, 'throws ProviderError');
    return err;
  }
  throw new Error('expected an error');
}

function memoryStore(start = 0): UsdStore & { value: number } {
  const s = {
    value: start,
    async get() {
      return s.value;
    },
    async add(_k: string, micro: number) {
      s.value += micro;
      return s.value;
    },
  };
  return s;
}

// ─── Configuration of the OpenAI-compatible model ─────────────────────────────

describe('OpenAI-compatible model settings', () => {
  it('base URL: https only (http only for localhost), no credentials, query or fragment', () => {
    assert.equal(compatBaseUrl('https://llm.example.com/v1/'), 'https://llm.example.com/v1');
    assert.equal(compatBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
    for (const bad of [undefined, '', 'http://llm.example.com/v1', 'https://user:pw@llm.example.com', 'https://llm.example.com/v1?key=x', 'ftp://x', 'not a url']) {
      assert.equal(compatBaseUrl(bad), null, String(bad));
    }
  });
  it('model id must be set and well-formed', () => {
    assert.equal(compatModel('vendor/model-1.5:latest'), 'vendor/model-1.5:latest');
    for (const bad of [undefined, '', 'model with spaces', 'x;rm -rf']) assert.equal(compatModel(bad), null, String(bad));
  });
  it('prices: both required and numeric; 0 is allowed (free model)', () => {
    assert.deepEqual(compatPrices('0.30', '1.2'), { input: 0.3, output: 1.2 });
    assert.deepEqual(compatPrices('0', '0'), { input: 0, output: 0 });
    for (const [i, o] of [[undefined, '1'], ['1', undefined], ['-1', '1'], ['1e3', '1'], ['free', '0']]) assert.equal(compatPrices(i, o), null, `${i}/${o}`);
  });
  it('the most one answer can cost follows from the prices', () => {
    assert.equal(maxAnswerUsd({ input: 0, output: 0 }), 0);
    assert.ok(Math.abs(maxAnswerUsd(PRICES) - (8_000 * 0.3 + 800 * 1.2) / 1e6) < 1e-12);
  });
});

describe('candidates', () => {
  const env = { LLM_API_KEY: 'k', LLM_BASE_URL: 'https://llm.example.com/v1', LLM_MODEL: 'm', LLM_PRICE_INPUT_PER_M: '0.3', LLM_PRICE_OUTPUT_PER_M: '1.2', GEMINI_API_KEY: 'g' };
  const ok = { canSpend: async () => 'ok' as const };
  it('a model without prices is never called (skip "model")', async () => {
    const [c] = buildCandidates({ order: ['compat'], env: { ...env, LLM_PRICE_OUTPUT_PER_M: undefined }, onCost: () => {}, checks: ok });
    assert.deepEqual(await c.prepare(), { skip: 'model' });
  });
  it('a bad base URL or model id is a skip', async () => {
    for (const e of [{ ...env, LLM_BASE_URL: 'http://llm.example.com' }, { ...env, LLM_MODEL: '' }]) {
      const [c] = buildCandidates({ order: ['compat'], env: e, onCost: () => {}, checks: ok });
      assert.deepEqual(await c.prepare(), { skip: 'model' });
    }
  });
  it('no key → skip "no-key"; over budget or store down → that reason', async () => {
    const [noKey] = buildCandidates({ order: ['compat'], env: { ...env, LLM_API_KEY: '' }, onCost: () => {}, checks: ok });
    assert.deepEqual(await noKey.prepare(), { skip: 'no-key' });
    for (const r of ['budget', 'unavailable'] as const) {
      const [c] = buildCandidates({ order: ['compat'], env, onCost: () => {}, checks: { canSpend: async () => r } });
      assert.deepEqual(await c.prepare(), { skip: r });
    }
  });
  it('builds the candidates in CHAT_PROVIDER_ORDER', async () => {
    assert.deepEqual(providerOrder(undefined), ['compat', 'gemini']);
    assert.deepEqual(providerOrder('gemini, compat, gemini, unknown'), ['gemini', 'compat']);
    assert.deepEqual(providerOrder('nothing-valid'), ['compat', 'gemini']);
    const list = buildCandidates({ order: ['gemini', 'compat'], env, onCost: () => {}, checks: ok });
    assert.deepEqual(list.map((c) => c.id), ['gemini', 'compat']);
    assert.ok(!('skip' in (await list[0].prepare())));
  });
});

// ─── Daily USD budget ─────────────────────────────────────────────────────────

describe('daily USD budget', () => {
  it('LLM_DAILY_USD_BUDGET: default, valid, capped, invalid = 0', () => {
    assert.ok(dailyUsd({}) > 0 && dailyUsd({}) <= MAX_DAILY_USD);
    assert.equal(dailyUsd({ LLM_DAILY_USD_BUDGET: ' 0.25 ' }), 0.25);
    assert.equal(dailyUsd({ LLM_DAILY_USD_BUDGET: '99' }), MAX_DAILY_USD);
    for (const v of ['-1', 'ten', '1e2', '0.12345']) assert.equal(dailyUsd({ LLM_DAILY_USD_BUDGET: v }), 0, v);
  });
  it('a call is allowed only while the most one answer can cost still fits', async () => {
    const env = { CHAT_RATE_PREFIX: 'test', LLM_DAILY_USD_BUDGET: '0.01' };
    const max = maxAnswerUsd(PRICES);
    assert.equal(await canSpend(max, env, memoryStore(0)), 'ok');
    assert.equal(await canSpend(max, env, memoryStore(10_000 - Math.ceil(max * 1e6))), 'ok');
    assert.equal(await canSpend(max, env, memoryStore(10_000 - Math.ceil(max * 1e6) + 1)), 'budget');
  });
  it('budget 0 → "budget"; store error, bad prefix or no store in production → "unavailable" (fail closed)', async () => {
    assert.equal(await canSpend(0.001, { LLM_DAILY_USD_BUDGET: '0' }, memoryStore()), 'budget');
    const broken: UsdStore = { get: async () => Promise.reject(new Error('down')), add: async () => 0 };
    assert.equal(await canSpend(0.001, {}, broken), 'unavailable');
    assert.equal(await canSpend(0.001, { CHAT_RATE_PREFIX: 'BAD PREFIX' }, memoryStore()), 'unavailable');
    assert.equal(await canSpend(0.001, { NODE_ENV: 'production' }), 'unavailable');
    assert.equal(await canSpend(0.001, { NODE_ENV: 'development', VERCEL: '1' }), 'unavailable');
  });
  it('charges in micro-dollars, rounded up, under the prefix and UTC day', async () => {
    const s = memoryStore();
    assert.equal(await charge(0.0000011, { CHAT_RATE_PREFIX: 'test' }, s), true);
    assert.equal(s.value, 2);
    assert.equal(budgetKey('test'), `test:chat:usd:${utcDay()}`);
    assert.equal(await charge(0, {}, null), true, 'nothing to charge');
    assert.equal(await charge(0.01, {}, null), false, 'no store: not recorded');
  });
});

// ─── Provider chain ───────────────────────────────────────────────────────────

const ready = (p: ChatProvider): Candidate => ({ id: p.id, prepare: async () => p });
const skipped = (id: ProviderId, skip: SkipReason): Candidate => ({ id, prepare: async () => ({ skip }) });
const opts = (candidates: Candidate[], run: AnswerRun = { steps: [] }, stats: StreamStats = {}, deadline = far()) => ({ candidates, deadline, run, stats });

describe('provider chain with fallback', () => {
  beforeEach(() => resetCooldowns());
  it('first provider answers → the next is not prepared (its budget is untouched)', async () => {
    const c = fake('compat', { pieces: ['Alex builds ', 'CI pipelines.'] });
    let prepared = 0;
    const lazy: Candidate = { id: 'gemini', prepare: async () => (prepared++, fake('gemini', {}).provider) };
    const run: AnswerRun = { steps: [] };
    assert.equal(text(await collect(answerWithProviders('s', 'u', opts([ready(c.provider), lazy], run)))), 'Alex builds CI pipelines.');
    assert.equal(prepared, 0);
    assert.equal(stepsSummary(run), 'compat');
  });
  for (const kind of ['quota', 'credits', 'overloaded', 'timeout', 'empty', 'error'] as const) {
    it(`first provider fails with ${kind} → the next one gets the same question once`, async () => {
      const c = fake('compat', { fail: kind });
      const g = fake('gemini', { pieces: ['Fallback answer.'] });
      const run: AnswerRun = { steps: [] };
      assert.equal(text(await collect(answerWithProviders('s', 'u', opts([ready(c.provider), ready(g.provider)], run)))), 'Fallback answer.');
      assert.equal(stepsSummary(run), `compat:${kind}>gemini`);
      assert.equal(c.calls.n, 1);
      assert.equal(g.calls.n, 1);
    });
  }
  it('skipped providers are passed over', async () => {
    const run: AnswerRun = { steps: [] };
    const out = await collect(answerWithProviders('s', 'u', opts([skipped('compat', 'budget'), ready(fake('gemini', { pieces: ['From the fallback.'] }).provider)], run)));
    assert.equal(text(out), 'From the fallback.');
    assert.equal(stepsSummary(run), 'compat:budget>gemini');
  });
  it('fails part-way → a reset comes before the next provider\'s text (one answer, never two)', async () => {
    const out = await collect(answerWithProviders('s', 'u', opts([ready(fake('compat', { pieces: ['Half ', 'an'], fail: 'overloaded', failAfter: 1 }).provider), ready(fake('gemini', { pieces: ['Whole.'] }).provider)])));
    assert.equal(text(out), 'Half |RESET|Whole.');
  });
  it('a safety stop is not retried', async () => {
    const g = fake('gemini', { pieces: ['x'] });
    await assert.rejects(collect(answerWithProviders('s', 'u', opts([ready(fake('compat', { fail: 'blocked' }).provider), ready(g.provider)]))), (e: ProviderError) => e.kind === 'blocked');
    assert.equal(g.calls.n, 0);
  });
  it('not enough time left → no further provider, timeout (the visitor gets "busy")', async () => {
    const g = fake('gemini', { pieces: ['x'] });
    const soon = Date.now() + 1_000;
    await assert.rejects(collect(answerWithProviders('s', 'u', opts([ready(fake('compat', { fail: 'overloaded' }).provider), ready(g.provider)], { steps: [] }, {}, soon))), (e: ProviderError) => e.kind === 'timeout');
    assert.equal(g.calls.n, 0);
  });
  it('a provider that failed with 402 or 429 is skipped for a while (cooldown)', async () => {
    assert.ok(cooldownMs('credits', 402) > cooldownMs('quota', 429));
    assert.equal(cooldownMs('error', 400), 0);
    await collect(answerWithProviders('s', 'u', opts([ready(fake('compat', { fail: 'quota' }).provider), ready(fake('gemini', { pieces: ['x.'] }).provider)])));
    assert.equal(inCooldown('compat'), true);
    const run: AnswerRun = { steps: [] };
    await collect(answerWithProviders('s', 'u', opts([ready(fake('compat', { pieces: ['y.'] }).provider), ready(fake('gemini', { pieces: ['z.'] }).provider)], run)));
    assert.equal(stepsSummary(run), 'compat:cooldown>gemini');
  });
});

// ─── The OpenAI-compatible provider ───────────────────────────────────────────

describe('OpenAI-compatible provider', () => {
  it('request: no tools, streaming with usage, key only in the Authorization header', async () => {
    const body = compatBody('model-x', 'sys', 'user');
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.ok(!('tools' in body) && !('functions' in body));
    let url = '';
    let init: RequestInit | undefined;
    const p = compatProvider(COMPAT, () => {}, async (u, i) => {
      url = String(u);
      init = i;
      return sse(['data: {"choices":[{"delta":{"content":"Hi."},"finish_reason":"stop"}]}', 'data: [DONE]']);
    });
    await drain(p);
    assert.equal(url, 'https://llm.example.com/v1/chat/completions');
    assert.ok(!url.includes('secret-key'));
    assert.equal((init!.headers as Record<string, string>).authorization, 'Bearer secret-key');
  });
  it('streams text and charges the real cost from the usage', async () => {
    const costs: number[] = [];
    const p = compatProvider(COMPAT, (usd) => costs.push(usd), async () =>
      sse([
        'data: {"choices":[{"delta":{"content":"Alex builds "}}]}',
        'data: {"choices":[{"delta":{"content":"CI pipelines."},"finish_reason":"stop"}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}',
        'data: [DONE]',
      ]),
    );
    const stats: StreamStats = {};
    assert.equal(await drain(p, stats), 'Alex builds CI pipelines.');
    assert.equal(costs.length, 1);
    assert.ok(Math.abs(costs[0] - (1000 * 0.3 + 100 * 1.2) / 1e6) < 1e-12);
    assert.equal(stats.finishReason, 'STOP');
  });
  it('a started call without usage figures is charged the maximum; a rejected call costs nothing', async () => {
    const costs: number[] = [];
    const cut = compatProvider(COMPAT, (usd) => costs.push(usd), async () => sse(['data: {"choices":[{"delta":{"content":"Half an answer"}}]}']));
    assert.equal((await errorOf(cut)).kind, 'error');
    assert.equal(costs[0], maxAnswerUsd(PRICES));
    const rejected = compatProvider(COMPAT, (usd) => costs.push(usd), async () => jsonError(429));
    assert.equal((await errorOf(rejected)).kind, 'quota');
    assert.equal(costs[1], 0);
  });
  it('429, 402 and 5xx map to retryable kinds; error text is never kept', async () => {
    for (const [status, kind] of [[429, 'quota'], [402, 'credits'], [500, 'overloaded'], [503, 'overloaded']] as const) {
      const e = await errorOf(compatProvider(COMPAT, () => {}, async () => jsonError(status)));
      assert.equal(e.kind, kind);
      assert.ok(!JSON.stringify(e).includes('sk-test') && !e.message.includes('upstream'));
    }
  });
  it('content filter → blocked; only empty text → empty', async () => {
    const blocked = compatProvider(COMPAT, () => {}, async () => sse(['data: {"choices":[{"delta":{"content":"x"},"finish_reason":"content_filter"}]}']));
    assert.equal((await errorOf(blocked)).kind, 'blocked');
    const empty = compatProvider(COMPAT, () => {}, async () => sse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', 'data: [DONE]']));
    assert.equal((await errorOf(empty)).kind, 'empty');
  });
  it('cost: cached prompt tokens are charged at the full input price (safe side)', () => {
    assert.equal(costUsd(PRICES, { prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 0, completion_tokens: 0 }), (1000 * 0.3) / 1e6);
    assert.equal(costUsd(PRICES, {}), null);
  });
});

describe('Gemini provider', () => {
  it('streams text, skips thoughts, key in a header and never in the URL', async () => {
    let url = '';
    let init: RequestInit | undefined;
    const p = geminiProvider('gem-key', 'gemini-test', async (u, i) => {
      url = String(u);
      init = i;
      return sse([
        'data: {"candidates":[{"content":{"parts":[{"text":"thinking","thought":true},{"text":"Alex builds "}]}}]}',
        'data: {"candidates":[{"content":{"parts":[{"text":"tools."}]},"finishReason":"STOP"}]}',
      ]);
    });
    assert.equal(await drain(p), 'Alex builds tools.');
    assert.ok(!url.includes('gem-key'));
    assert.equal((init!.headers as Record<string, string>)['x-goog-api-key'], 'gem-key');
  });
  it('a stream that ends without a finish reason is incomplete → error', async () => {
    const p = geminiProvider('k', 'gemini-test', async () => sse(['data: {"candidates":[{"content":{"parts":[{"text":"Half"}]}}]}']));
    assert.equal((await errorOf(p)).kind, 'error');
  });
  it('an error event inside a 200 stream → overloaded; 429 → quota', async () => {
    assert.equal((await errorOf(geminiProvider('k', 'gemini-test', async () => sse(['data: {"error":{"code":503}}'])))).kind, 'overloaded');
    assert.equal((await errorOf(geminiProvider('k', 'gemini-test', async () => jsonError(429)))).kind, 'quota');
  });
});

// ─── One output filter for every provider ─────────────────────────────────────

describe('one output filter for every provider', () => {
  beforeEach(() => resetCooldowns());
  const bad = 'Alex builds CI pipelines. See https://evil.example.net/x or mail someone@evil.example.net.';
  for (const id of ['compat', 'gemini'] as const) {
    it(`${id}: links and emails outside the allow-list are removed`, async () => {
      const p = fake(id, { pieces: [bad.slice(0, 20), bad.slice(20)] });
      const st = newFilteredState(isLeak);
      await streamFiltered(answerWithProviders('s', 'u', opts([ready(p.provider)])), isLeak, () => {}, st);
      assert.ok(!st.answer.includes('evil.example'), st.answer);
      assert.ok(st.answer.includes('Alex builds CI pipelines.'));
    });
    it(`${id}: repeating the system instruction is stopped`, async () => {
      const p = fake(id, { pieces: [LEAK_CHECK_TEXT.slice(0, 400)] });
      const st = newFilteredState(isLeak);
      await streamFiltered(answerWithProviders('s', 'u', opts([ready(p.provider)])), isLeak, () => {}, st);
      assert.equal(st.filter.failed, true);
      assert.equal(st.filter.leaked, true);
    });
  }
  it('after a reset the next provider text is filtered from scratch and the failed text is dropped', async () => {
    const m = fake('compat', { pieces: ['Visit https://evil.example.net ', 'and'], fail: 'overloaded', failAfter: 1 });
    const f = fake('gemini', { pieces: ['Alex builds CI pipelines.'] });
    const events: TextEvent[] = [];
    const st = newFilteredState(isLeak);
    await streamFiltered(answerWithProviders('s', 'u', opts([ready(m.provider), ready(f.provider)])), isLeak, (e) => events.push(e), st);
    assert.equal(st.answer, 'Alex builds CI pipelines.');
    assert.ok(events.some((e) => e.t === 'replace' && e.v === ''));
  });
});

// ─── Nothing about providers reaches the client ───────────────────────────────

describe('no provider names or error text reach the client', () => {
  it('no fixed reply names a model or provider', () => {
    for (const [k, v] of Object.entries(ANSWERS)) assert.ok(!PROVIDER_NAMES.test(v), k);
  });
  it('the route sends only fixed replies on provider errors, and the dev event only in dev', () => {
    const route = readFileSync(new URL('../../app/api/chat/route.ts', import.meta.url), 'utf8');
    assert.ok(route.includes("send({ t: 'replace', v: kind === 'blocked' ? ANSWERS.fallback : ANSWERS.busy })"));
    assert.ok(!/err(or)?\.message/.test(route));
    const i = route.indexOf("t: 'dev',");
    assert.ok(i > 0 && route.lastIndexOf('if (devDiagnosticsAllowed())', i) > route.lastIndexOf('done(outcome', i));
  });
  it('the route logs no question text, answer text or IP address', () => {
    const route = readFileSync(new URL('../../app/api/chat/route.ts', import.meta.url), 'utf8');
    const logFn = route.slice(route.indexOf('function log('), route.indexOf('type Event'));
    assert.match(logFn, /console\.info\(JSON\.stringify\(\{ route: 'chat', outcome, status, ms, \.\.\.extra \}\)\)/);
    // Lengths and counts are fine ("chars: st.answer.length"); the text itself never.
    for (const m of route.matchAll(/done\([^)]*\)/g)) {
      assert.doesNotMatch(m[0].replace(/st\.answer\.length/g, ''), /\bquestion\b|st\.answer|clientIp|\bip\b/, m[0]);
    }
  });
  it('dev diagnostics and overrides never work in production or on Vercel', () => {
    const h = new Headers({ 'x-chat-provider': 'gemini' });
    for (const env of [{ NODE_ENV: 'production', CHAT_DEV_DIAGNOSTICS: 'true' }, { NODE_ENV: 'development', VERCEL: '1', CHAT_DEV_DIAGNOSTICS: 'true' }, { NODE_ENV: 'development' }]) {
      assert.equal(devDiagnosticsAllowed(env), false);
      assert.deepEqual(devOverrides(h, env), {});
    }
    assert.deepEqual(devOverrides(h, { NODE_ENV: 'development', CHAT_DEV_DIAGNOSTICS: 'true' }), { only: 'gemini' });
    assert.equal(devOverrides(new Headers({ 'x-chat-provider': 'other' }), { NODE_ENV: 'development', CHAT_DEV_DIAGNOSTICS: 'true' }).only, undefined);
  });
});
