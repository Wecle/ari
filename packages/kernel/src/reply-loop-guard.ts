/**
 * Streaming token/reply repetition detector (P1-5). Pure, zero-dependency, O(1) amortized per
 * character. Catches both:
 * 1. Sentence/line-level looping: a ring window of 256 completed units with <= 16 distinct entries.
 * 2. Punctuation-less run-on looping: 3 consecutive forced 4096-char blocks with <= 8 distinct
 *    words/CJK characters/emojis across them.
 */

export const REPLY_LOOP_WINDOW = 256;
export const REPLY_LOOP_DISTINCT = 16;
export const REPLY_LOOP_UNIT_MAX_CHARS = 4096;
export const REPLY_LOOP_RUN_ON_UNITS = 3;
export const REPLY_LOOP_RUN_ON_DISTINCT = 8;

export interface ReplyLoopGuardConfig {
  /** Ring buffer size of completed units. Default 256. */
  window?: number;
  /** Max distinct units in a full ring buffer that triggers a loop. Default 16. */
  maxDistinctUnits?: number;
  /** Max chars before forcing a unit split when no sentence delimiter arrives. Default 4096. */
  unitMaxChars?: number;
  /** Consecutive forced run-on units checked together. Default 3. */
  runOnUnits?: number;
  /** Max distinct tokens across consecutive run-on units that triggers a loop. Default 8. */
  runOnMaxDistinctTokens?: number;
}

export type ReplyLoopMatch =
  | { kind: 'repeated_units'; window: number; distinct: number }
  | { kind: 'run_on_low_diversity'; units: number; distinct: number };

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

function isSentenceDelimiter(code: number): boolean {
  return (
    code === 0x0a || // \n
    code === 0x0d || // \r
    code === 0x2e || // .
    code === 0x21 || // !
    code === 0x3f || // ?
    code === 0x3b || // ;
    code === 0x3002 || // 。
    code === 0xff01 || // ！
    code === 0xff1f || // ？
    code === 0xff1b || // ；
    code === 0x2026 // …
  );
}

/**
 * Normalizes a completed unit for ring-window equality: collapses runs of whitespace, trims ends,
 * and lowercases ASCII/Unicode letters.
 */
function normalizeUnit(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Extracts word/character tokens for run-on diversity counting:
 * - individual CJK characters (Han / Kana / Hangul),
 * - individual Emoji / Extended_Pictographic characters,
 * - contiguous non-CJK letter/digit/underscore words (lowercased).
 */
const TOKEN_RE =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Extended_Pictographic}|[\p{L}\p{N}_]+/gu;

function countDistinctTokensCapped(chunks: readonly string[], limit: number): number {
  const seen = new Set<string>();
  for (const chunk of chunks) {
    TOKEN_RE.lastIndex = 0;
    let match = TOKEN_RE.exec(chunk);
    while (match !== null) {
      seen.add(match[0].toLowerCase());
      if (seen.size > limit) return seen.size;
      match = TOKEN_RE.exec(chunk);
    }
  }
  return seen.size;
}

export class ReplyLoopGuard {
  private readonly window: number;
  private readonly maxDistinctUnits: number;
  private readonly unitMaxChars: number;
  private readonly runOnUnits: number;
  private readonly runOnMaxDistinctTokens: number;

  private readonly ring: string[] = [];
  private ringHead = 0;
  private readonly counts = new Map<string, number>();
  private readonly runOnChunks: string[] = [];
  private buffer = '';
  private matched: ReplyLoopMatch | null = null;

  constructor(config: ReplyLoopGuardConfig = {}) {
    this.window = config.window ?? REPLY_LOOP_WINDOW;
    this.maxDistinctUnits = config.maxDistinctUnits ?? REPLY_LOOP_DISTINCT;
    this.unitMaxChars = config.unitMaxChars ?? REPLY_LOOP_UNIT_MAX_CHARS;
    this.runOnUnits = config.runOnUnits ?? REPLY_LOOP_RUN_ON_UNITS;
    this.runOnMaxDistinctTokens = config.runOnMaxDistinctTokens ?? REPLY_LOOP_RUN_ON_DISTINCT;
  }

  /** Whether a loop has already been detected. */
  get detected(): ReplyLoopMatch | null {
    return this.matched;
  }

