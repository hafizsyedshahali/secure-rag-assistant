// Reads a server-sent-events body and yields the payload of each `data:` line.
// Comment lines (": keep-alive") and other fields are skipped.

export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
      }
    }
    const last = buffer.trim();
    if (last.startsWith('data:')) yield last.slice(5).trim();
  } finally {
    // Stops the download when the consumer stops early (filter, timeout, error).
    await reader.cancel().catch(() => {});
  }
}

/** A signal that aborts at the deadline (absolute ms) or after maxMs, whichever is first. */
export function deadlineSignal(deadline: number, maxMs: number): AbortSignal {
  return AbortSignal.timeout(Math.max(1, Math.min(maxMs, deadline - Date.now())));
}
