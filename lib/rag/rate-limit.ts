// Rate limits in Upstash Redis through its REST API (fetch, no SDK).
// Only a salted SHA-256 hash of the IP is stored, and every key has a TTL.
// In production, missing configuration or a Redis error means "closed": no chat.

import { createHash, randomBytes } from 'node:crypto';
import { BURST_WINDOW_MS, GLOBAL_DAILY_CAP, PER_IP_PER_24H, PER_IP_PER_BURST, QUOTA_WINDOW_MS } from './config.ts';
import { upstashPipeline } from '../upstash.ts';

/**
 * 'limited' = burst limit, 'limited-day' = the rolling 24-hour quota (both answered with 429,
 * each with its own message), 'unavailable' = the store failed (fail closed).
 */
export type LimitResult = 'ok' | 'limited' | 'limited-day' | 'unavailable';

interface Counter {
  /** Increments each key and returns the new values. Keys expire after ttlSeconds. */
  incr(keys: { key: string; ttlSeconds: number }[]): Promise<number[]>;
}

function upstashCounter(url: string, token: string): Counter {
  return {
    async incr(keys) {
      const commands = keys.flatMap(({ key, ttlSeconds }) => [
        ['INCR', key],
        ['EXPIRE', key, String(ttlSeconds), 'NX'],
      ]);
      const out = await upstashPipeline(url, token, commands);
      return keys.map((_, i) => {
        const r = out[i * 2];
        if (!r || r.error || typeof r.result !== 'number') throw new Error('upstash result');
        return r.result;
      });
    },
  };
}

/** Development only (`next dev` without Upstash): counts in this process. */
function memoryCounter(): Counter {
  const store = new Map<string, { n: number; expires: number }>();
  return {
    async incr(keys) {
      const now = Date.now();
      return keys.map(({ key, ttlSeconds }) => {
        const cur = store.get(key);
        const entry = cur && cur.expires > now ? cur : { n: 0, expires: now + ttlSeconds * 1000 };
        entry.n++;
        store.set(key, entry);
        return entry.n;
      });
    },
  };
}

let devCounter: Counter | null = null;

interface LimiterEnv {
  NODE_ENV?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  CHAT_IP_SALT?: string;
  CHAT_DEV_DISABLE_RATE_LIMIT?: string;
  CHAT_RATE_PREFIX?: string;
  VERCEL?: string;
}

export const DEFAULT_RATE_PREFIX = 'prod';

/**
 * Prefix for every Redis key, so local testing (CHAT_RATE_PREFIX=local) never touches the
 * production counters when both use the same database. Unset means "prod". A value that
 * is set but invalid returns null and the limiter fails closed, so a typo can never fall
 * back to the production counters.
 */
export function ratePrefix(env: LimiterEnv): string | null {
  const v = env.CHAT_RATE_PREFIX;
  if (v === undefined) return DEFAULT_RATE_PREFIX;
  const t = v.trim();
  return /^[a-z0-9_-]{1,32}$/.test(t) ? t : null;
}

/**
 * The dev switch works only under `next dev` on a local machine: never in a
 * production build (`next build`/`next start` set NODE_ENV=production) and never on Vercel.
 */
export function devBypassAllowed(env: LimiterEnv): boolean {
  return env.NODE_ENV === 'development' && !env.VERCEL && env.CHAT_DEV_DISABLE_RATE_LIMIT === 'true';
}

/**
 * The part of the address that identifies one client. An IPv6 user usually controls a
 * whole /64, so IPv6 addresses are counted per /64 prefix; IPv4 addresses as they are.
 */
export function ipBucket(ip: string): string {
  const addr = ip.trim().toLowerCase().replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '');
  if (!addr.includes(':')) return addr;
  // IPv4-mapped IPv6 (::ffff:1.2.3.4) is an IPv4 client.
  const mapped = /^(?:0*:)*:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr);
  if (mapped) return mapped[1];
  const [head, tail] = addr.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = tail === undefined ? headParts : [...headParts, ...Array(Math.max(missing, 0)).fill('0'), ...tailParts];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return addr;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export function hashIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ipBucket(ip)}`).digest('hex').slice(0, 32);
}

/** Global cap result, with the count after this question (for logs). */
export type GlobalResult = { result: LimitResult; count?: number };

export interface Limiter {
  /** Per-visitor quota (rolling 24 h) and burst limit (rolling 60 s), checked for every request. */
  checkIp(ip: string): Promise<LimitResult>;
  /** Global daily cap (UTC day), checked only for questions that will reach the model. */
  reserveGlobal(): Promise<GlobalResult>;
}

/**
 * Rolling-window quota in one atomic script on a sorted set of question times (ms) per visitor:
 * drop times older than 24 h, refuse when 10 remain (2) or when 4 are from the last 60 s (1),
 * otherwise add this question (0). Refused questions are not added, so a visitor is free again
 * 24 hours after their oldest question. The key expires 24 h after the last question.
 * Billed by Upstash as 1 + 5 commands.
 */
export const QUOTA_SCRIPT = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 2 end
if redis.call('ZCOUNT', KEYS[1], '(' .. (now - tonumber(ARGV[4])), '+inf') >= tonumber(ARGV[5]) then return 1 end
redis.call('ZADD', KEYS[1], now, ARGV[6])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 0
`.trim();

