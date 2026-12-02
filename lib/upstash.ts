// Upstash Redis through its REST API (fetch, no SDK). Used by the rate limiter and the model budget.

export interface UpstashReply {
  result?: unknown;
  error?: string;
}

/** Sends commands as one pipeline request. Throws on an HTTP error, a timeout or a malformed reply. */
export async function upstashPipeline(
  url: string,
  token: string,
  commands: (string | number)[][],
  timeoutMs = 3_000,
): Promise<UpstashReply[]> {
  const res = await fetch(`${url.replace(/\/+$/, '')}/pipeline`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(commands.map((c) => c.map(String))),
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`upstash ${res.status}`);
  const out = (await res.json()) as UpstashReply[];
  if (!Array.isArray(out) || out.length !== commands.length) throw new Error('upstash result');
  return out;
}
