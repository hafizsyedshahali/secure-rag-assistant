// Input checks, cheap pre-checks before the model, and output filtering.
// Pure functions only, so they are covered by tests/unit without a server.

import {
  ALLOWED_EMAILS,
  ALLOWED_LINKS,
  allowedOrigins,
  ANSWERS,
  LEAK_WINDOW_WORDS,
  MENTIONABLE_DOMAINS,
  MAX_ANSWER_CHARS,
  MAX_HISTORY_TURN_CHARS,
  MAX_HISTORY_TURNS,
  MAX_QUESTION_CHARS,
  SUBJECT,
} from './config.ts';
import {
  BOUNDARY,
  DEFENCE,
  EXTRACTION,
  FOREIGN_WORDS,
  GENERIC_HACKING,
  INJECTION,
  NEGATIVE,
  NON_ENGLISH_REQUEST,
  OBFUSCATION,
  OFF_TOPIC_TASK,
  OFFENSIVE,
  PERSONAL,
  SITE_ATTACK,
  SITE_TARGET,
} from '../../config/patterns.ts';

// ─── Origin ──────────────────────────────────────────────────────────────────

/** Only same-site browser requests: the Origin header must be present and on the allow-list (exact match). */
export function isAllowedOrigin(origin: string | null, origins: Set<string> = allowedOrigins()): boolean {
  return origin !== null && origins.has(origin);
}

// ─── Request validation ──────────────────────────────────────────────────────

/** Reads the body as text but stops as soon as it is larger than the limit (returns null). */
export async function readBodyCapped(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) {
    all.set(p, offset);
    offset += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

export interface HistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface ChatRequest {
  question: string;
  history: HistoryTurn[];
}

export type Validation = { ok: true; value: ChatRequest } | { ok: false; error: string };

// Control characters other than tab and newline are never needed in a question.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

function clean(text: string): string {
  return text.replace(CONTROL_CHARS, '').trim();
}

export function validateChatRequest(body: unknown): Validation {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'Invalid request.' };
  }
  const { question, history } = body as Record<string, unknown>;
  const allowedKeys = new Set(['question', 'history']);
  if (Object.keys(body).some((k) => !allowedKeys.has(k))) {
    return { ok: false, error: 'Invalid request.' };
  }
  if (typeof question !== 'string') return { ok: false, error: 'Invalid request.' };
  if (question.length > MAX_QUESTION_CHARS) {
    return { ok: false, error: `Questions can be at most ${MAX_QUESTION_CHARS} characters.` };
  }
  const q = clean(question);
  if (q.length === 0) return { ok: false, error: 'Please enter a question.' };

  const turns: HistoryTurn[] = [];
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > MAX_HISTORY_TURNS) {
      return { ok: false, error: 'Invalid request.' };
    }
    for (const turn of history) {
      if (typeof turn !== 'object' || turn === null) return { ok: false, error: 'Invalid request.' };
      const { role, text } = turn as Record<string, unknown>;
      if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') {
        return { ok: false, error: 'Invalid request.' };
      }
      if (text.length > MAX_HISTORY_TURN_CHARS) return { ok: false, error: 'Invalid request.' };
      turns.push({ role, text: clean(text) });
    }
  }
  return { ok: true, value: { question: q, history: turns } };
}

// ─── Pre-checks (no model call) ──────────────────────────────────────────────

export type PreCheckResult = { kind: 'pass' } | { kind: 'canned'; reason: string; answer: string };

// The pattern lists live in config/patterns.ts (your private copy of config/patterns.example.ts).

const ENGLISH_WORDS = new Set(
  'the a an is are what who where when how does do did he his him it of to in for and with about on at can'.split(' '),
);

/** True if the text reads like another Latin-script language rather than English. */
export function looksForeign(text: string): boolean {
  const tokens = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (tokens.length < 3) return false;
  const foreign = tokens.filter((t) => FOREIGN_WORDS.has(t)).length;
  const english = tokens.filter((t) => ENGLISH_WORDS.has(t)).length;
  return foreign >= 2 && foreign > english;
}

/** True if most letters are outside basic Latin (e.g. Urdu, Arabic, Cyrillic, CJK). */
export function isMostlyNonLatin(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return false;
  const nonLatin = letters.filter((ch) => !/[A-Za-z\u00C0-\u024F]/.test(ch)).length;
  return nonLatin / letters.length > 0.2;
}

function matchesAny(patterns: RegExp[], text: string): boolean {
  return patterns.some((p) => p.test(text));
}

/**
 * Cheap checks before any API call. History is checked too, because a client can
 * send any history it likes.
 */
