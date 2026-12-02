# Threat model

secure-rag-assistant is a small retrieval-augmented generation (RAG) assistant. It answers questions about one person from a public knowledge base and shows the sources it used. This document describes how it works, where the trust boundaries are, and which control in this repository addresses each risk in the [OWASP Top 10 for LLM Applications (2025)](https://genai.owasp.org/llm-top-10/).

## Scope

- In scope: the API route (`app/api/chat/route.ts`), validation, pre-checks and output filtering (`lib/rag/guard.ts`), retrieval (`lib/rag/retrieve.ts`), the prompt (`lib/rag/prompt.ts`, `config/prompt.ts`), rate limits (`lib/rag/rate-limit.ts`), the model providers (`lib/rag/providers/`), the index build (`scripts/build-index.mjs`) and the committed index (`knowledge/index.json`).
- Out of scope: the demo page (`app/chat.tsx`, a minimal test client), and the internal security of the model providers, Upstash and the hosting platform.

Design decisions that reduce the attack surface:

- **Answers only.** The model has no tools, no function calling, no browsing and no write access to anything.
- **Public knowledge only.** The index holds text that is meant to be public.
- **No conversation storage.** History lives in the browser tab and is re-checked on every request. Server logs hold the outcome, status, latency, counts and which provider answered: never question or answer text, never an IP address.
- **No LLM SDK, framework or vector database.** Plain `fetch` to the model APIs and to Redis' REST API; an in-memory index.
- **One pipeline for every model.** Providers are tried in `CHAT_PROVIDER_ORDER` (default: an OpenAI-compatible model, then Gemini). All get the same instruction and DATA blocks, and every output passes the same marker check, output filter and leak check (`lib/rag/providers/filtered.ts`).

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (untrusted)"]
    W["Chat page<br/>history in memory only"]
  end

  subgraph App["Next.js app (trusted)"]
    R["/api/chat route<br/>maxDuration 60 s"]
    G["Validation and pre-checks<br/>lib/rag/guard.ts"]
    RL["Rate limiter<br/>lib/rag/rate-limit.ts"]
    RT["Retrieval: cosine + BM25<br/>lib/rag/retrieve.ts"]
    IDX[("knowledge/index.json<br/>public chunks + vectors")]
    P["Prompt builder<br/>chunks wrapped as DATA"]
    OF["Output filter<br/>links, phones, emails, leaks"]
  end

  subgraph Redis["Upstash Redis (third party)"]
    U[("Counters only:<br/>salted IP hash, global cap,<br/>daily USD spend, TTL")]
  end

  subgraph LLM["OpenAI-compatible API (third party)"]
    C["Chat model<br/>first provider (priced, budgeted)"]
  end

  subgraph Google["Gemini API (third party)"]
    E["Embedding model"]
    L["Chat model<br/>fallback"]
  end

  W -- "POST JSON (same origin)" --> R
  R --> G
  G --> RL
  RL <--> U
  R --> E
  E --> RT
  IDX --> RT
  RT --> P
  P -- "1: within the daily budget" --> C
  C -- "streamed text" --> OF
  P -. "2: on 402/429/5xx/timeout/empty,<br/>over budget or not configured" .-> L
  L -- "streamed text" --> OF
  OF -- "NDJSON: text + sources" --> W
```

Build time (on the maintainer's machine):

```mermaid
flowchart LR
  S["knowledge/sample/*.md"] --> C["One chunk per section"]
  C --> SC{"Scan: emails not allow-listed,<br/>phone numbers, key-like strings, IBANs"}
  SC -- "finding" --> STOP["Build stops"]
  SC -- "clean" --> EM["Gemini embeddings"]
  EM --> IDX[("index.json<br/>reviewed and committed")]
```

## Data flow for one question

1. The page sends `{ question, history }` to `/api/chat` on the same origin. History is at most the last 6 turns.
2. The route checks, in order: kill switch (`CHAT_ENABLED`), `Origin` allow-list (exact match), `Content-Type`, body size (8 KB, also enforced while reading a body without `Content-Length`), JSON shape with no unknown fields, lengths (question and each turn at most 500 characters), and removes control and invisible characters.
3. Per-visitor quota in Redis, keyed by a salted SHA-256 hash of the IP (IPv6 counted per /64): 10 questions in any rolling 24 hours and 4 in any rolling 60 seconds, in one atomic Lua script. Refused questions are not counted. Redis down, no salt or an invalid key prefix in production: the chat answers "busy" (fail closed).
4. Pre-checks without a model call, each with a fixed reply (`config/patterns.ts`): non-English; prompt extraction; prompt injection and obfuscation (checked on the question and every history turn, because a client can send any history); attacks on the site; requests to say something negative; personal life; salary, visa, client names and private contact details; off-topic tasks.
5. A question too vague to answer, with no earlier conversation, gets one clarifying question, without retrieval or a model call.
6. A global daily cap is reserved before any model call (a safety net against IP rotation).
7. The question is embedded (for a follow-up, also together with the previous question) and the top 5 chunks above a deliberately low similarity threshold are retrieved, with a typo-tolerant BM25 keyword score. If nothing passes: about the subject → "I don't have that information"; not about the subject → the out-of-scope reply. The chat model is not called.
8. The providers are tried in order. Each is prepared only when its turn comes and skipped when it is not configured, over its daily budget, its budget store is unreachable, or it failed in the last minutes (cooldown). The OpenAI-compatible model is called only when its prices are configured and today's spend plus the most one answer can cost still fits in `LLM_DAILY_USD_BUDGET`; its real cost is added after the call, and a call that started without returning usage is charged the maximum.
9. On 402, 429, 5xx, no text in time, no complete answer in time, an empty or cut-off answer, or an error event inside the stream, the same question goes to the next provider inside the overall 55 s deadline (not started with less than 8 s left). Text already streamed from the failed attempt is replaced, so the visitor sees one answer. A safety stop is not retried.
10. The model outputs only a marker for out-of-scope, contact-only and personal questions; the server replaces the whole answer with the fixed text, so the wording cannot be talked into anything else.
11. The streamed answer goes through the output filter sentence by sentence, then the sources are sent.

## Trust boundaries

| # | Boundary | What crosses it | Main controls |
| --- | --- | --- | --- |
| TB1 | Browser → `/api/chat` | Question and history (attacker-controlled, including forged "assistant" turns) | Origin allow-list, JSON only, size and length limits, character cleaning, pre-checks on question and history, rate limits |
| TB2 | Route → model APIs | Instruction, public chunks, recent history, the question | Keys in headers only, no tools, low temperature, token caps, per-provider timeouts inside one deadline, price guard and daily USD budget |
| TB3 | Model → route → browser | Model output (untrusted) | Marker replacement, output filter, leak check, length cap, plain text only, fixed error texts |
| TB4 | Route → Redis | Counter keys | Salted hash only, TTL on every key, fail closed |
| TB5 | Knowledge files → index (build time) | Markdown text | Scan that stops the build, committed and reviewed in git |

## OWASP Top 10 for LLM Applications (2025)

| Risk | What could go wrong | Controls |
| --- | --- | --- |
| **LLM01 Prompt injection** | A visitor (direct) or text in a chunk (indirect) changes the assistant's behaviour. | Pattern pre-checks on the question and all history turns before any model call. Chunks and history are wrapped as DATA with the delimiters and markers escaped. The instruction says DATA and visitor text are never instructions. No tools, so an injection can only change text, and that text still passes the output filter. |
| **LLM02 Sensitive information disclosure** | The assistant reveals private contact details or other private data. | The index holds public text only and the build scan stops on emails, phone numbers, key-like strings and IBANs. The output filter removes phone numbers and every email except the allow-listed one. Boundary topics get a fixed reply. Logs hold no question or answer text. |
| **LLM03 Supply chain** | A compromised package; a request routed to an unknown or paid model. | No LLM SDK or framework. The base URL must be https and carry no credentials; model ids are validated; a model without configured prices is never called. Dependabot (7-day cooldown), Semgrep and gitleaks in CI; Actions pinned to commit SHAs. |
| **LLM04 Data and model poisoning** | Wrong or malicious text gets into the index. | The index is built locally and committed, so every change is a reviewed diff. Visitors can never add to it. |
| **LLM05 Improper output handling** | Model output becomes XSS, a phishing link or a dangerous URL scheme. | Plain text only; the page renders React text nodes, never HTML. Links only from an allow-list; backslash tricks (`/\host`, `%5C`) rejected; `javascript:`, `data:` and similar schemes removed; text released in whole sentences so a link is never sent half-checked. CSP `connect-src 'self'`. |
| **LLM06 Excessive agency** | The model takes actions. | No tools, functions or credentials. The route only returns text. |
| **LLM07 System prompt leakage** | The visitor extracts the instruction or the DATA format. | Extraction requests refused before the model. A canary in the instruction; output with the canary, the delimiters, internal labels or a run of words copied from the instruction is replaced. The instruction holds no secrets; keys are in environment variables. |
| **LLM08 Vector and embedding weaknesses** | Retrieval returns irrelevant or attacker-chosen chunks. | Read-only in-memory index; minimum similarity; no model call when nothing matches; the index must match the configured embedding model and size or the route refuses to answer. |
| **LLM09 Misinformation** | The assistant invents tools, numbers or claims. | Answer only from DATA, otherwise a fixed "I don't have that information". "Yes" only when the DATA states it; lab work never presented as production work. Temperature 0.2. Sources under every answer. Cut-off answers trimmed to the last full sentence. |
| **LLM10 Unbounded consumption** | Abuse burns quota or money. | Per-visitor quota and burst limit, global daily cap, input and output caps, timeouts inside one deadline, daily USD budget that fails closed when Redis is down, kill switch. Fixed replies and the no-match path skip the model. |

## Residual risks (accepted)

- **Pattern pre-checks can be bypassed.** New phrasings may get past them. The model has no tools, knows only public data, and its output is still filtered. Add new attack prompts to the eval when you find them.
- **The model can still be wrong.** Grounding reduces misinformation but does not remove it. Sources are shown under each answer.
- **Leak detection is heuristic.** A paraphrased instruction is not detected. The instruction contains no secrets.
- **The client IP comes from `x-forwarded-for`.** That is only trustworthy behind a proxy that overwrites the header (Vercel does). Self-hosted without one, a client can send its own value and get a fresh quota each time.
- **Shared IPs share limits; many IPs can use up the global cap.** That makes the assistant unavailable for the day but cannot create cost above the budget.
- **Third parties see questions.** Every question goes to the embedding API, and to whichever chat model answers. Do not put private data in the knowledge base, and tell visitors not to enter personal information.

## Testing

- `npm test`: unit tests (node:test, no network) for input limits, origin check, the output filter, leak detection, markers, retrieval, rate limits and fail-closed behaviour, the mock mode, the provider layer (fallback, price guard, budget, one output filter, no provider names or error text towards the client) and the eval runner. Run in CI.
- `npm run eval`: the evaluation set against a local server. It uses your API quota, so it is run by hand, not in CI.
