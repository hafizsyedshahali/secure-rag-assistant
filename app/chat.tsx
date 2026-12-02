'use client';

// Minimal chat page for local testing. Answers are rendered as plain text (React text nodes,
// never HTML), and source links are shown only when they are https or site-relative; the server
// has already filtered every link in the answer itself.

import { useState, type FormEvent } from 'react';

interface Turn {
  role: 'user' | 'assistant';
  text: string;
  sources?: { title: string; url: string }[];
}

type Event = { t: 'delta' | 'replace'; v: string } | { t: 'sources'; v: { title: string; url: string }[] } | { t: 'done' } | { t: 'dev' };

function safeHref(url: string): string | null {
  return /^\/(?![/\\])/.test(url) || /^https:\/\/[^\s\\]+$/.test(url) ? url : null;
}

export function Chat({ starters }: { starters: readonly string[] }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    // The server re-checks every history turn; only the last few are sent.
    const history = turns.slice(-6).map(({ role, text }) => ({ role, text: text.slice(0, 500) }));
    setTurns((t) => [...t, { role: 'user', text: q }, { role: 'assistant', text: '' }]);
    setInput('');
    setBusy(true);
    const update = (fn: (a: Turn) => Turn) => setTurns((t) => [...t.slice(0, -1), fn(t[t.length - 1])]);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: q, history }),
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        update((a) => ({ ...a, text: body?.message ?? 'Something went wrong. Please try again later.' }));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const e = JSON.parse(line) as Event;
          if (e.t === 'delta') update((a) => ({ ...a, text: a.text + e.v }));
          else if (e.t === 'replace') update((a) => ({ ...a, text: e.v }));
          else if (e.t === 'sources') update((a) => ({ ...a, sources: e.v }));
        }
      }
    } catch {
      update((a) => ({ ...a, text: 'Something went wrong. Please try again later.' }));
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void ask(input);
  }

  return (
    <>
      {turns.length === 0 && (
        <div className="starters">
          {starters.map((s) => (
            <button key={s} type="button" onClick={() => void ask(s)}>
              {s}
            </button>
          ))}
        </div>
      )}
      <div className="log" aria-live="polite">
        {turns.map((t, i) => (
          <div key={i} className={`turn ${t.role}`}>
            <span className="label">{t.role === 'user' ? 'You' : 'Assistant'}</span>
            {t.text || (busy && i === turns.length - 1 ? '…' : '')}
            {t.sources && t.sources.length > 0 && (
              <div className="sources">
                Sources:{' '}
                {t.sources.map((s, j) => {
                  const href = safeHref(s.url);
                  return (
                    <span key={s.url}>
                      {j > 0 && ', '}
                      {href ? (
                        <a href={href} rel="noopener noreferrer">
                          {s.title}
                        </a>
                      ) : (
                        s.title
                      )}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </div>
      <form onSubmit={onSubmit}>
        <label htmlFor="q" className="label" style={{ position: 'absolute', left: '-9999px' }}>
          Your question
        </label>
        <input id="q" value={input} onChange={(e) => setInput(e.target.value)} maxLength={500} placeholder="Ask a question" autoComplete="off" />
        <button type="submit" disabled={busy || !input.trim()}>
          Ask
        </button>
      </form>
    </>
  );
}