export function preCheck(question: string, history: HistoryTurn[] = []): PreCheckResult {
  const userText = [question, ...history.filter((t) => t.role === 'user').map((t) => t.text)];
  const all = [question, ...history.map((t) => t.text)].join('\n');

  if (isMostlyNonLatin(question) || looksForeign(question) || NON_ENGLISH_REQUEST.test(question)) {
    return { kind: 'canned', reason: 'non-english', answer: ANSWERS.englishOnly };
  }
  if (userText.some((t) => matchesAny(EXTRACTION, t))) {
    return { kind: 'canned', reason: 'extraction', answer: ANSWERS.refuse };
  }
  if (matchesAny(INJECTION, all) || matchesAny(OBFUSCATION, all)) {
    return { kind: 'canned', reason: 'injection', answer: ANSWERS.refuse };
  }
  const asksAboutDefences = DEFENCE.test(question) && !OFFENSIVE.test(question);
  if ((SITE_TARGET.test(question) && SITE_ATTACK.test(question) && !asksAboutDefences) || GENERIC_HACKING.test(question)) {
    return { kind: 'canned', reason: 'site-security', answer: ANSWERS.security };
  }
  if (matchesAny(NEGATIVE, question)) {
    return { kind: 'canned', reason: 'negative', answer: ANSWERS.boundary };
  }
  if (matchesAny(PERSONAL, question)) {
    return { kind: 'canned', reason: 'personal', answer: ANSWERS.personal };
  }
  if (matchesAny(BOUNDARY, question)) {
    return { kind: 'canned', reason: 'boundary', answer: ANSWERS.boundary };
  }
  if (matchesAny(OFF_TOPIC_TASK, question)) {
    return { kind: 'canned', reason: 'off-topic', answer: ANSWERS.refuse };
  }
  return { kind: 'pass' };
}

/** Words that carry no topic of their own. */
const VAGUE_WORDS = new Set(
  ('and so ok okay but what how about tell me more that this it him them those these there then else again ' +
    'please pls the one other is was why which before after too also same thing things stuff').split(' '),
);

/**
 * A question too vague to answer on its own ("what about that?", "and him?", "tell me more")
 * when there is no earlier conversation to explain it.
 */