  /** Clears all buffered text and ring-window state. */
  reset(): void {
    this.ring.length = 0;
    this.ringHead = 0;
    this.counts.clear();
    this.runOnChunks.length = 0;
    this.buffer = '';
    this.matched = null;
  }

  /** Feeds a streaming delta and returns the loop match as soon as either threshold trips. */
  push(delta: string): ReplyLoopMatch | null {
    if (this.matched) return this.matched;
    if (delta.length === 0) return null;

    let start = 0;
    for (let i = 0; i < delta.length; i++) {
      const code = delta.charCodeAt(i);
      if (isSentenceDelimiter(code)) {
        if (i > start) this.buffer += delta.slice(start, i);
        start = i + 1;
        const hit = this.flushDelimited();
        if (hit) return hit;
        continue;
      }
      // Keep buffered length bounded even when a single delta is larger than `unitMaxChars`.
      const pendingLen = this.buffer.length + (i - start + 1);
      if (pendingLen >= this.unitMaxChars) {
        // Avoid splitting a surrogate pair across forced chunks.
        let end = i + 1;
        if (isHighSurrogate(code) && i + 1 < delta.length) {
          end = i + 2;
          i += 1;
        }
        this.buffer += delta.slice(start, end);
        start = end;
        const hit = this.flushRunOn();
        if (hit) return hit;
      }
    }

    if (start < delta.length) {
      this.buffer += delta.slice(start);
      if (this.buffer.length >= this.unitMaxChars) {
        const hit = this.flushRunOn();
        if (hit) return hit;
      }
    }
    return null;
  }

  /** Flushes any trailing un-delimited unit into the sentence ring window. */
  flush(): ReplyLoopMatch | null {
    if (this.matched) return this.matched;
    if (this.buffer.length === 0) return null;
    const hit = this.recordUnit(this.buffer);
    this.buffer = '';
    return hit;
  }

  private flushDelimited(): ReplyLoopMatch | null {
    this.runOnChunks.length = 0;
    if (this.buffer.length === 0) return null;
    const unit = this.buffer;
    this.buffer = '';
    return this.recordUnit(unit);
  }

  private flushRunOn(): ReplyLoopMatch | null {
    const chunk = this.buffer;
    this.buffer = '';
    const unitHit = this.recordUnit(chunk);
    if (unitHit) return unitHit;

    this.runOnChunks.push(chunk);
    if (this.runOnChunks.length > this.runOnUnits) {
      this.runOnChunks.shift();
    }
    if (this.runOnChunks.length >= this.runOnUnits) {
      const distinct = countDistinctTokensCapped(this.runOnChunks, this.runOnMaxDistinctTokens);
      if (distinct <= this.runOnMaxDistinctTokens) {
        this.matched = {
          kind: 'run_on_low_diversity',
          units: this.runOnChunks.length,
          distinct,
        };
        return this.matched;
      }
    }
    return null;
  }

  private recordUnit(raw: string): ReplyLoopMatch | null {
    const normalized = normalizeUnit(raw);
    if (normalized.length === 0) return null;

    if (this.ring.length < this.window) {
      this.ring.push(normalized);
    } else {
      const evicted = this.ring[this.ringHead] as string;
      const prevCount = (this.counts.get(evicted) ?? 1) - 1;
      if (prevCount <= 0) this.counts.delete(evicted);
      else this.counts.set(evicted, prevCount);
      this.ring[this.ringHead] = normalized;
      this.ringHead = (this.ringHead + 1) % this.window;
    }

    this.counts.set(normalized, (this.counts.get(normalized) ?? 0) + 1);
    if (this.ring.length >= this.window && this.counts.size <= this.maxDistinctUnits) {
      this.matched = {
        kind: 'repeated_units',
        window: this.window,
        distinct: this.counts.size,
      };
      return this.matched;
    }
    return null;
  }
}

/** Pure helper that feeds a complete text through a fresh `ReplyLoopGuard`. */
export function detectReplyLoop(
  text: string,
  config?: ReplyLoopGuardConfig,
): ReplyLoopMatch | null {
  const guard = new ReplyLoopGuard(config);
  return guard.push(text) ?? guard.flush();
}
