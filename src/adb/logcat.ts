import { resolveAdbBinary } from '../env.ts';
import { buildDeviceCommandArgs } from './client.ts';

export type LogLevel = 'V' | 'D' | 'I' | 'W' | 'E' | 'F';

export const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  V: 0,
  D: 1,
  I: 2,
  W: 3,
  E: 4,
  F: 5,
};

export interface LogEntry {
  readonly id: number;
  /** Epoch milliseconds parsed from `logcat -v epoch`. */
  readonly timestampMs: number;
  /** Formatted local time string `HH:MM:SS.mmm`. */
  readonly timeText: string;
  readonly pid: number;
  readonly tid: number;
  readonly level: LogLevel;
  readonly tag: string;
  readonly message: string;
  /** Merged multi-line stack trace or continuation lines, if any. */
  stackTrace?: string[];
}

export interface ParsedEpochLine {
  readonly timestampMs: number;
  readonly pid: number;
  readonly tid: number;
  readonly level: LogLevel;
  readonly tag: string;
  readonly message: string;
}

const EPOCH_LINE_RE =
  /^\s*(\d+(?:\.\d+)?)\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+([^:]+?)\s*:\s?(.*)$/;

const STACK_FRAME_RE = /^\s*at\s+[\w$.<>/-]+\(.*\)/;
const CAUSED_BY_RE = /^\s*Caused by:\s+/;
const MORE_FRAMES_RE = /^\s*\.\.\.\s+\d+\s+more\b/;
const SUPPRESSED_RE = /^\s*Suppressed:\s+/;
const EXCEPTION_HEADER_RE =
  /^(?:FATAL EXCEPTION:|Process:\s+|PID:\s+|[\w.$]+(?:Exception|Error|Throwable)\b)/;

/**
 * Format epoch milliseconds as `HH:MM:SS.mmm` (UTC-independent local time).
 */
export function formatEpochTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * Parse one line of `adb logcat -v epoch` output.
 * Returns `null` for separator lines (`--------- beginning of ...`) or unparseable lines.
 */
export function parseLogcatEpochLine(line: string): ParsedEpochLine | null {
  if (!line || line.startsWith('--------- ')) {
    return null;
  }
  const m = EPOCH_LINE_RE.exec(line);
  if (!m) return null;

  const epochSec = Number.parseFloat(m[1]!);
  const pid = Number.parseInt(m[2]!, 10);
  const tid = Number.parseInt(m[3]!, 10);
  const level = m[4]! as LogLevel;
  const tag = m[5]!.trim();
  const message = m[6] ?? '';

  if (!Number.isFinite(epochSec) || !Number.isFinite(pid) || !Number.isFinite(tid)) {
    return null;
  }

  return {
    timestampMs: Math.round(epochSec * 1000),
    pid,
    tid,
    level,
    tag,
    message,
  };
}

/**
 * Check whether a message looks like a Java/Kotlin/Android stack-trace continuation line.
 */
export function isStackContinuationText(text: string): boolean {
  return (
    STACK_FRAME_RE.test(text) ||
    CAUSED_BY_RE.test(text) ||
    MORE_FRAMES_RE.test(text) ||
    SUPPRESSED_RE.test(text)
  );
}

/**
 * Fixed-capacity circular buffer (O(1) push, zero unbounded growth).
 */
export class RingBuffer<T> {
  readonly #items: Array<T | undefined>;
  readonly #capacity: number;
  #head = 0;
  #size = 0;
  #totalPushed = 0;

