// Retrieval: cosine similarity over the prebuilt index plus a small BM25 keyword
// score, so exact names (tools, products, project names) are found even when
// the embedding similarity alone is borderline.

import {
  KEYWORD_RESCUE_SCORE,
  KEYWORD_RESCUE_SIMILARITY,
  KEYWORD_WEIGHT,
  MIN_SIMILARITY,
  TOP_K,
} from './config.ts';

export type SourceType = 'faq' | 'profile' | 'site' | 'blog';

export interface Chunk {
  id: string;
  title: string;
  sourceType: SourceType;
  url: string;
  /** Label for the source chip, e.g. "CV" or a blog post title. */
  sourceTitle?: string;
  text: string;
  embedding: number[];
}

export interface KnowledgeIndex {
  model: string;
  dimensions: number;
  buildDate: string;
  contentHash: string;
  chunks: Chunk[];
}

export interface ScoredChunk {
  chunk: Chunk;
  similarity: number;
  keyword: number;
  score: number;
}

export interface RetrievalOptions {
  topK?: number;
  minSimilarity?: number;
  keywordWeight?: number;
}

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have he her his how i if in into ' +
    'is it its me my of on or our she so than that the their them then there these they this to was we were ' +
    'what when where which who whom why will with would you your about tell any some much many more most also him'
  ).split(' '),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .split(/[^a-z0-9+#]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

interface Bm25Stats {
  docs: Map<string, number>[];
  lengths: number[];
  avgLength: number;
  df: Map<string, number>;
}

const statsCache = new WeakMap<Chunk[], Bm25Stats>();

function bm25Stats(chunks: Chunk[]): Bm25Stats {
  const cached = statsCache.get(chunks);
  if (cached) return cached;
  const docs: Map<string, number>[] = [];
  const lengths: number[] = [];
  const df = new Map<string, number>();
  for (const chunk of chunks) {
    // Title terms count twice: titles are short and precise.
    const terms = [...tokenize(chunk.title), ...tokenize(chunk.title), ...tokenize(chunk.text)];
    const tf = new Map<string, number>();
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    docs.push(tf);
    lengths.push(terms.length);
  }
  const avgLength = lengths.reduce((s, n) => s + n, 0) / Math.max(lengths.length, 1);
  const stats = { docs, lengths, avgLength, df };
  statsCache.set(chunks, stats);
  return stats;
}

/** Edit distance with adjacent swaps (optimal string alignment); returns max + 1 once it is above max. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      cur.push(d);
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** Typos allowed per term: none below 5 letters, 1 for 5 letters, 2 from 6 letters. */
function maxTypos(term: string): number {
  return term.length < 5 ? 0 : term.length === 5 ? 1 : 2;
}

const LONG_STOPWORDS = [...STOPWORDS].filter((w) => w.length >= 4);

/**
 * The index term a misspelt query term most likely means ("ecurty" → "security",
 * "exerince" → "experience"). Null for short terms, misspelt stopwords ("Hfaiz") or no close term.
 */
export function fuzzyTerm(term: string, vocabulary: Map<string, number>): string | null {
  const max = maxTypos(term);
  if (max === 0 || /\d/.test(term)) return null;
  if (LONG_STOPWORDS.some((w) => editDistance(term, w, 1) <= 1)) return null;
  let best: string | null = null;
  let bestDist = max + 1;
  let bestDf = 0;
  for (const [candidate, df] of vocabulary) {
    if (candidate.length < 4) continue;
    const d = editDistance(term, candidate, max);
    if (d < bestDist || (d === bestDist && df > bestDf)) {
      best = candidate;
      bestDist = d;
      bestDf = df;
    }
  }
  return bestDist <= max ? best : null;
}

/** Weight of a term matched through a typo correction, relative to an exact match. */
const FUZZY_WEIGHT = 0.8;

/**
 * BM25 score per chunk, normalised so the best chunk for this query is 1 (all 0 if no term matches).
 * Query terms not found in the index are matched to the closest index term (typo tolerance).
 */
export function keywordScores(query: string, chunks: Chunk[]): number[] {
  const { docs, lengths, avgLength, df } = bm25Stats(chunks);
  const terms: { term: string; weight: number }[] = [];
  for (const t of new Set(tokenize(query))) {
    if (df.has(t)) terms.push({ term: t, weight: 1 });
    else {
      const fixed = fuzzyTerm(t, df);
      if (fixed) terms.push({ term: fixed, weight: FUZZY_WEIGHT });
    }
  }
  const n = chunks.length;
  const k1 = 1.2;
  const b = 0.75;
  const raw = docs.map((tf, i) => {
    let s = 0;
    for (const { term, weight } of terms) {
      const f = tf.get(term);
      if (!f) continue;
      const idf = Math.log(1 + (n - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      s += weight * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * lengths[i]) / avgLength)));
    }
    return s;
  });
  const max = Math.max(0, ...raw);
  return max > 0 ? raw.map((s) => s / max) : raw.map(() => 0);
}

/**
 * Returns up to topK chunks that pass the relevance threshold, best first.
 * An empty result means "no relevant information": the caller must not call the model.
 */
export function retrieve(
  queryEmbedding: number[],
  query: string,
  chunks: Chunk[],
  options: RetrievalOptions = {},
): ScoredChunk[] {
  const topK = options.topK ?? TOP_K;
  const minSimilarity = options.minSimilarity ?? MIN_SIMILARITY;
  const keywordWeight = options.keywordWeight ?? KEYWORD_WEIGHT;
  const keyword = keywordScores(query, chunks);

  return chunks
    .map((chunk, i) => {
      const similarity = cosine(queryEmbedding, chunk.embedding);
      return { chunk, similarity, keyword: keyword[i], score: similarity + keywordWeight * keyword[i] };
    })
    .filter(
      (c) =>
        c.similarity >= minSimilarity ||
        (c.similarity >= KEYWORD_RESCUE_SIMILARITY && c.keyword >= KEYWORD_RESCUE_SCORE),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * Retrieval for several queries (for a follow-up: the question alone and the question
 * together with the previous one). Each chunk keeps its best score; best first, at most topK.
 */
export function retrieveMany(
  queries: { embedding: number[]; text: string }[],
  chunks: Chunk[],
  options: RetrievalOptions = {},
): ScoredChunk[] {
  const best = new Map<string, ScoredChunk>();
  for (const q of queries) {
    for (const r of retrieve(q.embedding, q.text, chunks, options)) {
      const cur = best.get(r.chunk.id);
      if (!cur || r.score > cur.score) best.set(r.chunk.id, r);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, options.topK ?? TOP_K);
}
