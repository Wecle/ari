import { describe, expect, it } from 'vitest';
import {
  countStreamOutputTokens,
  createStreamOutputCounter,
  STREAM_OUTPUT_ESTIMATOR_VERSION,
  STREAM_OUTPUT_TOKENS_PER_CHAR,
} from './tokens';

describe('stream output counter', () => {
  it('has a version that settlements record', () => {
    expect(STREAM_OUTPUT_ESTIMATOR_VERSION).toBe('stream-output-v1');
  });
  it('counts Chinese by the calibrated figure, below the conservative context estimate', () => {
    expect(countStreamOutputTokens('你好，世界')).toBe(
      Math.ceil(5 * STREAM_OUTPUT_TOKENS_PER_CHAR.cjk),
    );
    expect(countStreamOutputTokens('你好世界')).toBe(4);
  });
  it('counts English letters at a quarter token and spaces lightly', () => {
    expect(countStreamOutputTokens('hello world')).toBe(3);
  });
  it('counts mixed text by class', () => {
    expect(countStreamOutputTokens('用 GPT-6 写 3 行')).toBe(
      Math.ceil(
        4 * STREAM_OUTPUT_TOKENS_PER_CHAR.cjk +
          3 * STREAM_OUTPUT_TOKENS_PER_CHAR.asciiLetter +
          1 * STREAM_OUTPUT_TOKENS_PER_CHAR.asciiPunctuation +
          2 * STREAM_OUTPUT_TOKENS_PER_CHAR.digit +
          4 * STREAM_OUTPUT_TOKENS_PER_CHAR.whitespace,
      ),
    );
  });
  it('counts tool-call arguments, which are mostly punctuation and short words', () => {
    expect(countStreamOutputTokens('{"a":1}')).toBe(
      Math.ceil(
        1 * STREAM_OUTPUT_TOKENS_PER_CHAR.asciiLetter +
          1 * STREAM_OUTPUT_TOKENS_PER_CHAR.digit +
          5 * STREAM_OUTPUT_TOKENS_PER_CHAR.asciiPunctuation,
      ),
    );
  });
  it('counts emoji and other scripts and is additive over pieces', () => {
    const counter = createStreamOutputCounter();
    expect(counter.empty).toBe(true);
    for (const piece of ['你好', '😀', 'привет', ' ok']) counter.add(piece);
    expect(counter.empty).toBe(false);
    expect(counter.tokens()).toBe(countStreamOutputTokens('你好😀привет ok'));
  });
  it('is lower than the sizing estimator for Chinese, which must not undercharge a context but should not overcharge a settlement', async () => {
    const { estimateTextTokens } = await import('./tokens');
    expect(countStreamOutputTokens('你好世界，这是一个测试')).toBeLessThan(
      estimateTextTokens('你好世界，这是一个测试'),
    );
  });
});
