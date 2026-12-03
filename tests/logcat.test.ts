import { describe, expect, test } from 'bun:test';
import {
  filterLogEntries,
  LogcatAggregator,
  parseLogcatEpochLine,
  RingBuffer,
} from '../src/adb/logcat.ts';

describe('RingBuffer', () => {
  test('stores items up to capacity in chronological order', () => {
    const rb = new RingBuffer<number>(3);
    rb.push(10);
    rb.push(20);
    rb.push(30);
    expect(rb.length).toBe(3);
    expect(rb.droppedCount).toBe(0);
    expect(rb.peekLast()).toBe(30);
    expect(rb.toArray()).toEqual([10, 20, 30]);
  });

  test('overwrites oldest entries cleanly when exceeding capacity', () => {
    const rb = new RingBuffer<number>(3);
    for (let i = 1; i <= 7; i++) {
      rb.push(i);
    }
    expect(rb.length).toBe(3);
    expect(rb.totalPushed).toBe(7);
    expect(rb.droppedCount).toBe(4);
    expect(rb.peekLast()).toBe(7);
    expect(rb.toArray()).toEqual([5, 6, 7]);
  });

  test('clear resets length and elements while preserving capacity', () => {
    const rb = new RingBuffer<string>(5);
    rb.push('a');
    rb.push('b');
    rb.clear();
    expect(rb.length).toBe(0);
    expect(rb.peekLast()).toBeUndefined();
    expect(rb.toArray()).toEqual([]);
    rb.push('c');
    expect(rb.toArray()).toEqual(['c']);
  });

  test('rejects non-positive capacity', () => {
    expect(() => new RingBuffer(0)).toThrow();
    expect(() => new RingBuffer(-5)).toThrow();
  });
});

describe('parseLogcatEpochLine', () => {
  test('parses standard logcat -v epoch lines across levels', () => {
    const line = '         1700000000.123  1234  5678 E AndroidRuntime: FATAL EXCEPTION: main';
    const parsed = parseLogcatEpochLine(line);
    expect(parsed).toEqual({
      timestampMs: 1700000000123,
      pid: 1234,
      tid: 5678,
      level: 'E',
      tag: 'AndroidRuntime',
      message: 'FATAL EXCEPTION: main',
    });
  });

  test('preserves colons inside message body and trims tag padding', () => {
    const line = '1700000001.500 42 43 I ActivityManager : Start proc 999:com.demo/u0a1: activity';
    const parsed = parseLogcatEpochLine(line);
    expect(parsed).toEqual({
      timestampMs: 1700000001500,
      pid: 42,
      tid: 43,
      level: 'I',
      tag: 'ActivityManager',
      message: 'Start proc 999:com.demo/u0a1: activity',
    });
  });

  test('ignores buffer header separator lines', () => {
    expect(parseLogcatEpochLine('--------- beginning of main')).toBeNull();
    expect(parseLogcatEpochLine('')).toBeNull();
  });
});

describe('LogcatAggregator stack trace merging & filtering', () => {
  test('merges AndroidRuntime multi-line exception stack traces into parent entry', () => {
    const agg = new LogcatAggregator(100);
    const lines = [
      '--------- beginning of crash',
      '1700000010.100  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
      '1700000010.101  4321  4321 E AndroidRuntime: Process: com.example.app, PID: 4321',
      '1700000010.101  4321  4321 E AndroidRuntime: java.lang.NullPointerException: Attempt to invoke virtual method',
      '1700000010.102  4321  4321 E AndroidRuntime: \tat com.example.app.MainActivity.onCreate(MainActivity.java:42)',
      '1700000010.102  4321  4321 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:8000)',
      '1700000010.103  4321  4321 E AndroidRuntime: Caused by: java.lang.IllegalStateException: bad state',
      '1700000010.103  4321  4321 E AndroidRuntime: \t... 12 more',
      '1700000010.500  9999  9999 I ActivityTaskManager: Displayed com.example.app/.MainActivity',
    ];

    for (const line of lines) {
      agg.ingestLine(line);
    }

    const entries = agg.snapshot();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.tag).toBe('AndroidRuntime');
    expect(entries[0]!.message).toBe('FATAL EXCEPTION: main');
    expect(entries[0]!.stackTrace).toEqual([
      'Process: com.example.app, PID: 4321',
      'java.lang.NullPointerException: Attempt to invoke virtual method',
      '\tat com.example.app.MainActivity.onCreate(MainActivity.java:42)',
      '\tat android.app.Activity.performCreate(Activity.java:8000)',
      'Caused by: java.lang.IllegalStateException: bad state',
      '\t... 12 more',
    ]);
    expect(entries[1]!.tag).toBe('ActivityTaskManager');
    expect(entries[1]!.stackTrace).toBeUndefined();
  });

  test('merges raw unprefixed indented stack lines onto the previous entry', () => {
    const agg = new LogcatAggregator(50);
    agg.ingestLine('1700000020.000 100 100 W System.err: java.io.IOException: disk full');
    agg.ingestLine('\tat java.io.FileOutputStream.write(FileOutputStream.java:10)');
    const entries = agg.snapshot();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.stackTrace).toEqual([
      '\tat java.io.FileOutputStream.write(FileOutputStream.java:10)',
    ]);
  });

  test('respects fixed RingBuffer capacity under high volume', () => {
    const agg = new LogcatAggregator(1000);
    for (let i = 0; i < 1500; i++) {
      agg.ingestLine(`1700000000.${String(i % 1000).padStart(3, '0')} 100 100 D PerfTest: line #${i}`);
    }
    const entries = agg.snapshot();
    expect(entries).toHaveLength(1000);
    expect(entries[0]!.message).toBe('line #500');
    expect(entries[999]!.message).toBe('line #1499');
  });

  test('filterLogEntries filters by level, PID/package, and keyword including stackTrace', () => {
    const agg = new LogcatAggregator(50);
    agg.ingestLine('1700000010.000 100 100 D NetClient: GET /health');
    agg.ingestLine('1700000010.100 200 200 W AuthMgr: token expired');
    agg.ingestLine('1700000010.200 200 200 E AndroidRuntime: FATAL EXCEPTION: main');
    agg.ingestLine('1700000010.201 200 200 E AndroidRuntime: \tat com.demo.CrashHere.run(CrashHere.java:12)');

    const all = agg.snapshot();

    expect(
      filterLogEntries(all, { minLevel: 'W', pidOrPkg: '', keyword: '' }).map((e) => e.level),
    ).toEqual(['W', 'E']);

    expect(
      filterLogEntries(all, { minLevel: 'V', pidOrPkg: '200', keyword: '' }),
    ).toHaveLength(2);

    expect(
      filterLogEntries(all, {
        minLevel: 'V',
        pidOrPkg: 'com.demo',
        keyword: '',
        resolvedPids: new Set([200]),
      }),
    ).toHaveLength(2);

    expect(
      filterLogEntries(all, { minLevel: 'V', pidOrPkg: '', keyword: 'CrashHere' }).map((e) => e.tag),
    ).toEqual(['AndroidRuntime']);
  });
});