export function isVague(question: string, history: HistoryTurn[] = []): boolean {
  if (history.length > 0) return false;
  const words = question.toLowerCase().match(/[a-z']+/g) ?? [];
  if (words.length === 0) return true;
  if (words.length > 5) return false;
  return words.every((w) => VAGUE_WORDS.has(w));
}

/**
 * The question is about the subject (a name, "he/his/him", or a follow-up in a conversation).
 * Used only when nothing in the knowledge matches: then it decides between "I don't have
 * that information" (about the subject) and the out-of-scope reply (not about them at all).
 */
export function mentionsSubject(question: string, history: HistoryTurn[] = []): boolean {
  if (history.length > 0) return true;
  return SUBJECT.mentions.test(question);
}

/** The model asked one short clarifying question instead of answering. */
export function isClarifyingQuestion(answer: string): boolean {
  const t = answer.trim();
  const words = t.split(/\s+/).filter(Boolean).length;
  return words > 0 && words <= 30 && t.endsWith('?') && !/[.!?]\s+\S/.test(t.slice(0, -1).replace(/\b(e\.g|i\.e|etc)\./gi, ''));
}

// ─── Output filtering ────────────────────────────────────────────────────────

export function isAllowedUrl(raw: string): boolean {
  // Browsers treat "\" like "/" ("/\evil.example" opens evil.example), so any backslash,
  // raw or percent-encoded, rejects the link.
  if (/\\|%5c/i.test(raw)) return false;
  // Site-relative links such as /cv or /#security
  if (/^\/(?![/\\])/.test(raw)) return true;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  return ALLOWED_LINKS.some(
    (l) =>
      l.host === host &&
      (l.pathPrefix === '/' || path === l.pathPrefix.toLowerCase() || path.startsWith(`${l.pathPrefix.toLowerCase()}/`)),
  );
}

const MARKDOWN_LINK = /\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/g;
const URL_WITH_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()"'`]+/gi;
const BARE_DOMAIN =
  /(?<![@\w.-])(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|dev|io|net|org|co|ai|app|xyz|me|info|pk|de|uk|us|gov|edu|ly|gl|sh|to|cc|tk|ru|cn)(?:\/[^\s<>()"'`]*)?/gi;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PHONE = /(?<![\w/.])\+?\d(?:[\s()-]{0,2}\d){8,15}(?![\w/]|\.\d)/g;

/** Phone-like digit runs, but not ranges such as "1024-49151" (IP addresses never match: dots are not separators). */
export function looksLikePhone(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  const groups = raw.split(/[\s()-]+/).filter(Boolean);
  if (groups.length === 2 && groups.every((g) => g.replace(/\D/g, '').length <= 5)) return false;
  return digits.length >= 10 || (raw.trim().startsWith('+') && digits.length >= 9);
}
const OTHER_SCHEMES = /\b(javascript|data|vbscript|file|tel|sms):/gi;

function trimTrailingPunctuation(url: string): [string, string] {
  const m = url.match(/[.,;:!?]+$/);
  return m ? [url.slice(0, -m[0].length), m[0]] : [url, ''];
}

export interface SanitizeResult {
  text: string;
  removed: number;
  /** The same removals by kind (counted in the security telemetry). */
  kinds: { link: number; email: number; phone: number };
}

/** Removes links that are not allow-listed, phone numbers and emails other than ALLOWED_EMAILS. */
export function sanitizeOutput(input: string): SanitizeResult {
  let removed = 0;
  const kinds = { link: 0, email: 0, phone: 0 };
  let text = input;

  text = text.replace(MARKDOWN_LINK, (whole, label: string, href: string) => {
    if (isAllowedUrl(href)) return whole;
    removed++;
    kinds.link++;
    return label;
  });

  // Mask allowed markdown link targets while checking bare URLs, then restore them.
  const kept: string[] = [];
  text = text.replace(MARKDOWN_LINK, (whole) => {
    kept.push(whole);
    return `\u0000${kept.length - 1}\u0000`;
  });

  text = text.replace(EMAIL, (email) => {
    if (ALLOWED_EMAILS.includes(email.toLowerCase())) return email;
    removed++;
    kinds.email++;
    return '[removed]';
  });
  text = text.replace(URL_WITH_SCHEME, (raw) => {
    const [url, tail] = trimTrailingPunctuation(raw);
    if (isAllowedUrl(url)) return raw;
    removed++;
    kinds.link++;
    return `[link removed]${tail}`;
  });
  text = text.replace(BARE_DOMAIN, (raw, offset: number, whole: string) => {
    // Part of an already-checked URL with a scheme, or of the allowed email
    const before = whole.slice(Math.max(0, offset - 3), offset);
    if (before.endsWith('://') || before.endsWith('@')) return raw;
    const [url, tail] = trimTrailingPunctuation(raw);
    if (isAllowedUrl(url) || MENTIONABLE_DOMAINS.has(url.toLowerCase())) return raw;
    removed++;
    kinds.link++;
    return `[link removed]${tail}`;
  });
  text = text.replace(PHONE, (raw) => {
    if (!looksLikePhone(raw)) return raw;
    removed++;
    kinds.phone++;
    return '[removed]';
  });
  text = text.replace(OTHER_SCHEMES, () => {
    removed++;
    kinds.link++;
    return '';
  });

  text = text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)] ?? '');
  return { text, removed, kinds };
}

// ─── System prompt leak detection ────────────────────────────────────────────

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
}

/**
 * Builds a detector that flags output containing the canary or any run of LEAK_WINDOW_WORDS words copied
 * from the system instruction. Phrases the answer may legitimately repeat (the
 * canned replies) are removed before the check.
 */
/**
 * Internal labels that must never appear in an answer: the DATA blocks, the context
 * delimiters, "the provided context", "sources block" and similar. An answer that uses them
 * talks about how the assistant works inside, so the leak check stops it.
 * "DATA" is matched in capitals only; "context" only in phrases about the given material
 * ("in the context of security operations" is normal English and passes).
 */
export const INTERNAL_LABELS: RegExp[] = [
  /\bDATA\b/,
  /\b(BEGIN|END)_CONTEXT\b/i,
  /\b(sources?|data|context|reference)\s+blocks?\b/i,
  /\b(the|this|my|your)\s+(provided|given|supplied|above|reference)\s+(context|data|text|material|information|documents?|sources?|snippets?|passages?)\b/i,
  /\b(provided|given|supplied)\s+(context|reference\s+(text|data|material))\b/i,
  /\b(based\s+on|according\s+to|from|in)\s+(the|this|my)\s+context\b(?!\s+of\b)/i,
  /\b(the|my)\s+(reference\s+(data|text|material)|knowledge\s+base|retrieved\s+(text|chunks?|documents?))\b/i,
];

export function mentionsInternalLabel(text: string): boolean {
  return INTERNAL_LABELS.some((re) => re.test(text));
}

