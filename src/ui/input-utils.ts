import type { EditEvent } from '@stencil-hq/tern';

export interface TextFieldState {
  readonly text: string;
  readonly cursor: number;
}

/**
 * Apply a TSP native `edit` splice event to a controlled text field state.
 */
export function applyEditEvent(current: TextFieldState, ev: EditEvent): TextFieldState {
  const from = Math.max(0, Math.min(current.text.length, ev.from));
  const to = Math.max(from, Math.min(current.text.length, ev.to));
  const text = current.text.slice(0, from) + ev.text + current.text.slice(to);
  const cursor = Math.max(0, Math.min(text.length, ev.cursor));
  return { text, cursor };
}
