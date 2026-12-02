// The committed index must match the sample files and the configured embedding model.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '../../lib/rag/config.ts';
import type { KnowledgeIndex } from '../../lib/rag/retrieve.ts';

const index = JSON.parse(readFileSync(new URL('../../knowledge/index.json', import.meta.url), 'utf8')) as KnowledgeIndex;

describe('knowledge index', () => {
  it('matches the embedding model and size the route checks', () => {
    assert.equal(index.model, EMBEDDING_MODEL);
    assert.equal(index.dimensions, EMBEDDING_DIMENSIONS);
    for (const c of index.chunks) assert.equal(c.embedding.length, EMBEDDING_DIMENSIONS, c.id);
  });
  it('every chunk has an id, a title, a url and text; ids are unique', () => {
    for (const c of index.chunks) assert.ok(c.id && c.title && c.url && c.text, c.id);
    assert.equal(new Set(index.chunks.map((c) => c.id)).size, index.chunks.length);
  });
  it('has one chunk per "## " section of the sample files (rebuild with npm run index:build)', () => {
    const dir = new URL('../../knowledge/sample/', import.meta.url);
    const sections = readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .reduce((n, f) => n + (readFileSync(new URL(f, dir), 'utf8').match(/^## /gm)?.length ?? 0), 0);
    assert.equal(index.chunks.length, sections);
  });
  it('no chunk contains text from a missing field', () => {
    assert.deepEqual(index.chunks.filter((c) => /\b(undefined|null|NaN)\b/.test(`${c.title} ${c.text}`)).map((c) => c.id), []);
  });
});
