// Dev-only diagnostics for the eval (CHAT_DEV_DIAGNOSTICS=true under `next dev`).
// Never active in a production build or on Vercel, so visitors never see provider names.
//   request header  x-chat-provider: compat|gemini   use only that provider (eval --provider=)
//   response event  {"t":"dev","v":{provider, model, steps, firstTextMs, cost}}

import { PROVIDER_IDS, type ProviderId } from '../config.ts';

interface DevEnv {
  NODE_ENV?: string;
  VERCEL?: string;
  CHAT_DEV_DIAGNOSTICS?: string;
}

/** Same rule as the dev rate-limit switch and mock mode. */
export function devDiagnosticsAllowed(env: DevEnv = process.env as DevEnv): boolean {
  return env.NODE_ENV === 'development' && !env.VERCEL && env.CHAT_DEV_DIAGNOSTICS === 'true';
}

export interface DevOverrides {
  /** Use only this provider. */
  only?: ProviderId;
}

export function devOverrides(headers: Headers, env: DevEnv = process.env as DevEnv): DevOverrides {
  if (!devDiagnosticsAllowed(env)) return {};
  const only = headers.get('x-chat-provider');
  return { only: (PROVIDER_IDS as readonly string[]).includes(only ?? '') ? (only as ProviderId) : undefined };
}
