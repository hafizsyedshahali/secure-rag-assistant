// Puts answer pieces from either provider through the same marker check and output filter
// before they are sent to the browser. A `reset` piece (main model failed part-way) starts
// fresh.
//
// Markers ([[OUT_OF_SCOPE]], [[CONTACT]], [[PERSONAL]]): nothing is sent until the first
// MARKER_HOLD_CHARS characters are in, and text that may be the start of a marker is held
// back. As soon as a complete marker appears anywhere, streaming stops and `state.marker` is
// set; the caller then replaces the whole answer with the marker's fixed text.

import { OutputStreamFilter } from '../guard.ts';
import { findMarker, isUnfinishedMarker, MARKER_HOLD_CHARS, partialMarkerStart, type MarkerName } from '../markers.ts';
import type { Piece } from './index.ts';

export type TextEvent = { t: 'delta' | 'replace'; v: string };

export interface FilteredState {
  /** Filtered text sent so far. */
  answer: string;
  filter: OutputStreamFilter;
  /** The marker the model gave, if any (the answer must then be replaced). */
  marker: MarkerName | null;
  /** Everything the model sent in this attempt, unfiltered (never sent or logged). */
  raw: string;
  /** Model text not yet given to the output filter (start-of-answer hold, partial marker). */
  held: string;
}

export function newFilteredState(isLeak: (text: string) => boolean): FilteredState {
  return { answer: '', filter: new OutputStreamFilter(isLeak), marker: null, raw: '', held: '' };
}

function push(text: string, state: FilteredState, send: (e: TextEvent) => void) {
  const safe = state.filter.push(text);
  if (safe && !state.filter.failed) {
    state.answer += safe;
    send({ t: 'delta', v: safe });
  }
}

/** Streams filtered text with send(); `state` stays readable if this throws. */
export async function streamFiltered(
  pieces: AsyncIterable<Piece>,
  isLeak: (text: string) => boolean,
  send: (e: TextEvent) => void,
  state: FilteredState,
): Promise<void> {
  for await (const piece of pieces) {
    if ('reset' in piece) {
      Object.assign(state, newFilteredState(isLeak));
      send({ t: 'replace', v: '' });
      continue;
    }
    state.raw += piece.text;
    state.marker = findMarker(state.raw);
    if (state.marker) return;
    state.held += piece.text;
    if (state.raw.length < MARKER_HOLD_CHARS) continue;
    const cut = partialMarkerStart(state.held);
    const ready = state.held.slice(0, cut);
    state.held = state.held.slice(cut);
    if (ready) push(ready, state, send);
    if (state.filter.failed) return;
  }
  // End of the answer: an unfinished marker ("[[OUT_OF_SC", cut by the token limit) counts as out of scope.
  if (state.held && isUnfinishedMarker(state.held)) {
    state.marker = findMarker(`${state.held}]]`) ?? 'OUT_OF_SCOPE';
    return;
  }
  if (state.held) push(state.held, state, send);
  state.held = '';
  if (!state.filter.failed) {
    const rest = state.filter.end();
    if (rest) {
      state.answer += rest;
      send({ t: 'delta', v: rest });
    }
  }
}
