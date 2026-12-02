// Rate limits: per-visitor quota (rolling 24 h), burst limit (rolling 60 s), global daily cap,
// IPv6 /64 buckets, key prefixes and fail-closed behaviour. No network: fetch is replaced by fakes.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BURST_WINDOW_MS, GLOBAL_DAILY_CAP, PER_IP_PER_24H, PER_IP_PER_BURST, QUOTA_WINDOW_MS } from '../../lib/rag/config.ts';
import { createLimiter, DEFAULT_RATE_PREFIX, devBypassAllowed, hashIp, ipBucket, memoryQuota, QUOTA_SCRIPT, ratePrefix, type QuotaStore } from '../../lib/rag/rate-limit.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-11-30T10:00:00Z');
const DEV = { NODE_ENV: 'development' };

function clock(start = T0) {
  let t = start;
  return { now: () => t, set: (v: number) => (t = v), add: (ms: number) => (t += ms) };
}

describe('limits', () => {
  it('10 per rolling 24 h and 4 per rolling 60 s per visitor; a global daily cap', () => {
    assert.equal(PER_IP_PER_24H, 10);
    assert.equal(QUOTA_WINDOW_MS, 24 * HOUR);
    assert.equal(PER_IP_PER_BURST, 4);
    assert.equal(BURST_WINDOW_MS, MIN);
    assert.ok(Number.isInteger(GLOBAL_DAILY_CAP) && GLOBAL_DAILY_CAP > 0);
  });
});

describe('per-visitor quota (rolling 24 hours)', () => {
  it('the 10th question is allowed and the 11th refused', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    const results = [];
    for (let i = 0; i < 11; i++) {
      results.push(await l.checkIp('203.0.113.7'));
      c.add(5 * MIN); // no burst
    }
    assert.deepEqual(results.slice(0, 10), Array(10).fill('ok'));
    assert.equal(results[10], 'limited-day');
  });

  it('frees one question exactly 24 hours after the oldest one, not before', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    for (let i = 0; i < 10; i++) {
      assert.equal(await l.checkIp('203.0.113.7'), 'ok');
      c.add(10 * MIN);
    }
    c.set(T0 + 24 * HOUR - 1);
    assert.equal(await l.checkIp('203.0.113.7'), 'limited-day');
    c.set(T0 + 24 * HOUR);
    assert.equal(await l.checkIp('203.0.113.7'), 'ok'); // the first slot is free again
    assert.equal(await l.checkIp('203.0.113.7'), 'limited-day'); // only one was freed
  });

  it('a full reset after 24 hours of no questions', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    for (let i = 0; i < 10; i++) {
      await l.checkIp('203.0.113.7');
      c.add(5 * MIN);
    }
    c.add(24 * HOUR);
    const again = [];
    for (let i = 0; i < 10; i++) {
      again.push(await l.checkIp('203.0.113.7'));
      c.add(5 * MIN);
    }
    assert.deepEqual(again, Array(10).fill('ok'));
  });

  it('refused questions do not use the quota (no permanent lock-out)', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    for (let i = 0; i < 10; i++) {
      await l.checkIp('203.0.113.7');
      c.add(MIN);
    }
    for (let i = 0; i < 50; i++) assert.equal(await l.checkIp('203.0.113.7'), 'limited-day');
    c.set(T0 + 24 * HOUR);
    assert.equal(await l.checkIp('203.0.113.7'), 'ok');
  });

  it('counts each visitor separately, and a whole IPv6 /64 as one visitor', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    for (let i = 0; i < 10; i++) {
      await l.checkIp('2001:db8::1');
      c.add(5 * MIN);
    }
    assert.equal(await l.checkIp('2001:db8::2'), 'limited-day');
    assert.equal(await l.checkIp('2001:db8:0:1::1'), 'ok');
    assert.equal(await l.checkIp('198.51.100.4'), 'ok');
  });
});