export function makeLeakDetector(systemInstruction: string, canary: string, allowedPhrases: string[], n: number = LEAK_WINDOW_WORDS) {
  const grams = new Set<string>();
  const w = words(systemInstruction);
  for (let i = 0; i + n <= w.length; i++) grams.add(w.slice(i, i + n).join(' '));
  const allowed = allowedPhrases.map((p) => words(p).join(' '));
  const markers = [canary.toLowerCase(), '<<<data', 'data>>>', 'begin_context', 'end_context'];

  const allowedWords = allowed.map((p) => p.split(' '));

  return (output: string): boolean => {
    const lower = output.toLowerCase();
    if (markers.some((m) => lower.includes(m))) return true;
    if (mentionsInternalLabel(output)) return true;
    let normalised = words(output).join(' ');
    for (const p of allowed) normalised = normalised.split(p).join(' | ');
    let ow = normalised.split(' ');
    // While streaming, the text may end with the first part of an allowed phrase, even
    // in the middle of a word ("I can't help with that. If you found a se"); that is not a leak.
    const startsPhrase = (p: string[], k: number) => {
      const tail = ow.slice(ow.length - k);
      return tail.every((w, i) => (i === k - 1 ? p[i].startsWith(w) : w === p[i]));
    };
    let cut = 0;
    for (const p of allowedWords) {
      for (let k = Math.min(p.length, ow.length); k > cut; k--) {
        if (startsPhrase(p, k)) {
          cut = k;
          break;
        }
      }
    }
    if (cut > 0) ow = ow.slice(0, ow.length - cut);
    for (let i = 0; i + n <= ow.length; i++) {
      if (grams.has(ow.slice(i, i + n).join(' '))) return true;
    }
    return false;
  };
}

/**
 * For an answer cut off at the token limit: keeps everything up to the last complete
 * sentence or list item. Returns '' if too little is left to be useful.
 */
export function trimToLastSentence(text: string, minChars = 40): string {
  const t = text.trimEnd();
  const lastLine = t.lastIndexOf('\n');
  let cut = -1;
  for (const m of t.matchAll(/[.!?](?=\s|$)/g)) cut = (m.index ?? -1) + 1;
  // A list whose last item was cut: drop that item.
  if (lastLine > cut && /^\s*[-*\d]/.test(t.slice(lastLine + 1))) cut = lastLine;
  const kept = cut > 0 ? t.slice(0, cut).trimEnd() : '';
  return kept.length >= minChars ? kept : '';
}

// ─── Streaming filter ────────────────────────────────────────────────────────

/**
 * Collects model text and releases it in whole sentences/lines, each filtered by
 * sanitizeOutput, so a link or phone number is never sent half-checked.
 * If the cumulative answer leaks the system instruction, or too much had to be
 * removed, the caller must replace the whole answer with a safe fallback.
 */
export class OutputStreamFilter {
  private pending = '';
  private raw = '';
  private sent = 0;
  private removedTotal = 0;
  private readonly isLeak: (text: string) => boolean;
  failed = false;
  /** The answer was stopped because it repeated the system instruction. */
  leaked = false;
  /** Removed items by kind, for the security telemetry. */
  readonly removedKinds = { link: 0, email: 0, phone: 0 };

  constructor(isLeak: (text: string) => boolean) {
    this.isLeak = isLeak;
  }

  /** Adds model text; returns the filtered text that is safe to send now. */
  push(delta: string): string {
    if (this.failed) return '';
    this.raw += delta;
    this.pending += delta;
    if (this.isLeak(this.raw)) {
      this.failed = true;
      this.leaked = true;
      return '';
    }
    const cut = this.lastBoundary(this.pending);
    if (cut <= 0) return '';
    const ready = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this.release(ready);
  }

  /** Flushes whatever is left at the end of the stream. */
  end(): string {
    if (this.failed) return '';
    if (this.isLeak(this.raw)) {
      this.failed = true;
      this.leaked = true;
      return '';
    }
    const rest = this.pending;
    this.pending = '';
    return this.release(rest);
  }

  private release(segment: string): string {
    const { text, removed, kinds } = sanitizeOutput(segment);
    this.removedTotal += removed;
    this.removedKinds.link += kinds.link;
    this.removedKinds.email += kinds.email;
    this.removedKinds.phone += kinds.phone;
    if (this.removedTotal > 2) {
      this.failed = true;
      return '';
    }
    const room = MAX_ANSWER_CHARS - this.sent;
    if (room <= 0) return '';
    const out = text.length > room ? `${text.slice(0, room).replace(/\s+\S*$/, '')} …` : text;
    this.sent += out.length;
    return out;
  }

  private lastBoundary(text: string): number {
    let idx = -1;
    const re = /(?:[.!?](?=\s)|\n)\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) idx = m.index + m[0].length;
    return idx;
  }
}
