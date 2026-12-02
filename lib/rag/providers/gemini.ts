// Gemini chat provider (GEMINI_CHAT_MODEL), REST via fetch, no SDK. The key goes in a header only.

import { geminiChatModel, GEMINI_API_BASE, MAX_OUTPUT_TOKENS, PROVIDER_LIMITS, TEMPERATURE, THINKING_LEVEL } from '../config.ts';
import { geminiErrorFor, geminiHeaders } from '../gemini.ts';
import { deadlineSignal, sseData } from './sse.ts';
import { kindForStatus, kindForThrown, ProviderError, type ChatProvider, type StreamOptions, type StreamStats } from './types.ts';

interface StreamChunk {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  promptFeedback?: { blockReason?: string };
  /** Gemini can send an error event in the middle of a 200 stream (for example 503 high demand). */
  error?: { code?: number };
}

export function geminiProvider(apiKey: string, model: string = geminiChatModel(), fetchImpl: typeof fetch = fetch): ChatProvider {
  return {
    id: 'gemini',
    async *stream(systemInstruction: string, userMessage: string, stats: StreamStats, { deadline }: StreamOptions) {
      const signal = deadlineSignal(deadline, PROVIDER_LIMITS.gemini.totalMs);
      let res: Response;
      try {
        res = await fetchImpl(`${GEMINI_API_BASE}/models/${model}:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers: geminiHeaders(apiKey),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ role: 'user', parts: [{ text: userMessage }] }],
            generationConfig: {
              temperature: TEMPERATURE,
              maxOutputTokens: MAX_OUTPUT_TOKENS,
              thinkingConfig: { thinkingLevel: THINKING_LEVEL },
            },
          }),
          signal,
          cache: 'no-store',
        });
      } catch (err) {
        throw new ProviderError(kindForThrown(err));
      }
      if (!res.ok) throw await geminiErrorFor(res);
      if (!res.body) throw new ProviderError('error', res.status);

      try {
        for await (const data of sseData(res.body)) {
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(data) as StreamChunk;
          } catch {
            continue;
          }
          if (chunk.error) throw new ProviderError(kindForStatus(Number(chunk.error.code) || 500), Number(chunk.error.code) || 0);
          if (chunk.promptFeedback?.blockReason) throw new ProviderError('blocked', res.status);
          const candidate = chunk.candidates?.[0];
          for (const part of candidate?.content?.parts ?? []) {
            if (part.text && !part.thought) yield part.text;
          }
          if (chunk.usageMetadata) {
            stats.promptTokens = chunk.usageMetadata.promptTokenCount;
            stats.outputTokens = chunk.usageMetadata.candidatesTokenCount;
            stats.thoughtTokens = chunk.usageMetadata.thoughtsTokenCount;
          }
          const finish = candidate?.finishReason;
          if (finish) stats.finishReason = finish;
          if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS') throw new ProviderError('blocked', res.status);
        }
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError(kindForThrown(err));
      }
      // The stream ended without a finish reason: the answer is incomplete, never shown as if whole.
      if (!stats.finishReason) throw new ProviderError('error', res.status);
    },
  };
}