describe('burst limit (rolling 60 seconds)', () => {
  it('4 in a minute are allowed, the 5th is refused, and a minute later it is allowed', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    const r = [];
    for (let i = 0; i < 5; i++) {
      r.push(await l.checkIp('203.0.113.7'));
      c.add(2_000);
    }
    assert.deepEqual(r, ['ok', 'ok', 'ok', 'ok', 'limited']);
    c.set(T0 + MIN); // the first question leaves the window
    assert.equal(await l.checkIp('203.0.113.7'), 'ok');
  });

  it('is rolling: a burst across a clock-minute boundary is still limited', async () => {
    const c = clock(Date.parse('2026-11-30T10:00:50Z'));
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    const r = [];
    for (let i = 0; i < 6; i++) {
      r.push(await l.checkIp('203.0.113.7'));
      c.add(4_000); // 10:00:50 … 10:01:10
    }
    assert.deepEqual(r, ['ok', 'ok', 'ok', 'ok', 'limited', 'limited']);
  });

  it('burst refusals do not count towards the 24-hour quota', async () => {
    const c = clock();
    const l = createLimiter(DEV, { now: c.now, quota: memoryQuota() });
    for (let i = 0; i < 20; i++) await l.checkIp('203.0.113.7'); // 4 ok, 16 burst-refused
    const later = [];
    for (let i = 0; i < 7; i++) {
      c.add(5 * MIN);
      later.push(await l.checkIp('203.0.113.7'));
    }
    assert.deepEqual(later, [...Array(6).fill('ok'), 'limited-day']); // 4 + 6 = 10
  });
});

describe('quota in Upstash (one atomic script)', () => {
  const UP = { NODE_ENV: 'production', UPSTASH_REDIS_REST_URL: 'https://upstash.example', UPSTASH_REDIS_REST_TOKEN: 't', CHAT_IP_SALT: 'x'.repeat(32) };

  async function withFetch<T>(reply: (cmds: string[][]) => Response, run: () => Promise<T>) {
    const sent: string[][][] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const cmds = JSON.parse(String(init.body)) as string[][];
      sent.push(cmds);
      return reply(cmds);
    }) as typeof fetch;
    try {
      return { out: await run(), sent };
    } finally {
      globalThis.fetch = real;
    }
  }
  const ok = (result: unknown) => () => new Response(JSON.stringify([{ result }]), { status: 200 });

  it('sends one EVAL with the salted hash key, the time and both windows', async () => {
    const { out, sent } = await withFetch(ok(0), () => createLimiter(UP, { now: () => T0 }).checkIp('203.0.113.7'));
    assert.equal(out, 'ok');
    const [cmd] = sent[0];
    assert.equal(cmd[0], 'EVAL');
    assert.equal(cmd[1], QUOTA_SCRIPT);
    assert.equal(cmd[2], '1');
    assert.equal(cmd[3], `prod:chat:q:${hashIp('203.0.113.7', 'x'.repeat(32))}`);
    assert.deepEqual(cmd.slice(4, 9), [String(T0), String(QUOTA_WINDOW_MS), '10', String(BURST_WINDOW_MS), '4']);
    assert.match(cmd[9], new RegExp(`^${T0}-[0-9a-f]{8}$`));
    assert.ok(!JSON.stringify(sent).includes('203.0.113.7'), 'the raw IP never leaves the server');
  });

  it('maps the script result: 0 ok, 1 burst, 2 quota', async () => {
    for (const [r, want] of [[0, 'ok'], [1, 'limited'], [2, 'limited-day']] as const) {
      const { out } = await withFetch(ok(r), () => createLimiter(UP).checkIp('203.0.113.7'));
      assert.equal(out, want);
    }
  });

  it('fails closed when the store is down or answers oddly', async () => {
    const replies = [
      () => new Response('down', { status: 500 }),
      ok(7),
      ok('0'),
      () => new Response(JSON.stringify([{ error: 'ERR' }]), { status: 200 }),
      () => {
        throw new Error('network');
      },
    ];
    for (const reply of replies) {
      const { out } = await withFetch(reply, () => createLimiter(UP).checkIp('203.0.113.7'));
      assert.equal(out, 'unavailable');
    }
    const broken: QuotaStore = { take: async () => Promise.reject(new Error('x')) };
    assert.equal(await createLimiter(DEV, { quota: broken }).checkIp('1.2.3.4'), 'unavailable');
  });

  it('the script drops old times, checks the quota, then the burst, and only then adds', () => {
    const steps = ['ZREMRANGEBYSCORE', 'ZCARD', 'ZCOUNT', 'ZADD', 'PEXPIRE'].map((c) => QUOTA_SCRIPT.indexOf(c));
    assert.ok(steps.every((i) => i >= 0));
    assert.deepEqual([...steps].sort((a, b) => a - b), steps);
    assert.match(QUOTA_SCRIPT, /ZCARD', KEYS\[1\]\) >= tonumber\(ARGV\[3\]\) then return 2/);
    assert.match(QUOTA_SCRIPT, /'\(' \.\. \(now - tonumber\(ARGV\[4\]\)\), '\+inf'\) >= tonumber\(ARGV\[5\]\) then return 1/);
  });

  it('the global cap counts per UTC day and reports the count', async () => {
    const over = GLOBAL_DAILY_CAP + 1;
    const { out, sent } = await withFetch(
      () => new Response(JSON.stringify([{ result: over }, { result: 1 }]), { status: 200 }),
      () => createLimiter(UP, { now: () => Date.parse('2026-11-30T23:59:00Z') }).reserveGlobal(),
    );
    assert.deepEqual(out, { result: 'limited', count: over });
    assert.equal(sent[0][0][1], 'prod:chat:global:2026-11-30');
    const { out: atCap } = await withFetch(
      () => new Response(JSON.stringify([{ result: GLOBAL_DAILY_CAP }, { result: 0 }]), { status: 200 }),
      () => createLimiter(UP).reserveGlobal(),
    );
    assert.deepEqual(atCap, { result: 'ok', count: GLOBAL_DAILY_CAP });
  });
});

