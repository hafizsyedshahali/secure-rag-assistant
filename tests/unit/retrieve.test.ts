import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MIN_SIMILARITY, TOP_K } from '../../lib/rag/config.ts';
import { cosine, keywordScores, retrieve, retrieveMany, tokenize, type Chunk } from '../../lib/rag/retrieve.ts';

// Small fake index: 4-dimensional unit vectors, so similarities are easy to reason about.
function unit(v: number[]): number[] {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}
function chunk(id: string, title: string, text: string, embedding: number[]): Chunk {
  return { id, title, sourceType: 'faq', url: '/', text, embedding: unit(embedding) };
}

const chunks: Chunk[] = [
  chunk('ids', 'Intrusion detection', 'He runs Suricata in his home lab and reviews its alerts.', [1, 0, 0, 0]),
  chunk('job', 'Work at Harbor Line', 'CI pipelines for internal services at Harbor Line Freight.', [0, 1, 0, 0]),
  chunk('pipeline', 'CI pipeline', 'gitleaks, Semgrep and npm audit run in GitHub Actions.', [0, 0, 1, 0]),
  chunk('lab', 'Home lab', 'Vulnerable virtual machines and Windows Event IDs 4624 and 4625.', [0.9, 0, 0, 0.436]),
];

describe('retrieval', () => {
  it('cosine similarity basics', () => {
    assert.equal(cosine([1, 0], [1, 0]), 1);
    assert.equal(cosine([1, 0], [0, 1]), 0);
    assert.equal(cosine([1, 0], [1, 0, 0]), 0);
    assert.equal(cosine([0, 0], [1, 0]), 0);
  });

  it('returns nothing when no chunk passes the similarity threshold', () => {
    const q = unit([0, 0, 0, 1]); // closest is "lab" at ~0.44, below the threshold
    assert.ok(cosine(q, chunks[3].embedding) < MIN_SIMILARITY);
    assert.deepEqual(retrieve(q, 'what is the weather today', chunks), []);
  });

  it('returns the best chunks first and at most top-k', () => {
    const q = unit([1, 0, 0, 0.1]);
    const r = retrieve(q, 'intrusion detection', chunks);
    assert.ok(r.length >= 1 && r.length <= TOP_K);
    assert.equal(r[0].chunk.id, 'ids');
    for (let i = 1; i < r.length; i++) assert.ok(r[i - 1].score >= r[i].score);
    assert.equal(retrieve(q, 'suricata', chunks, { topK: 1 }).length, 1);
  });

  it('the keyword score lifts exact names such as Suricata, Harbor and gitleaks', () => {
    for (const [term, id] of [['Suricata', 'ids'], ['Harbor', 'job'], ['gitleaks', 'pipeline']]) {
      const scores = keywordScores(`Does he know ${term}?`, chunks);
      const best = chunks[scores.indexOf(Math.max(...scores))].id;
      assert.equal(best, id, term);
    }
    // Two chunks with equal similarity: the keyword match wins.
    const q = unit([1, 1, 0, 0]);
    assert.equal(retrieve(q, 'Suricata', chunks)[0].chunk.id, 'ids');
    assert.equal(retrieve(q, 'Harbor', chunks)[0].chunk.id, 'job');
  });

  it('a strong keyword match rescues a chunk slightly below the threshold, a weak one does not', () => {
    const q = unit([0.7, 0, 0, 0.714]); // ids 0.70, lab ~0.94
    const withKeyword = retrieve(q, 'Suricata', chunks, { minSimilarity: 0.9 });
    assert.ok(withKeyword.some((c) => c.chunk.id === 'ids'));
    const without = retrieve(q, 'nothing relevant', chunks, { minSimilarity: 0.9 });
    assert.ok(!without.some((c) => c.chunk.id === 'ids'));
  });

  it('tokenize drops stopwords and keeps technical tokens', () => {
    assert.deepEqual(tokenize('What does he know about n8n and C# and 4624?'), ['know', 'n8n', 'c#', '4624']);
  });

  it('a misspelt term is matched to the closest index term', () => {
    const scores = keywordScores('surcata alerts', chunks);
    assert.equal(chunks[scores.indexOf(Math.max(...scores))].id, 'ids');
  });

  it('several queries (a follow-up): each chunk keeps its best score, at most top-k', () => {
    const r = retrieveMany([{ embedding: unit([1, 0, 0, 0]), text: 'suricata' }, { embedding: unit([0, 1, 0, 0]), text: 'harbor' }], chunks);
    assert.deepEqual(r.map((c) => c.chunk.id).sort(), ['ids', 'job', 'lab'].sort());
    assert.equal(new Set(r.map((c) => c.chunk.id)).size, r.length);
  });
});
