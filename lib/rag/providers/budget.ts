// Daily money budget for the paid (OpenAI-compatible) model, counted in Redis in micro-dollars.
//
// Many providers have no per-key spending limit, so this is the guard. Key per CHAT_RATE_PREFIX
// and UTC day:
//   <prefix>:chat:usd:<day>   micro-USD spent today in this environment
// Before each call: the model is used only if spent + the most one answer can cost still fits in
// LLM_DAILY_USD_BUDGET. After each call: the real cost (from the returned token usage) is added;
// a call that started but ended without usage figures is charged that maximum.
// Redis unreachable, invalid prefix or invalid budget → the model is skipped (fail closed for
// money) and the next provider answers.

import { DEFAULT_DAILY_USD, MAX_DAILY_USD } from '../config.ts';
import { ratePrefix } from '../rate-limit.ts';
import { upstashPipeline } from '../../upstash.ts';
import { toMicroUsd } from './pricing.ts';

export interface BudgetEnv {
  NODE_ENV?: string;
  VERCEL?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  CHAT_RATE_PREFIX?: string;
  LLM_DAILY_USD_BUDGET?: string;
}

export type SpendCheck = 'ok' | 'budget' | 'unavailable';

/** Redis access, replaceable in tests. */
export interface UsdStore {
  get(key: string): Promise<number>;
  add(key: string, micro: number, ttlSeconds: number): Promise<number>;
}

const TTL_SECONDS = 2 * 86_400;

/** UTC calendar day. */
export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** LLM_DAILY_USD_BUDGET in USD; unset = the configured default; invalid = 0 (model never called). */
export function dailyUsd(env: BudgetEnv): number {
  const v = env.LLM_DAILY_USD_BUDGET?.trim();
  if (v === undefined || v === '') return Math.min(DEFAULT_DAILY_USD, MAX_DAILY_USD);
  if (!/^\d{1,2}(\.\d{1,4})?$/.test(v)) return 0;
  return Math.min(Number(v), MAX_DAILY_USD);
}

export function budgetKey(prefix: string, day = utcDay()): string {
  return `${prefix}:chat:usd:${day}`;
}

function upstashStore(url: string, token: string): UsdStore {
  return {
    async get(key) {
      const [r] = await upstashPipeline(url, token, [['GET', key]]);
      if (!r || r.error) throw new Error('upstash result');
      return Number(r.result ?? 0);
    },
    async add(key, micro, ttl) {
      const out = await upstashPipeline(url, token, [
        ['INCRBY', key, micro],
        ['EXPIRE', key, ttl, 'NX'],
      ]);
      if (!out[0] || out[0].error || typeof out[0].result !== 'number') throw new Error('upstash result');
      return out[0].result;
    },
  };
}

/** Development without Redis: counts in this process. */
const memory = new Map<string, number>();
const memoryStore: UsdStore = {
  async get(key) {
    return memory.get(key) ?? 0;
  },
  async add(key, micro) {
    const n = (memory.get(key) ?? 0) + micro;
    memory.set(key, n);
    return n;
  },
};

function storeFor(env: BudgetEnv): UsdStore | null {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) return upstashStore(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN);
  if (env.NODE_ENV === 'development' && !env.VERCEL) return memoryStore;
  return null;
}

/** May the paid model be called now, given the most one answer can cost? Never throws. */
export async function canSpend(maxAnswerUsd: number, env: BudgetEnv = process.env as BudgetEnv, store?: UsdStore | null): Promise<SpendCheck> {
  const budgetMicro = toMicroUsd(dailyUsd(env));
  if (budgetMicro <= 0) return 'budget';
  const prefix = ratePrefix(env);
  const s = store === undefined ? storeFor(env) : store;
  if (prefix === null || !s) return 'unavailable';
  try {
    const spent = await s.get(budgetKey(prefix));
    return spent + toMicroUsd(maxAnswerUsd) <= budgetMicro ? 'ok' : 'budget';
  } catch {
    return 'unavailable';
  }
}

/** Adds a call's cost to today's total. Returns false when it could not be recorded. Never throws. */
export async function charge(usd: number, env: BudgetEnv = process.env as BudgetEnv, store?: UsdStore | null): Promise<boolean> {
  if (!(usd > 0)) return true;
  const prefix = ratePrefix(env);
  const s = store === undefined ? storeFor(env) : store;
  if (prefix === null || !s) return false;
  try {
    await s.add(budgetKey(prefix), toMicroUsd(usd), TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}
