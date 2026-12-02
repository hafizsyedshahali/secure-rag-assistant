// Builds knowledge/index.json from the markdown files in knowledge/sample/ (or --dir=<folder>).
//
//   npm run index:build              embed new or changed chunks, reuse the rest
//   npm run index:build -- --dry-run list the chunks and run the scans, no API call
//
// Each file starts with a small header (title, url) and is split into one chunk per "## " section.
// Before anything is embedded, every chunk is scanned for emails that are not on the allow-list,
// phone numbers and key-like strings; the build stops on a finding (values are redacted).
// Needs GEMINI_API_KEY (read by Node from .env.local through --env-file-if-exists).

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? 'true']));
const DIR = path.resolve(ROOT, args.dir ?? 'knowledge/sample');
const OUT = path.join(ROOT, 'knowledge/index.json');
const API = 'https://generativelanguage.googleapis.com/v1beta';

const { EMBEDDING_MODEL: MODEL, EMBEDDING_DIMENSIONS: DIMENSIONS } = await import('../lib/rag/config.ts');
const { ALLOWED_EMAILS } = await import('../config/assistant.ts');

const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Read and chunk ──────────────────────────────────────────────────────────

function parseFile(file) {
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(raw);
  if (!m) throw new Error(`${path.basename(file)}: missing the header (--- title / url ---)`);
  const head = Object.fromEntries(m[1].split('\n').map((l) => l.split(/:\s*(.*)/s).slice(0, 2).map((x) => x.trim())));
  if (!head.title || !head.url) throw new Error(`${path.basename(file)}: the header needs title and url`);
  if (!/^(https:\/\/|\/)/.test(head.url)) throw new Error(`${path.basename(file)}: url must be https:// or site-relative`);
  const body = raw.slice(m[0].length);
  const sections = body.split(/^## /m).slice(1);
  if (!sections.length) throw new Error(`${path.basename(file)}: no "## " sections`);
  const base = path.basename(file, '.md');
  return sections.map((s, i) => {
    const nl = s.indexOf('\n');
    const heading = s.slice(0, nl).trim();
    const text = s.slice(nl + 1).trim().replace(/\n{3,}/g, '\n\n');
    return { id: `${base}-${i + 1}`, title: `${head.title}: ${heading}`, sourceType: 'profile', url: head.url, sourceTitle: head.title, text };
  });
}

// ─── Scans (stop the build on a finding) ─────────────────────────────────────

const SCANS = [
  ['email', /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, (v) => !ALLOWED_EMAILS.includes(v.toLowerCase())],
  ['phone', /(?<![\w/.])\+?\d(?:[\s()-]{0,2}\d){8,15}(?![\w/]|\.\d)/g, (v) => v.replace(/\D/g, '').length >= 10],
  ['key-like', /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, () => true],
  ['iban', /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, () => true],
];

const redact = (s) => (s.length <= 4 ? '****' : `${s.slice(0, 2)}…${'*'.repeat(Math.min(6, s.length - 2))}`);

function scan(chunks) {
  const findings = [];
  for (const c of chunks) {
    for (const [kind, re, keep] of SCANS) {
      for (const m of `${c.title}\n${c.text}`.matchAll(re)) if (keep(m[0])) findings.push(`${c.id}: ${kind} ${redact(m[0])}`);
    }
  }
  return findings;
}

// ─── Embeddings ──────────────────────────────────────────────────────────────

const docText = (c) => `title: ${c.title} | text: ${c.text}`;
const chunkHash = (c) => sha(`${MODEL}|${DIMENSIONS}|${docText(c)}`);

function normalise(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => Math.round((x / n) * 1e5) / 1e5);
}