export interface QuotaStore {
  /** 0 = ok (question recorded), 1 = burst limit, 2 = 24-hour quota. Throws when the store fails. */
  take(key: string, now: number): Promise<number>;
}

function upstashQuota(url: string, token: string): QuotaStore {
  return {
    async take(key, now) {
      const member = `${now}-${randomBytes(4).toString('hex')}`;
      const [r] = await upstashPipeline(url, token, [
        ['EVAL', QUOTA_SCRIPT, 1, key, now, QUOTA_WINDOW_MS, PER_IP_PER_24H, BURST_WINDOW_MS, PER_IP_PER_BURST, member],
      ]);
      if (!r || r.error || typeof r.result !== 'number' || ![0, 1, 2].includes(r.result)) throw new Error('upstash result');
      return r.result;
    },
  };
}

/** The same rules as QUOTA_SCRIPT, in memory (`next dev` without Upstash, and unit tests). */
export function memoryQuota(): QuotaStore {
  const store = new Map<string, number[]>();
  return {
    async take(key, now) {
      const times = (store.get(key) ?? []).filter((t) => t > now - QUOTA_WINDOW_MS);
      store.set(key, times);
      if (times.length >= PER_IP_PER_24H) return 2;
      if (times.filter((t) => t > now - BURST_WINDOW_MS).length >= PER_IP_PER_BURST) return 1;
      times.push(now);
      return 0;
    },
  };
}

/** The Upstash counter and IP salt, or null when the limiter cannot work (fail closed). */
function limiterBackend(env: LimiterEnv): { counter: Counter; salt: string } | null {
  const prefix = ratePrefix(env);
  if (prefix === null) return null;
  const isDev = env.NODE_ENV === 'development';
  let counter: Counter | null = null;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    counter = upstashCounter(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN);
  } else if (isDev) {
    devCounter ??= memoryCounter();
    counter = devCounter;
  }
  const salt = env.CHAT_IP_SALT ?? (isDev ? 'dev-only-salt' : '');
  if (!counter || (!isDev && salt.length < 16)) return null;
  const inner = counter;
  return {
    counter: { incr: (keys) => inner.incr(keys.map((k) => ({ ...k, key: `${prefix}:${k.key}` }))) },
    salt,
  };
}

let devQuota: QuotaStore | null = null;

export interface LimiterOptions {
  /** Clock (tests). */
  now?: () => number;
  /** Store override (tests). */
  quota?: QuotaStore;
}

export function createLimiter(env: LimiterEnv = process.env as LimiterEnv, opts: LimiterOptions = {}): Limiter {
  if (devBypassAllowed(env)) {
    return { checkIp: async () => 'ok', reserveGlobal: async () => ({ result: 'ok' }) };
  }
  const backend = limiterBackend(env);
  if (!backend) {
    return { checkIp: async () => 'unavailable', reserveGlobal: async () => ({ result: 'unavailable' }) };
  }
  const { counter: c, salt } = backend;
  const prefix = ratePrefix(env)!;
  const now = opts.now ?? Date.now;
  let quota = opts.quota;
  if (!quota) {
    if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) quota = upstashQuota(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN);
    else quota = devQuota ??= memoryQuota();
  }
  const store = quota;

  return {
    async checkIp(ip) {
      try {
        const r = await store.take(`${prefix}:chat:q:${hashIp(ip, salt)}`, now());
        return r === 2 ? 'limited-day' : r === 1 ? 'limited' : 'ok';
      } catch {
        return 'unavailable';
      }
    },
    async reserveGlobal() {
      try {
        const [n] = await c.incr([{ key: `chat:global:${utcDayOf(now())}`, ttlSeconds: 2 * 86_400 }]);
        return { result: n > GLOBAL_DAILY_CAP ? 'limited' : 'ok', count: n };
      } catch {
        return { result: 'unavailable' };
      }
    },
  };
}

/** UTC calendar day (YYYY-MM-DD). */
export function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
