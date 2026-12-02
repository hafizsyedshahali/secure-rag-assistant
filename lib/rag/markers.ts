// Refusal markers. For out-of-scope, contact-only and personal questions the model outputs
// only a marker; the server replaces it with a fixed text, so the wording is always exact
// and cannot be talked into anything else. Markers never reach the visitor.

import { ANSWERS } from './config.ts';

export const MARKERS = {
  OUT_OF_SCOPE: 'refuse',
  CONTACT: 'boundary',
  PERSONAL: 'personal',
} as const satisfies Record<string, keyof typeof ANSWERS>;

export type MarkerName = keyof typeof MARKERS;

/** The fixed text that replaces a marker. */
export function markerText(name: MarkerName): string {
  return ANSWERS[MARKERS[name]];
}

/**
 * A complete marker anywhere in the text. Accepts the variants a model may produce:
 * [[OUT_OF_SCOPE]], [[ contact ]], [[OUT OF SCOPE]], [PERSONAL] (single brackets, upper case
 * only, so a Markdown link like "[Contact](/#contact)" is not a marker) and a bare OUT_OF_SCOPE.
 */
export function findMarker(text: string): MarkerName | null {
  const m =
    /\[\[\s*(out[\s_-]*of[\s_-]*scope|contact|personal)\s*\]\]/i.exec(text) ??
    /\[\s*(OUT_OF_SCOPE|CONTACT|PERSONAL)\s*\](?!\()/.exec(text) ??
    /\b(OUT_OF_SCOPE)\b/.exec(text);
  if (!m) return null;
  const name = m[1].toUpperCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_');
  return name === 'CONTACT' || name === 'PERSONAL' ? name : 'OUT_OF_SCOPE';
}

/**
 * Where a marker may be starting at the end of the text ("…[[OUT_OF" while streaming),
 * so that part is held back until the next piece arrives. Returns text.length when the
 * end cannot be the start of a marker.
 */
export function partialMarkerStart(text: string): number {
  const m = /\[\[?\s*[A-Za-z_ -]{0,16}$/.exec(text) ?? /\bOUT_[A-Z_]{0,8}$/.exec(text);
  return m ? m.index : text.length;
}

/** True when text left over at the end of an answer is an unfinished marker ("[[OUT_OF_SC"). */
export function isUnfinishedMarker(rest: string): boolean {
  const t = rest.trim();
  if (/^\[\[/.test(t)) return true;
  const word = /^\[?\s*([A-Z_]{2,})$/.exec(t)?.[1];
  return Boolean(word && Object.keys(MARKERS).some((k) => k.startsWith(word)));
}

/** Characters held back at the start of every answer before anything is sent (marker check). */
export const MARKER_HOLD_CHARS = 24;
