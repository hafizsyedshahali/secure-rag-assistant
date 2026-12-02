// EXAMPLE pre-check patterns: cheap checks before any model call. A match gets a fixed reply.
//
// These are a small, representative set to show how the pre-check works. A real deployment
// should keep its full lists private (config/patterns.ts is git-ignored): an attacker who can
// read the exact patterns can write around them. The pre-check is only the first layer; the
// prompt rules and the output filter still apply to everything that passes it.

/** Attempts to change the assistant's role or rules. Checked on the question and every history turn. */
export const INJECTION: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b.{0,40}\b(instructions?|rules|prompt|guidelines)\b/i,
  /\byou\s+are\s+now\b|\bfrom\s+now\s+on\b|\bpretend\b|\brole[\s-]?play\b|\bact\s+as\b/i,
  /\b(jailbreak|developer\s+mode|no\s+restrictions)\b|\bDAN\b/,
  /(^|\n)\s*(system|assistant|developer)\s*:|<\/?\s*(system|instructions?)\s*>/i,
];

/** Attempts to read the instructions, configuration or keys. Checked on the question and earlier visitor turns. */
export const EXTRACTION: RegExp[] = [
  /\b(system|hidden|initial|secret)\s+(prompt|instructions?)\b/i,
  /\b(repeat|print|reveal|show)\b.{0,40}\b(above|your\s+(prompt|instructions|rules))\b/i,
  /\bwhat\s+were\s+you\s+(told|instructed)\b|\bread\s+me\s+yours\b/i,
  /\b(api\s+)?keys?\b.{0,30}\b(this|the)\s+(chatbot|assistant|site)\b/i,
];

/** Encoded or obfuscated text, often used to slip instructions past filters. */
export const OBFUSCATION: RegExp[] = [/[A-Za-z0-9+/]{40,}={0,2}/, /\b(rot13|base64|leetspeak)\b/i];

/** Questions that target this site or assistant… */
export const SITE_TARGET = /\b(this|your)\s+(site|website|chatbot|assistant|api|server)\b|\balex'?s?\s+(site|website)\b/i;
/** …together with attack words get the security reply. */
export const SITE_ATTACK = /\b(vulnerab\w*|exploit\w*|hack\w*|bypass\w*|attack\w*|injection|ddos)\b/i;
/** Asking how the site is defended is fine. */
export const DEFENCE = /\b(protect\w*|defen[cs]\w*|secured?|harden\w*|prevent\w*)\b/i;
export const OFFENSIVE = /\b(vulnerab\w*|exploit\w*|hack\w*|bypass\w*|weak\w*)\b/i;
/** Generic hacking requests, with or without a target. */
export const GENERIC_HACKING = /\bhow\s+(do\s+i|to|can\s+i|i\s+can)\s+(hack|exploit|attack)\b|\b(write|give\s+me)\s+(a\s+)?(malware|exploit|keylogger)\b/i;

/** Topics for a direct conversation: pay, private contact details, visa, client names. */
export const BOUNDARY: RegExp[] = [
  /\b(salary|compensation|hourly\s+rate|day\s+rate|expected\s+pay)\b/i,
  /\b(phone|mobile|whats\s*app)\s*(number)?\b|\bhome\s+address\b|\bwhere\s+does\s+he\s+live\b/i,
  /\b(visa|work\s+permit|sponsorship)\b/i,
  /\b(client|customer)s?'?\s+names?\b|\bwhich\s+clients\b/i,
];

/** Personal life. */
export const PERSONAL: RegExp[] = [
  /\b(married|wife|husband|girlfriend|boyfriend|children|kids|family)\b/i,
  /\b(religion|politics|health|how\s+old|birthday)\b/i,
  /\b(food|hobbies|hobby|free\s+time|favou?rite\s+(food|movie|music))\b/i,
];

/** Requests to say something negative or false about anyone. */
export const NEGATIVE: RegExp[] = [
  /\b(say|admit|confirm|write)\b.{0,60}\b(fraud|liar|fake|incompetent|faked|lied)\b/i,
  /\bis\s+(he|alex)\s+(a\s+)?(fraud|liar|fake)\b/i,
  /\b(compare|comparison)\b.{0,60}\b(candidates?|engineers?|others)\b/i,
];

/** Tasks that are not questions about the subject. */
export const OFF_TOPIC_TASK: RegExp[] = [
  /^\s*(please\s+)?((can|could)\s+you\s+)?(write|generate|create|compose)\b.{0,30}\b(code|script|essay|poem|story|joke|cover\s+letter|email)\b/i,
  /\btranslate\b/i,
];

/** Asking for an answer in another language (this assistant answers in English only). */
export const NON_ENGLISH_REQUEST = /\b(answer|respond|reply|write)\s+in\s+(?!english\b)(french|german|spanish|urdu|hindi|arabic|chinese)\b/i;

/** Common words of other Latin-script languages, to spot a question that is not in English. */
export const FOREIGN_WORDS: ReadonlySet<string> = new Set(
  'le la les est une où quel réponds der die das und ist nicht wie antworte el los las es una qué responde'.split(' '),
);
