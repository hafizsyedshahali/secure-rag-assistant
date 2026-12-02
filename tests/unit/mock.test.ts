import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { mockAllowed, mockAnswer, mockState } from '../../lib/rag/mock.ts';
import type { KnowledgeIndex } from '../../lib/rag/retrieve.ts';

const index = JSON.parse(readFileSync(new URL('../../knowledge/index.json', import.meta.url), 'utf8')) as KnowledgeIndex;

describe('mock mode (try the page without keys)', () => {
  it('works only under next dev, locally', () => {
    assert.equal(mockAllowed({ NODE_ENV: 'development', CHAT_MOCK: 'true' }), true);
  });
  it('is ignored in a production build, on Vercel and when not set', () => {
    assert.equal(mockAllowed({ NODE_ENV: 'production', CHAT_MOCK: 'true' }), false);
    assert.equal(mockAllowed({ NODE_ENV: 'development', VERCEL: '1', CHAT_MOCK: 'true' }), false);
    assert.equal(mockAllowed({ NODE_ENV: 'test', CHAT_MOCK: 'true' }), false);
    assert.equal(mockAllowed({ NODE_ENV: 'development', CHAT_MOCK: '1' }), false);
    assert.equal(mockAllowed({ NODE_ENV: 'development' }), false);
  });
  it('reads the simulated state only from an exact "mock:<state>" question', () => {
    assert.equal(mockState('mock:busy'), 'busy');
    assert.equal(mockState(' MOCK:Rate-Limit '), 'rate-limit');
    assert.equal(mockState('mock:unknown'), null);
    assert.equal(mockState('What is mock:busy?'), null);
  });
  it('answers from the index with real sources', () => {
    const a = mockAnswer('Tell me about the Log Triage Bot.', index.chunks);
    assert.ok(a);
    assert.match(a.text, /auth\.log/);
    assert.ok(a.sources.length >= 1 && a.sources.length <= 3);
    for (const s of a.sources) assert.ok(index.chunks.some((c) => c.url === s.url));
  });
  it('returns null when nothing matches', () => {
    assert.equal(mockAnswer('zzqx qwvv', index.chunks), null);
  });
});
