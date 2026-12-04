import type { EditEvent, Key } from '@stencil-hq/tern';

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

/**
 * Fallback key handler for a focused text field if raw `Key` events arrive
 * (e.g. when a terminal does not intercept editing into native `edit` events).
 * Returns `null` when the key does not edit or navigate text.
 */
export function applyKeyEvent(current: TextFieldState, key: Key): TextFieldState | null {
  const { text, cursor } = current;
  const pos = Math.max(0, Math.min(text.length, cursor));

  if (key.ctrl || key.alt || key.meta) {
    if (key.ctrl && key.name === 'a') return { text, cursor: 0 };
    if (key.ctrl && key.name === 'e') return { text, cursor: text.length };
    if (key.ctrl && key.name === 'u') return { text: text.slice(pos), cursor: 0 };
    return null;
  }

  switch (key.name) {
    case 'backspace':
      if (pos === 0) return current;
      return {
        text: text.slice(0, pos - 1) + text.slice(pos),
        cursor: pos - 1,
      };
    case 'delete':
      if (pos >= text.length) return current;
      return {
        text: text.slice(0, pos) + text.slice(pos + 1),
        cursor: pos,
      };
    case 'left':
      return { text, cursor: Math.max(0, pos - 1) };
    case 'right':
      return { text, cursor: Math.min(text.length, pos + 1) };
    case 'home':
      return { text, cursor: 0 };
    case 'end':
      return { text, cursor: text.length };
    case 'paste': {
      const inserted = (key.text ?? '').replace(/[\r\n]+/g, '');
      if (!inserted) return current;
      return {
        text: text.slice(0, pos) + inserted + text.slice(pos),
        cursor: pos + inserted.length,
      };
    }
    default: {
      if (key.text && key.text.length > 0) {
        return {
          text: text.slice(0, pos) + key.text + text.slice(pos),
          cursor: pos + key.text.length,
        };
      }
      return null;
    }
  }
}