async function embedBatch(texts, apiKey) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(`${API}/models/${MODEL}:batchEmbedContents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        requests: texts.map((text) => ({ model: `models/${MODEL}`, content: { parts: [{ text }] }, outputDimensionality: DIMENSIONS })),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.ok) {
      const vectors = ((await res.json()).embeddings ?? []).map((e) => e.values);
      if (vectors.length !== texts.length || vectors.some((v) => !Array.isArray(v) || v.length !== DIMENSIONS)) throw new Error('Unexpected embedding response shape');
      return vectors.map(normalise);
    }
    if (res.status === 429 || res.status >= 500) {
      const wait = Math.min(60_000, 5_000 * 2 ** (attempt - 1));
      console.log(`  The embedding API returned ${res.status}; waiting ${wait / 1000} s (attempt ${attempt}/5)`);
      await res.body?.cancel();
      await sleep(wait);
      continue;
    }
    // The response body is not printed: it is provider text and may echo request data.
    throw new Error(`Embedding request failed with status ${res.status}`);
  }
  throw new Error('Embedding requests kept failing. Try again later.');
}

function serialise(index) {
  // One chunk per block, vectors on one line, so diffs stay readable.
  const chunks = index.chunks.map((c) => {
    const { embedding, ...rest } = c;
    const head = JSON.stringify(rest, null, 2).replace(/\n}$/, '');
    return `${head.replace(/^/gm, '    ')},\n      "embedding": [${embedding.join(',')}]\n    }`;
  });
  return (
    '{\n' +
    `  "model": ${JSON.stringify(index.model)},\n` +
    `  "dimensions": ${index.dimensions},\n` +
    `  "buildDate": ${JSON.stringify(index.buildDate)},\n` +
    `  "contentHash": ${JSON.stringify(index.contentHash)},\n` +
    `  "chunks": [\n${chunks.join(',\n')}\n  ]\n}\n`
  );
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.md')).sort();
  if (!files.length) throw new Error(`No .md files in ${path.relative(ROOT, DIR)}`);
  const chunks = files.flatMap((f) => parseFile(path.join(DIR, f)));
  console.log(`${chunks.length} chunks from ${files.length} files in ${path.relative(ROOT, DIR)}`);

  const findings = scan(chunks);
  if (findings.length) {
    console.error('Build stopped: the scan found possible personal data or secrets (redacted):');
    for (const f of findings) console.error(`  ${f}`);
    process.exit(1);
  }
  if (args['dry-run']) {
    for (const c of chunks) console.log(`  ${c.id}  ${c.title} (${c.text.length} chars)`);
    console.log('Dry run: scans passed, nothing embedded or written.');
    return;
  }

  const contentHash = sha(chunks.map((c) => `${c.id}|${c.url}|${c.sourceTitle}|${docText(c)}`).join('\n') + `|${MODEL}|${DIMENSIONS}`);
  const previous = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : null;
  if (previous?.contentHash === contentHash) {
    console.log('Index is up to date; nothing to do.');
    return;
  }
  const reuse = new Map();
  if (previous?.model === MODEL && previous?.dimensions === DIMENSIONS) {
    for (const c of previous.chunks) reuse.set(chunkHash(c), c.embedding);
  }
  const missing = chunks.filter((c) => !reuse.has(chunkHash(c)));
  if (missing.length) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY is not set (put it in .env.local; see .env.example).');
    console.log(`Embedding ${missing.length} new or changed chunk(s), reusing ${chunks.length - missing.length}`);
    for (let i = 0; i < missing.length; i += 50) {
      const batch = missing.slice(i, i + 50);
      const vectors = await embedBatch(batch.map(docText), apiKey);
      batch.forEach((c, j) => reuse.set(chunkHash(c), vectors[j]));
    }
  }
  const index = {
    model: MODEL,
    dimensions: DIMENSIONS,
    buildDate: new Date().toISOString().slice(0, 10),
    contentHash,
    chunks: chunks.map((c) => ({ ...c, embedding: reuse.get(chunkHash(c)) })),
  };
  writeFileSync(OUT, serialise(index));
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${index.chunks.length} chunks)`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
