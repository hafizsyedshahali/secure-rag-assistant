// Settings from environment variables and the private-config mechanism.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { DEFAULT_GEMINI_CHAT_MODEL, geminiChatModel } from '../../lib/rag/config.ts';
import { quotaInfo } from '../../lib/rag/gemini.ts';

describe('GEMINI_CHAT_MODEL', () => {
  it('uses a valid model name from the env var', () => {
    assert.equal(geminiChatModel('gemini-9.9-test'), 'gemini-9.9-test');
  });
  it('falls back to the default for missing or unsafe values', () => {
    for (const v of [undefined, '', 'other-model', 'gemini-x/../../files', 'gemini-a?key=1', 'GEMINI-3', 'gemini-a:generateContent']) {
      assert.equal(geminiChatModel(v), DEFAULT_GEMINI_CHAT_MODEL, String(v));
    }
  });
});

describe('quota details from a 429', () => {
  it('reads the quota id and limit only, cleaned', () => {
    const body = { error: { message: 'secret text', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'Requests<script>PerDay', quotaValue: '500x' }] }] } };
    assert.deepEqual(quotaInfo(body), { quotaId: 'RequestsscriptPerDay', quotaValue: '500' });
  });
  it('handles missing or odd bodies', () => {
    for (const b of [null, {}, { error: {} }, { error: { details: 'x' } }]) assert.deepEqual(quotaInfo(b), {});
  });
});

describe('private configuration', () => {
  it('your config files are git-ignored; the example files are not', () => {
    const ignore = readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8');
    for (const f of ['/config/assistant.ts', '/config/patterns.ts', '/config/prompt.ts']) assert.ok(ignore.split('\n').includes(f), f);
    assert.ok(!/example/.test(ignore.split('\n').filter((l) => l.startsWith('/config/')).join('\n')));
  });
  it('every .env file is git-ignored except .env.example', () => {
    const ignore = readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8').split('\n');
    assert.ok(ignore.includes('.env') && ignore.includes('.env.*') && ignore.includes('!.env.example'));
  });
  it('.env.example holds placeholders only', () => {
    const env = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
    for (const line of env.split('\n').filter((l) => /^[A-Z_]+=/.test(l))) {
      const value = line.slice(line.indexOf('=') + 1);
      assert.ok(value === '' || /^(your-[a-z-]+|true|local|https:\/\/api\.example\.com\/v1|[\d.]+)$/.test(value), line);
    }
  });
  it('the example canary says it must be changed', () => {
    const example = readFileSync(new URL('../../config/assistant.example.ts', import.meta.url), 'utf8');
    assert.match(example, /CANARY = 'cnry-change-me-/);
  });
});