describe('dev rate-limit switch', () => {
  it('works only under next dev, locally', () => {
    assert.equal(devBypassAllowed({ NODE_ENV: 'development', CHAT_DEV_DISABLE_RATE_LIMIT: 'true' }), true);
  });
  it('never works in a production build or on Vercel', () => {
    assert.equal(devBypassAllowed({ NODE_ENV: 'production', CHAT_DEV_DISABLE_RATE_LIMIT: 'true' }), false);
    assert.equal(devBypassAllowed({ NODE_ENV: 'development', VERCEL: '1', CHAT_DEV_DISABLE_RATE_LIMIT: 'true' }), false);
    assert.equal(devBypassAllowed({ NODE_ENV: 'test', CHAT_DEV_DISABLE_RATE_LIMIT: 'true' }), false);
  });
  it('production without Upstash fails closed even with the switch set', async () => {
    const limiter = createLimiter({ NODE_ENV: 'production', CHAT_DEV_DISABLE_RATE_LIMIT: 'true', CHAT_IP_SALT: 'x'.repeat(32) });
    assert.equal(await limiter.checkIp('1.2.3.4'), 'unavailable');
    assert.deepEqual(await limiter.reserveGlobal(), { result: 'unavailable' });
  });
  it('production with Upstash but no salt fails closed', async () => {
    const limiter = createLimiter({ NODE_ENV: 'production', UPSTASH_REDIS_REST_URL: 'https://example.invalid', UPSTASH_REDIS_REST_TOKEN: 't' });
    assert.equal(await limiter.checkIp('1.2.3.4'), 'unavailable');
  });
  it('the in-memory dev limiter refuses the 5th question in a minute (burst limit)', async () => {
    let t = 1_000_000;
    const limiter = createLimiter({ NODE_ENV: 'development' }, { now: () => t, quota: memoryQuota() });
    const results = [];
    for (let i = 0; i < 5; i++) {
      results.push(await limiter.checkIp('10.0.0.9'));
      t += 1_000;
    }
    assert.deepEqual(results, ['ok', 'ok', 'ok', 'ok', 'limited']);
  });
});

