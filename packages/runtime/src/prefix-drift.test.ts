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

  it('tracks cumulative thread cache usage, drift counts, lastDriftedComponents, and aggregate metrics', () => {
    let now = 10_000;
    const tracker = new PrefixDriftTracker(3, () => now);
    expect(tracker.getThreadSummary('missing')).toBeUndefined();

    // Step 1 on turn r1: baseline snapshot (0 drifts)
    const first = tracker.observe({
      threadId: 's1',
      runId: 'r1',
      system: 'sys-v1',
      tools: [{ name: 'read_file', description: 'Read' }],
      pinnedContexts: { rules: 'v1' },
    });
    tracker.recordStepUsage('s1', {
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 600,
      cacheWriteTokens: 400,
    });

    // Step 2 on turn r1: within-turn tool drift
    now = 10_500;
    tracker.observe({
      threadId: 's1',
      runId: 'r1',
      system: 'sys-v1',
      tools: [
        { name: 'read_file', description: 'Read' },
        { name: 'grep_search', description: 'Grep' },
      ],
      pinnedContexts: { rules: 'v1' },
    });
    tracker.recordStepUsage('s1', {
      inputTokens: 2_000,
      outputTokens: 150,
      cacheReadTokens: 1_800,
      cacheWriteTokens: 0,
    });

    // Step 3 on turn r1: stable prefix — lastDriftedComponents must preserve ['tools']
    now = 11_000;
    const third = tracker.observe({
      threadId: 's1',
      runId: 'r1',
      system: 'sys-v1',
      tools: [
        { name: 'read_file', description: 'Read' },
        { name: 'grep_search', description: 'Grep' },
      ],
      pinnedContexts: { rules: 'v1' },
    });

    const midSummary = tracker.getThreadSummary('s1');
    expect(midSummary).toEqual({
      threadId: 's1',
      stepsObserved: 3,
      withinTurnDrifts: 1,
      acrossTurnDrifts: 0,
      lastDriftedComponents: ['tools'],
      currentHashes: {
        systemHash: third.systemHash,
        toolsHash: third.toolsHash,
        pinnedHash: third.pinnedHash,
      },
      totals: {
        inputTokens: 3_000,
        outputTokens: 250,
        cacheReadTokens: 2_400,
        cacheWriteTokens: 400,
      },
      cacheHitRatio: 0.8,
      lastUpdatedAtMs: 11_000,
    });
    expect(third.systemHash).toBe(first.systemHash);

    // Turn r2: across-turn system + pinned drift
    now = 12_000;
    const fourth = tracker.observe({
      threadId: 's1',
      runId: 'r2',
      system: 'sys-v2',
      tools: [
        { name: 'read_file', description: 'Read' },
        { name: 'grep_search', description: 'Grep' },
      ],
      pinnedContexts: { rules: 'v2' },
    });

    const afterTurn2 = tracker.getThreadSummary('s1');
    expect(afterTurn2?.stepsObserved).toBe(4);
    expect(afterTurn2?.withinTurnDrifts).toBe(1);
    expect(afterTurn2?.acrossTurnDrifts).toBe(1);
    expect(afterTurn2?.lastDriftedComponents).toEqual(['system', 'pinned']);
    expect(afterTurn2?.currentHashes).toEqual({
      systemHash: fourth.systemHash,
      toolsHash: fourth.toolsHash,
      pinnedHash: fourth.pinnedHash,
    });

    // Mutating returned summary must not mutate internal tracker state
    if (afterTurn2) {
      afterTurn2.totals.inputTokens = 999_999;
    }
    expect(tracker.getThreadSummary('s1')?.totals.inputTokens).toBe(3_000);
  });

  it('supports recording usage before observe() without false drift and aggregates across threads', () => {
    let now = 5_000;
    const tracker = new PrefixDriftTracker(2, () => now);

    tracker.recordStepUsage('pre-thread', {
      inputTokens: 500,
      outputTokens: 50,
      cacheReadTokens: 250,
      cacheWriteTokens: -10, // negative ignored safely
    });
    expect(tracker.peek('pre-thread')).toBeUndefined();
    expect(tracker.getThreadSummary('pre-thread')).toEqual({
      threadId: 'pre-thread',
      stepsObserved: 0,
      withinTurnDrifts: 0,
      acrossTurnDrifts: 0,
      lastDriftedComponents: [],
      totals: {
        inputTokens: 500,
        outputTokens: 50,
        cacheReadTokens: 250,
        cacheWriteTokens: 0,
      },
      cacheHitRatio: 0.5,
      lastUpdatedAtMs: 5_000,
    });

    now = 5_100;
    const report = tracker.observe({
      threadId: 'pre-thread',
      runId: 'r1',
      system: 's',
      tools: [],
      pinnedContexts: {},
    });
    expect(report.withinTurnDrift).toBe(false);
    expect(report.acrossTurnDrift).toBe(false);
    expect(tracker.peek('pre-thread')?.runId).toBe('r1');
    expect(tracker.getThreadSummary('pre-thread')?.stepsObserved).toBe(1);
    expect(tracker.getThreadSummary('pre-thread')?.totals.inputTokens).toBe(500);

    tracker.observe({
      threadId: 'other-thread',
      runId: 'r2',
      system: 's',
      tools: [],
      pinnedContexts: {},
    });
    tracker.recordStepUsage('other-thread', {
      inputTokens: 500,
      cacheReadTokens: 500,
    });

    expect(tracker.getAggregateSummary()).toEqual({
      trackedThreads: 2,
      stepsObserved: 2,
      withinTurnDrifts: 0,
      acrossTurnDrifts: 0,
      totals: {
        inputTokens: 1_000,
        outputTokens: 50,
        cacheReadTokens: 750,
        cacheWriteTokens: 0,
      },
      cacheHitRatio: 0.75,
    });
  });
});
