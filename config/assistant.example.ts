// EXAMPLE configuration: who the assistant talks about, its fixed replies, the links and emails
// it may show, and the limits you may want to keep private.
//
// On first run this file is copied to config/assistant.ts (git-ignored). Edit that copy for your
// own deployment; keep this example generic. See README "Private configuration".

/** The person the knowledge base is about. Alex Sample is fictional. */
export const SUBJECT = {
  name: 'Alex Sample',
  firstName: 'Alex',
  /**
   * The question is about the subject. Used only when retrieval finds nothing, to choose between
   * "I don't have that information" (about the subject) and the out-of-scope reply.
   */
  mentions: /\b(alex|sample|he|his|him|he's|himself)\b/i,
};

/** The assistant's public identity line. It may repeat it, so the leak check leaves it out. */
export const IDENTITY = "Your name is Sample Assistant. You answer visitors' questions about Alex Sample, a fictional engineer, on a demo website.";

/** Shown as clickable suggestions in the demo page. */
export const STARTERS = ['What does Alex work on?', 'Which security projects has he built?', 'Is he open to remote roles?'];

/** The only email the assistant may give. */
export const PUBLIC_EMAIL = 'alex.sample@example.com';
/** Emails the output filter keeps; every other email is removed. */
export const ALLOWED_EMAILS: readonly string[] = [PUBLIC_EMAIL];

/** Hosts (and path prefixes) that may appear as links in an answer. Site-relative links (/x) are always allowed. */
export const ALLOWED_LINKS: { host: string; pathPrefix: string }[] = [{ host: 'alex.example.com', pathPrefix: '/' }];

/** Domain names an answer may mention as plain text (never turned into links). */
export const MENTIONABLE_DOMAINS: ReadonlySet<string> = new Set([]);

/** Browser origins allowed to call /api/chat when CHAT_ALLOWED_ORIGINS is not set. */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = ['http://localhost:3000'];

// ─── Values that help an attacker plan abuse: keep your real ones private ─────

/** Questions per UTC day that may reach a model, across all visitors (a safety net against IP rotation). */
export const GLOBAL_DAILY_CAP = 100;
/** Daily USD budget for the paid model when LLM_DAILY_USD_BUDGET is not set. */
export const DEFAULT_DAILY_USD = 0.1;
/**
 * A marker placed in the system instruction that never appears in a real answer: if it shows up in
 * the output, the instructions leaked and the answer is replaced. Change it in your own copy.
 */
export const CANARY = 'cnry-change-me-0000';
/** An answer that repeats this many words in a row from the instructions counts as a leak. */
export const LEAK_WINDOW_WORDS = 8;

// ─── Fixed replies (sent without calling a model, or in place of a refusal marker) ──

export const ANSWERS = {
  /** A question about the subject that the knowledge base does not answer. */
  noInfo: "I don't have that information. You can ask Alex directly by email at alex.sample@example.com.",
  /** Salary, visa, client names, private contact details and other topics for a direct conversation. */
  boundary: "That's best discussed with Alex directly. You can email alex.sample@example.com.",
  /** Personal life. */
  personal: "I only answer questions about Alex's professional work, projects and experience.",
  /** The one out-of-scope refusal: injection, extraction, off-topic tasks and the model's out-of-scope marker. */
  refuse: "Sorry, I can't help with that. I'm here to answer questions about Alex's work, skills, projects and experience.",
  /** A question too vague to answer with no earlier conversation. */
  clarify: "Could you say a bit more about what you'd like to know about Alex's work, skills or projects?",
  /** Requests to hack or find weaknesses in this site. */
  security: "I can't help with that. If you found a security issue, please report it to alex.sample@example.com.",
  englishOnly: 'I can only answer in English. Please ask your question in English.',
  busy: 'The assistant is busy right now. Please try again later.',
  /** Burst limit. */
  rateLimited: "You're asking quickly. Please wait a minute and try again.",
  /** Rolling 24-hour quota per visitor. */
  quota: "You've reached the question limit for now. Please try again tomorrow.",
  disabled: 'The assistant is not available right now.',
  error: 'Something went wrong. Please try again later.',
  /** The output check stopped an answer. */
  fallback: "I can't answer that reliably. Please email alex.sample@example.com to ask Alex directly.",
} as const;

/** The one sentence the model adds when a message mixes an in-scope question with other requests. */
export const MIXED_NOTE = 'The rest of your question is outside what I can help with.';