describe('IP buckets', () => {
  it('counts every address in one IPv6 /64 as one client', () => {
    const salt = 'x'.repeat(32);
    assert.equal(ipBucket('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(ipBucket('2001:0db8:0000:0000:ffff:1:2:3'), '2001:db8:0:0::/64');
    assert.equal(hashIp('2001:db8::1', salt), hashIp('2001:db8::2', salt));
    assert.equal(hashIp('2001:db8::1', salt), hashIp('2001:db8:0:0:abcd:ef01:2345:6789', salt));
    assert.notEqual(hashIp('2001:db8::1', salt), hashIp('2001:db8:0:1::1', salt));
  });
  it('keeps IPv4 addresses separate and unwraps IPv4-mapped IPv6', () => {
    const salt = 'x'.repeat(32);
    assert.equal(ipBucket('203.0.113.7'), '203.0.113.7');
    assert.equal(ipBucket('::ffff:203.0.113.7'), '203.0.113.7');
    assert.notEqual(hashIp('203.0.113.7', salt), hashIp('203.0.113.8', salt));
  });
  it('leaves unparsable values unchanged', () => {
    assert.equal(ipBucket('unknown'), 'unknown');
    assert.equal(ipBucket('zz::1'), 'zz::1');
  });
});

describe('CHAT_RATE_PREFIX', () => {
  const upstash = { NODE_ENV: 'production', UPSTASH_REDIS_REST_URL: 'https://upstash.example', UPSTASH_REDIS_REST_TOKEN: 't', CHAT_IP_SALT: 'x'.repeat(32) };

  /** Replaces fetch with a fake Upstash pipeline and records every key it is sent. */
  async function sentKeys(run: () => Promise<unknown>): Promise<string[]> {
    const keys: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const commands = JSON.parse(String(init.body)) as string[][];
      for (const c of commands) if (c[0] === 'INCR') keys.push(c[1]);
      for (const c of commands) if (c[0] === 'EVAL') keys.push(c[3]);
      // INCR → 1; the quota script → 0 (ok).
      return new Response(JSON.stringify(commands.map((c) => ({ result: c[0] === 'EVAL' ? 0 : 1 }))), { status: 200 });
    }) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
    }
    return keys;
  }

  it('defaults to "prod" and accepts simple names', () => {
    assert.equal(ratePrefix({}), DEFAULT_RATE_PREFIX);
    assert.equal(DEFAULT_RATE_PREFIX, 'prod');
    assert.equal(ratePrefix({ CHAT_RATE_PREFIX: 'local' }), 'local');
    assert.equal(ratePrefix({ CHAT_RATE_PREFIX: ' preview-2 ' }), 'preview-2');
  });
  it('rejects empty or unsafe values', () => {
    for (const v of ['', '  ', 'Local', 'a:b', 'a b', 'x'.repeat(33), 'prod*']) {
      assert.equal(ratePrefix({ CHAT_RATE_PREFIX: v }), null, JSON.stringify(v));
    }
  });
  it('prefixes every chat key sent to Upstash', async () => {
    const limiter = createLimiter({ ...upstash, CHAT_RATE_PREFIX: 'local' });
    const keys = await sentKeys(async () => {
      assert.equal(await limiter.checkIp('203.0.113.7'), 'ok');
      assert.deepEqual(await limiter.reserveGlobal(), { result: 'ok', count: 1 });
    });
    assert.equal(keys.length, 2);
    for (const k of keys) assert.match(k, /^local:chat:/);
  });
  it('uses the "prod" prefix when the variable is not set', async () => {
    const keys = await sentKeys(() => createLimiter(upstash).reserveGlobal());
    assert.match(keys[0], /^prod:chat:global:/);
  });
  it('an invalid prefix fails closed and never reaches Upstash', async () => {
    const keys = await sentKeys(async () => {
      assert.equal(await createLimiter({ ...upstash, CHAT_RATE_PREFIX: 'loc:al' }).checkIp('203.0.113.7'), 'unavailable');
      assert.equal(await createLimiter({ ...upstash, CHAT_RATE_PREFIX: '' }).checkIp('203.0.113.7'), 'unavailable');
    });
    assert.deepEqual(keys, []);
  });
});
