import { describe, expect, test } from 'bun:test';
import { applyEditEvent, applyKeyEvent } from '../src/ui/input-utils.ts';

describe('input editing helpers', () => {
  test('applyEditEvent inserts, replaces and deletes text at UTF-16 ranges', () => {
    const inserted = applyEditEvent(
      { text: '192.168.1.', cursor: 10 },
      {
        ev: 'edit',
        sf: 's1',
        id: 'main.ip',
        from: 10,
        to: 10,
        text: '42',
        cursor: 12,
        len: 12,
        raw: {},
      },
    );
    expect(inserted).toEqual({ text: '192.168.1.42', cursor: 12 });

    const replaced = applyEditEvent(inserted, {
      ev: 'edit',
      sf: 's1',
      id: 'main.ip',
      from: 10,
      to: 12,
      text: '99',
      cursor: 12,
      len: 12,
      raw: {},
    });
    expect(replaced).toEqual({ text: '192.168.1.99', cursor: 12 });
  });

  test('applyKeyEvent handles typing, backspace, cursor navigation and paste', () => {
    let state = { text: '', cursor: 0 };
    state = applyKeyEvent(state, { name: '1', text: '1', ctrl: false, alt: false, shift: false, meta: false })!;
    state = applyKeyEvent(state, { name: '2', text: '2', ctrl: false, alt: false, shift: false, meta: false })!;
    expect(state).toEqual({ text: '12', cursor: 2 });

    state = applyKeyEvent(state, { name: 'left', ctrl: false, alt: false, shift: false, meta: false })!;
    state = applyKeyEvent(state, { name: 'paste', text: '.3\n', ctrl: false, alt: false, shift: false, meta: false })!;
    expect(state).toEqual({ text: '1.32', cursor: 3 });

    state = applyKeyEvent(state, { name: 'backspace', ctrl: false, alt: false, shift: false, meta: false })!;
    expect(state).toEqual({ text: '1.2', cursor: 2 });
  });
});
