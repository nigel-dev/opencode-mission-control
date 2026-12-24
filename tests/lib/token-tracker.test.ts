import { describe, it, expect } from 'vitest';
import {
  TokenTracker,
  estimateCostUsd,
  evaluateBudget,
  formatBudgetAlert,
  isTokenTrackingEnabled,
  resolveCostUsd,
  resolveModelPricing,
  toTokenUsageSummary,
} from '../../src/lib/token-tracker';
import type { Job } from '../../src/lib/job-state';
import type { MCConfig } from '../../src/lib/config';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'job-1',
    worktreePath: '/wt/job-1',
    branch: 'mc/job-1',
    status: 'running',
    prompt: 'Do work',
    createdAt: new Date().toISOString(),
    sessionID: 'ses_1',
    ...overrides,
  };
}

function makeConfig(tokenTracking?: MCConfig['tokenTracking']): MCConfig {
  return {
    pollInterval: 10000,
    worktreeBasePath: '/tmp/wt',
    ...(tokenTracking ? { tokenTracking } : {}),
  };
}

describe('token-tracker', () => {
  describe('isTokenTrackingEnabled', () => {
    it('is OFF by default when config or tokenTracking is omitted', () => {
      expect(isTokenTrackingEnabled(undefined)).toBe(false);
      expect(isTokenTrackingEnabled(makeConfig())).toBe(false);
      expect(isTokenTrackingEnabled(makeConfig({}))).toBe(false);
      expect(isTokenTrackingEnabled(makeConfig({ enabled: false }))).toBe(false);
    });

    it('is ON only when tokenTracking.enabled is true', () => {
      expect(isTokenTrackingEnabled(makeConfig({ enabled: true }))).toBe(true);
    });
  });

  describe('model pricing and cost estimation', () => {
    it('resolves known models with and without provider/variant', () => {
      const sonnet = resolveModelPricing('anthropic/claude-sonnet-4#high');
      expect(sonnet.inputPer1M).toBe(3.0);
      expect(sonnet.outputPer1M).toBe(15.0);

      const bare = resolveModelPricing('gpt-4o');
      expect(bare.inputPer1M).toBe(2.5);
      expect(bare.outputPer1M).toBe(10.0);
    });

    it('applies custom pricing overrides over default rates and reported cost', () => {
      const customPricing = {
        'custom/fast-model': { inputPer1M: 1.0, outputPer1M: 2.0 },
      };
      const tokens = { input: 500_000, output: 250_000 };
      expect(estimateCostUsd(tokens, 'custom/fast-model', customPricing)).toBeCloseTo(1.0, 6);
      // Custom pricing overrides server-reported cost
      expect(resolveCostUsd(tokens, 99.0, 'custom/fast-model', customPricing)).toBeCloseTo(1.0, 6);
    });

    it('uses server-reported cost when > 0 and no custom override exists', () => {
      const tokens = { input: 1000, output: 500 };
      expect(resolveCostUsd(tokens, 0.42, 'anthropic/claude-sonnet-4')).toBe(0.42);
    });

    it('estimates cost from tokens when server-reported cost is 0 or missing', () => {
      const tokens = {
        input: 1_000_000,
        output: 1_000_000,
        reasoning: 0,
        cache: { read: 1_000_000, write: 0 },
      };
      // claude-sonnet-4: 3.0 + 15.0 + 0.3 = 18.3
      expect(resolveCostUsd(tokens, 0, 'anthropic/claude-sonnet-4')).toBeCloseTo(18.3, 6);
    });

    it('summarizes all token categories into totalTokens', () => {
      const summary = toTokenUsageSummary(
        {
          input: 100,
          output: 50,
          reasoning: 25,
          cache: { read: 200, write: 25 },
        },
        0.01,
        'anthropic/claude-sonnet-4',
      );
      expect(summary.totalTokens).toBe(400);
      expect(summary.costUsd).toBe(0.01);
      expect(summary.model).toBe('anthropic/claude-sonnet-4');
    });
  });

  describe('evaluateBudget', () => {
    it('returns ok when no budget is configured', () => {
      expect(evaluateBudget({ totalTokens: 100_000, costUsd: 5 })).toEqual({
        status: 'ok',
        ratio: 0,
        crossedThresholds: [],
      });
    });

    it('detects warning thresholds and exceeded limits across tokens and cost', () => {
      const budget = { maxTokens: 10_000, maxCostUsd: 1.0 };
      const thresholds = [0.5, 0.8];

      const under = evaluateBudget({ totalTokens: 4_000, costUsd: 0.2 }, budget, thresholds);
      expect(under.status).toBe('ok');

      const warn50 = evaluateBudget({ totalTokens: 5_500, costUsd: 0.2 }, budget, thresholds);
      expect(warn50.status).toBe('warning');
      expect(warn50.crossedThresholds).toEqual([0.5]);

      const warn80ByCost = evaluateBudget({ totalTokens: 2_000, costUsd: 0.85 }, budget, thresholds);
      expect(warn80ByCost.status).toBe('warning');
      expect(warn80ByCost.crossedThresholds).toEqual([0.5, 0.8]);

      const exceeded = evaluateBudget({ totalTokens: 10_000, costUsd: 0.5 }, budget, thresholds);
      expect(exceeded.status).toBe('exceeded');
      expect(exceeded.ratio).toBe(1);
    });
  });

  describe('TokenTracker', () => {
    it('deduplicates job warning thresholds and exceeded alerts', () => {
      const tracker = new TokenTracker();
      const config = makeConfig({
        enabled: true,
        jobBudget: { maxTokens: 1000 },
        warningThresholds: [0.5, 0.8],
      });
      const job = makeJob();

      // 400 tokens -> ok
      expect(tracker.recordUsage(job, { input: 300, output: 100 }, { config }).jobAlert).toBeUndefined();

      // 600 tokens -> crosses 0.5
      const w1 = tracker.recordUsage(job, { input: 450, output: 150 }, { config });
      expect(w1.jobAlert?.level).toBe('warning');
      expect(w1.jobAlert?.threshold).toBe(0.5);

      // 700 tokens -> already fired 0.5, no duplicate
      expect(tracker.recordUsage(job, { input: 500, output: 200 }, { config }).jobAlert).toBeUndefined();

      // 850 tokens -> crosses 0.8
      const w2 = tracker.recordUsage(job, { input: 600, output: 250 }, { config });
      expect(w2.jobAlert?.level).toBe('warning');
      expect(w2.jobAlert?.threshold).toBe(0.8);

      // 1100 tokens -> exceeded once
      const ex1 = tracker.recordUsage(job, { input: 800, output: 300 }, { config });
      expect(ex1.jobAlert?.level).toBe('exceeded');

      // 1200 tokens -> exceeded already fired, no duplicate
      expect(tracker.recordUsage(job, { input: 900, output: 300 }, { config }).jobAlert).toBeUndefined();
    });

    it('aggregates step events when cumulative usage has not been seen and avoids double-counting', () => {
      const tracker = new TokenTracker();
      const config = makeConfig({ enabled: true });
      const job = makeJob();

      const s1 = tracker.recordUsage(job, { input: 100, output: 50 }, { cumulative: false, config });
      expect(s1.usage.totalTokens).toBe(150);

      const s2 = tracker.recordUsage(job, { input: 200, output: 50 }, { cumulative: false, config });
      expect(s2.usage.totalTokens).toBe(400);

      // Once cumulative arrives, it becomes authoritative and subsequent step events are ignored.
      const cum = tracker.recordUsage(job, { input: 350, output: 150 }, { cumulative: true, config });
      expect(cum.usage.totalTokens).toBe(500);

      const s3 = tracker.recordUsage(job, { input: 100, output: 50 }, { cumulative: false, config });
      expect(s3.usage.totalTokens).toBe(500);
    });

    it('evaluates plan-wide budgets across multiple jobs', () => {
      const tracker = new TokenTracker();
      const config = makeConfig({
        enabled: true,
        planBudget: { maxTokens: 1000 },
        warningThresholds: [0.8],
      });

      const jobA = makeJob({ id: 'a', name: 'job-a', planId: 'plan-1', status: 'completed', tokenUsage: toTokenUsageSummary({ input: 400, output: 100 }, 0.01) });
      const jobB = makeJob({ id: 'b', name: 'job-b', planId: 'plan-1', status: 'running' });

      tracker.recordUsage(jobB, { input: 250, output: 100 }, { config });
      const warn = tracker.evaluatePlanBudget('plan-1', jobB, [jobA, jobB], undefined, config);
      expect(warn?.scope).toBe('plan');
      expect(warn?.level).toBe('warning');
      expect(warn?.usage.totalTokens).toBe(850);
      expect(formatBudgetAlert(warn!)).toContain('85%');

      tracker.recordUsage(jobB, { input: 400, output: 200 }, { config });
      const exceeded = tracker.evaluatePlanBudget('plan-1', jobB, [jobA, jobB], undefined, config);
      expect(exceeded?.scope).toBe('plan');
      expect(exceeded?.level).toBe('exceeded');
      expect(exceeded?.usage.totalTokens).toBe(1100);
    });
  });
});