  constructor(capacity = 1000) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`RingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.#capacity = capacity;
    this.#items = new Array<T | undefined>(capacity);
  }

  get capacity(): number {
    return this.#capacity;
  }

  get length(): number {
    return this.#size;
  }

  get totalPushed(): number {
    return this.#totalPushed;
  }

  get droppedCount(): number {
    return Math.max(0, this.#totalPushed - this.#size);
  }

  push(item: T): void {
    const tail = (this.#head + this.#size) % this.#capacity;
    this.#items[tail] = item;
    if (this.#size === this.#capacity) {
      this.#head = (this.#head + 1) % this.#capacity;
    } else {
      this.#size += 1;
    }
    this.#totalPushed += 1;
  }

  peekLast(): T | undefined {
    if (this.#size === 0) return undefined;
    const idx = (this.#head + this.#size - 1) % this.#capacity;
    return this.#items[idx];
  }

  clear(): void {
    this.#items.fill(undefined);
    this.#head = 0;
    this.#size = 0;
  }

  /**
   * Return items in chronological (oldest -> newest) order.
   */
  toArray(): T[] {
    const out: T[] = new Array<T>(this.#size);
    for (let i = 0; i < this.#size; i++) {
      out[i] = this.#items[(this.#head + i) % this.#capacity] as T;
    }
    return out;
  }
}

/**
 * Stateful line aggregator that parses `logcat -v epoch` lines, merges multi-line
 * exception stack traces into the parent `LogEntry`, and stores entries in a fixed RingBuffer.
 */
export class LogcatAggregator {
  readonly #buffer: RingBuffer<LogEntry>;
  #nextId = 1;

  constructor(capacity = 1000) {
    this.#buffer = new RingBuffer<LogEntry>(capacity);
  }

  get buffer(): RingBuffer<LogEntry> {
    return this.#buffer;
  }

  clear(): void {
    this.#buffer.clear();
  }

  snapshot(): LogEntry[] {
    return this.#buffer.toArray();
  }

  /**
   * Ingest one raw line from `adb logcat -v epoch`.
   * Returns `true` if the buffer was mutated (new entry or merged stack line).
   */
  ingestLine(rawLine: string): boolean {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith('--------- ')) {
      return false;
    }

    const parsed = parseLogcatEpochLine(line);
    const last = this.#buffer.peekLast();

    // Unprefixed continuation line (e.g., indented stack frame printed raw)
    if (!parsed) {
      if (last && (isStackContinuationText(line) || line.startsWith('\t') || line.startsWith('    '))) {
        if (!last.stackTrace) last.stackTrace = [];
        last.stackTrace.push(line.trimEnd());
        return true;
      }
      return false;
    }

    // Prefixed line from the same PID/TID/Tag/Level that is part of an active exception stack
    if (
      last &&
      last.pid === parsed.pid &&
      last.tid === parsed.tid &&
      last.tag === parsed.tag &&
      last.level === parsed.level &&
      Math.abs(parsed.timestampMs - last.timestampMs) <= 2000 &&
      (isStackContinuationText(parsed.message) ||
        (EXCEPTION_HEADER_RE.test(last.message) &&
          (EXCEPTION_HEADER_RE.test(parsed.message) || isStackContinuationText(parsed.message))))
    ) {
      if (!last.stackTrace) last.stackTrace = [];
      last.stackTrace.push(parsed.message);
      return true;
    }

    const entry: LogEntry = {
      id: this.#nextId++,
      timestampMs: parsed.timestampMs,
      timeText: formatEpochTime(parsed.timestampMs),
      pid: parsed.pid,
      tid: parsed.tid,
      level: parsed.level,
      tag: parsed.tag,
      message: parsed.message,
    };
    this.#buffer.push(entry);
    return true;
  }
}

export interface LogcatStreamOptions {
  readonly serial: string;
  readonly capacity?: number;
  /** UI flush throttle interval in milliseconds (50–100ms recommended; default 75ms). */
  readonly flushIntervalMs?: number;
  readonly adbBin?: string;
  readonly onBatch: (entries: LogEntry[], meta: { totalPushed: number; dropped: number }) => void;
  readonly onError?: (message: string) => void;
  readonly onExit?: (code: number) => void;
}

/**
 * Managed `adb -s <serial> logcat -v epoch` stream with RingBuffer backpressure
 * and 50–100ms batched UI updates. Guarantees child process cleanup on `stop()`.
 */
export class LogcatStream {
  readonly serial: string;
  readonly #adbBin: string;
  readonly #aggregator: LogcatAggregator;
  readonly #flushIntervalMs: number;
  readonly #onBatch: LogcatStreamOptions['onBatch'];
  readonly #onError?: LogcatStreamOptions['onError'];
  readonly #onExit?: LogcatStreamOptions['onExit'];

  #proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #dirty = false;
  #paused = false;
  #stopped = false;

  constructor(options: LogcatStreamOptions) {
    this.serial = options.serial;
    this.#adbBin = options.adbBin ?? resolveAdbBinary();
    this.#aggregator = new LogcatAggregator(options.capacity ?? 1000);
    this.#flushIntervalMs = Math.max(50, Math.min(100, options.flushIntervalMs ?? 75));
    this.#onBatch = options.onBatch;
    this.#onError = options.onError;
    this.#onExit = options.onExit;
  }

  get paused(): boolean {
    return this.#paused;
  }

  get running(): boolean {
    return this.#proc !== null && !this.#stopped;
  }

  start(): void {
    if (this.#proc || this.#stopped) return;
    const args = buildDeviceCommandArgs(this.serial, ['logcat', '-v', 'epoch']);
    const proc = Bun.spawn([this.#adbBin, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.#proc = proc;

    void this.#consumeStdout(proc.stdout);
    void this.#consumeStderr(proc.stderr);
    void proc.exited.then((code) => {
      if (this.#proc === proc) {
        this.#proc = null;
      }
      if (!this.#stopped) {
        this.#flushNow();
        this.#onExit?.(code);
      }
    });
  }

  setPaused(paused: boolean): void {
    this.#paused = paused;
    if (!paused && this.#dirty) {
      this.#scheduleFlush();
    }
  }

  clear(): void {
    this.#aggregator.clear();
    this.#dirty = false;
    this.#onBatch([], {
      totalPushed: this.#aggregator.buffer.totalPushed,
      dropped: this.#aggregator.buffer.droppedCount,
    });
  }

  snapshot(): LogEntry[] {
    return this.#aggregator.snapshot();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#proc) {
      const proc = this.#proc;
      this.#proc = null;
      try {
        proc.kill();
      } catch {
        // Process already exited
      }
    }
  }

  async #consumeStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let carry = '';

    try {
      while (!this.#stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        carry += decoder.decode(value, { stream: true });
        let newlineIdx = carry.indexOf('\n');
        let mutated = false;
        while (newlineIdx !== -1) {
          const line = carry.slice(0, newlineIdx);
          carry = carry.slice(newlineIdx + 1);
          if (this.#aggregator.ingestLine(line)) {
            mutated = true;
          }
          newlineIdx = carry.indexOf('\n');
        }

        if (mutated) {
          this.#dirty = true;
          if (!this.#paused) {
            this.#scheduleFlush();
          }
        }
      }
    } catch (err) {
      if (!this.#stopped) {
        this.#onError?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  }

  async #consumeStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      const text = await new Response(stream).text();
      if (!this.#stopped && text.trim()) {
        this.#onError?.(text.trim());
      }
    } catch {
      // Ignore stream close errors on stop
    }
  }

  #scheduleFlush(): void {
    if (this.#stopped || this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.#flushNow();
    }, this.#flushIntervalMs);
  }

  #flushNow(): void {
    if (this.#stopped || this.#paused || !this.#dirty) return;
    this.#dirty = false;
    this.#onBatch(this.#aggregator.snapshot(), {
      totalPushed: this.#aggregator.buffer.totalPushed,
      dropped: this.#aggregator.buffer.droppedCount,
    });
  }
}

export interface LogFilterCriteria {
  readonly minLevel: LogLevel;
  readonly pidOrPkg: string;
  readonly keyword: string;
  /** Optional PID set resolved for a package name (via `pidof`). */
  readonly resolvedPids?: ReadonlySet<number>;
}

/**
 * Filter log entries by minimum level, PID/package, and case-insensitive keyword
 * (matching tag, message, or merged stackTrace lines).
 */
export function filterLogEntries(
  entries: readonly LogEntry[],
  criteria: LogFilterCriteria,
): LogEntry[] {
  const minPrio = LOG_LEVEL_PRIORITY[criteria.minLevel];
  const pidQuery = criteria.pidOrPkg.trim();
  const numericPid = /^\d+$/.test(pidQuery) ? Number.parseInt(pidQuery, 10) : null;
  const pkgLower = pidQuery && numericPid === null ? pidQuery.toLowerCase() : '';
  const kwLower = criteria.keyword.trim().toLowerCase();

  return entries.filter((entry) => {
    if (LOG_LEVEL_PRIORITY[entry.level] < minPrio) return false;

    if (numericPid !== null) {
      if (entry.pid !== numericPid) return false;
    } else if (pkgLower) {
      const matchesResolvedPid =
        criteria.resolvedPids !== undefined && criteria.resolvedPids.size > 0
          ? criteria.resolvedPids.has(entry.pid)
          : false;
      const matchesText =
        entry.tag.toLowerCase().includes(pkgLower) ||
        entry.message.toLowerCase().includes(pkgLower);
      if (!matchesResolvedPid && !matchesText) return false;
    }

    if (kwLower) {
      const inTag = entry.tag.toLowerCase().includes(kwLower);
      const inMsg = entry.message.toLowerCase().includes(kwLower);
      const inStack =
        entry.stackTrace?.some((line) => line.toLowerCase().includes(kwLower)) ?? false;
      if (!inTag && !inMsg && !inStack) return false;
    }

    return true;
  });
}
