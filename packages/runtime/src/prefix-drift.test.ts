import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { computeCacheHitRatio, PrefixDriftTracker, summarizeToolDefs } from './prefix-drift';

describe('PrefixDriftTracker', () => {
  it('distinguishes stable prefixes, within-turn drift, and across-turn drift', () => {
    const tracker = new PrefixDriftTracker(2);
    const tools = [
      ...summarizeToolDefs([
        {
          name: 'read_file',
          description: 'Read a file',
          inputSchema: z.object({ path: z.string() }),
        },
      ]).values(),
    ];

    const first = tracker.observe({
      threadId: 't1',
      runId: 'r1',
      system: 'frozen system',
      tools,
      pinnedContexts: { date: '2026-12-11' },
    });
    expect(first.withinTurnDrift).toBe(false);
    expect(first.acrossTurnDrift).toBe(false);

    const within = tracker.observe({
      threadId: 't1',
      runId: 'r1',
      system: 'frozen system',
      tools: [...tools, { name: 'bash', description: 'Run command' }],
      pinnedContexts: { date: '2026-12-11' },
    });
    expect(within.withinTurnDrift).toBe(true);
    expect(within.withinTurnChanged).toEqual(['tools']);
    expect(within.acrossTurnDrift).toBe(false);

    const across = tracker.observe({
      threadId: 't1',
      runId: 'r2',
      system: 'frozen system',
      tools: [...tools, { name: 'bash', description: 'Run command' }],
      pinnedContexts: { date: '2026-12-12' },
    });
    expect(across.withinTurnDrift).toBe(false);
    expect(across.acrossTurnDrift).toBe(true);
    expect(across.acrossTurnChanged).toEqual(['pinned']);
  });

  it('evicts the least recently used thread when exceeding maxThreads', () => {
    const tracker = new PrefixDriftTracker(2);
    tracker.observe({ threadId: 'a', runId: 'r1', system: 's', tools: [], pinnedContexts: {} });
    tracker.observe({ threadId: 'b', runId: 'r1', system: 's', tools: [], pinnedContexts: {} });
    tracker.observe({ threadId: 'c', runId: 'r1', system: 's', tools: [], pinnedContexts: {} });
    expect(tracker.size()).toBe(2);
    expect(tracker.peek('a')).toBeUndefined();
    expect(tracker.peek('b')).toBeDefined();
    expect(tracker.peek('c')).toBeDefined();
  });

  it('computes cache hit ratio safely', () => {
    expect(computeCacheHitRatio({ inputTokens: 1000, cacheReadTokens: 750 })).toBe(0.75);
    expect(computeCacheHitRatio({ inputTokens: 0, cacheReadTokens: 0 })).toBeNull();
  });
});
