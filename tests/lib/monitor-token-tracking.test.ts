import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Job } from '../../src/lib/job-state';
import type { PlanSpec } from '../../src/lib/plan-types';
import * as jobState from '../../src/lib/job-state';
import * as configMod from '../../src/lib/config';
import * as planState from '../../src/lib/plan-state';
import { runInProject } from '../../src/lib/project-context';
import { setRuntimeClient, type RuntimeClient } from '../../src/lib/job-runtime';
import type { BudgetAlert } from '../../src/lib/token-tracker';

const { JobMonitor } = await import('../../src/lib/monitor');

class EventChannel {
  private queue: Array<{ event?: unknown; end?: boolean }> = [];
  private wake: (() => void) | null = null;

  push(type: string, data: Record<string, unknown>): void {
    this.queue.push({ event: { type, data } });
    this.wake?.();
  }

  end(): void {
    this.queue.push({ end: true });
    this.wake?.();
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<unknown> {
    while (true) {
      while (this.queue.length === 0) {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        this.wake = null;
      }
      const item = this.queue.shift()!;
      if (item.end) return;
      yield item.event;
    }
  }
}

function createFakeClient(channel: EventChannel) {
  return {
    event: {
      subscribe: vi.fn((options?: { signal?: AbortSignal }) => channel.stream(options?.signal)),
    },
    session: {
      get: vi.fn(async () => ({ time: { busy: Date.now() } })),
      context: vi.fn(async () => []),
      prompt: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => undefined),
    },
    permission: {
      list: vi.fn(async () => []),
      reply: vi.fn(async () => undefined),
    },
  };
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-a',
    name: 'job-a',
    worktreePath: '/wt/job-a',
    branch: 'mc/job-a',
    status: 'running',
    prompt: 'Do the work',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    sessionID: 'ses_a',
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
}

describe('JobMonitor token tracking and budget enforcement', () => {
  let channel: EventChannel;
  let client: ReturnType<typeof createFakeClient>;
  let jobs: Job[];
  let activePlan: PlanSpec | null;

  beforeEach(() => {
    vi.restoreAllMocks();
    channel = new EventChannel();
    client = createFakeClient(channel);
    jobs = [makeJob()];
    activePlan = null;

    runInProject('/proj', () => {
      setRuntimeClient(client as unknown as RuntimeClient);
    });

    vi.spyOn(jobState, 'getRunningJobs').mockImplementation(async () =>
      jobs.filter((j) => j.status === 'running'),
    );
    vi.spyOn(jobState, 'loadJobState').mockImplementation(async () => ({
      version: 4,
      jobs,
      updatedAt: new Date().toISOString(),
    }));
    vi.spyOn(jobState, 'getJob').mockImplementation(async (id: string) =>
      jobs.find((j) => j.id === id),
    );
    vi.spyOn(jobState, 'updateJob').mockImplementation(async (id: string, updates: Partial<Job>) => {
      const idx = jobs.findIndex((j) => j.id === id);
      if (idx >= 0) {
        jobs[idx] = { ...jobs[idx], ...updates };
      }
    });
    vi.spyOn(planState, 'loadPlan').mockImplementation(async () => activePlan);
    vi.spyOn(planState, 'updatePlanFields').mockImplementation(async (_id, fields) => {
      if (activePlan) {
        activePlan = { ...activePlan, ...fields };
      }
    });
  });

  afterEach(() => {
    channel.end();
    runInProject('/proj', () => {
      setRuntimeClient(null);
    });
    vi.restoreAllMocks();
  });

  it('does not track tokens or enforce budgets when tokenTracking is OFF by default', async () => {
    vi.spyOn(configMod, 'loadConfig').mockResolvedValue({
      pollInterval: 10000,
      worktreeBasePath: '/tmp/wt',
    });

    const monitor = new JobMonitor({ pollInterval: 60_000 });
    const warnings: BudgetAlert[] = [];
    const exceeded: BudgetAlert[] = [];
    monitor.on('budget_warning', (_job, alert) => warnings.push(alert as BudgetAlert));
    monitor.on('budget_exceeded', (_job, alert) => exceeded.push(alert as BudgetAlert));

    await runInProject('/proj', async () => {
      monitor.start();
      await flush();

      channel.push('session.usage.updated', {
        sessionID: 'ses_a',
        cost: 50,
        tokens: { input: 500_000, output: 500_000, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await flush();

      expect(monitor.getTokenUsage('job-a')).toBeUndefined();
      expect(warnings).toHaveLength(0);
      expect(exceeded).toHaveLength(0);
      expect(client.session.interrupt).not.toHaveBeenCalled();
      monitor.stop();
    });
  });

  it('emits budget_warning and stops job on budget_exceeded when enabled', async () => {
    vi.spyOn(configMod, 'loadConfig').mockResolvedValue({
      pollInterval: 10000,
      worktreeBasePath: '/tmp/wt',
      tokenTracking: {
        enabled: true,
        jobBudget: { maxTokens: 1000 },
        warningThresholds: [0.8],
        onBudgetExceeded: 'stop',
      },
    });

    const monitor = new JobMonitor({ pollInterval: 60_000 });
    const warnings: BudgetAlert[] = [];
    const exceeded: BudgetAlert[] = [];
    monitor.on('budget_warning', (_job, alert) => warnings.push(alert as BudgetAlert));
    monitor.on('budget_exceeded', (_job, alert) => exceeded.push(alert as BudgetAlert));

    await runInProject('/proj', async () => {
      monitor.start();
      await flush();

      channel.push('session.usage.updated', {
        sessionID: 'ses_a',
        cost: 0.01,
        tokens: { input: 700, output: 150, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await flush();

      expect(monitor.getTokenUsage('job-a')?.totalTokens).toBe(850);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].level).toBe('warning');
      expect(jobs[0].status).toBe('running');

      channel.push('session.usage.updated', {
        sessionID: 'ses_a',
        cost: 0.02,
        tokens: { input: 850, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await flush();

      expect(exceeded).toHaveLength(1);
      expect(exceeded[0].level).toBe('exceeded');
      expect(jobs[0].status).toBe('stopped');
      expect(jobs[0].tokenUsage?.totalTokens).toBe(1050);
      expect(client.session.interrupt).toHaveBeenCalledWith({ sessionID: 'ses_a', resume: false });
      monitor.stop();
    });
  });

  it('respects onBudgetExceeded: "warn" without stopping the job', async () => {
    vi.spyOn(configMod, 'loadConfig').mockResolvedValue({
      pollInterval: 10000,
      worktreeBasePath: '/tmp/wt',
      tokenTracking: {
        enabled: true,
        jobBudget: { maxCostUsd: 0.05 },
        onBudgetExceeded: 'warn',
      },
    });

    const monitor = new JobMonitor({ pollInterval: 60_000 });
    const exceeded: BudgetAlert[] = [];
    monitor.on('budget_exceeded', (_job, alert) => exceeded.push(alert as BudgetAlert));

    await runInProject('/proj', async () => {
      monitor.start();
      await flush();

      channel.push('session.usage.updated', {
        sessionID: 'ses_a',
        cost: 0.06,
        tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await flush();

      expect(exceeded).toHaveLength(1);
      expect(jobs[0].status).toBe('running');
      expect(client.session.interrupt).not.toHaveBeenCalled();
      monitor.stop();
    });
  });

  it('pauses plan and stops running plan jobs when plan budget is exceeded', async () => {
    jobs = [
      makeJob({ id: 'job-a', name: 'job-a', planId: 'plan-1', sessionID: 'ses_a' }),
      makeJob({ id: 'job-b', name: 'job-b', planId: 'plan-1', sessionID: 'ses_b' }),
    ];
    activePlan = {
      id: 'plan-1',
      name: 'feat: test plan',
      mode: 'autopilot',
      status: 'running',
      jobs: [],
      integrationBranch: 'mc/integration-plan-1',
      baseCommit: 'abc123',
      createdAt: new Date().toISOString(),
      budget: { maxTokens: 1000 },
    };

    vi.spyOn(configMod, 'loadConfig').mockResolvedValue({
      pollInterval: 10000,
      worktreeBasePath: '/tmp/wt',
      tokenTracking: {
        enabled: true,
        onBudgetExceeded: 'pause',
      },
    });

    const monitor = new JobMonitor({ pollInterval: 60_000 });
    const exceeded: BudgetAlert[] = [];
    monitor.on('budget_exceeded', (_job, alert) => exceeded.push(alert as BudgetAlert));

    await runInProject('/proj', async () => {
      monitor.start();
      await flush();

      channel.push('session.usage.updated', {
        sessionID: 'ses_a',
        cost: 0.01,
        tokens: { input: 400, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      channel.push('session.usage.updated', {
        sessionID: 'ses_b',
        cost: 0.01,
        tokens: { input: 300, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await flush();

      expect(exceeded.some((a) => a.scope === 'plan')).toBe(true);
      expect(activePlan?.status).toBe('paused');
      expect(jobs[0].status).toBe('stopped');
      expect(jobs[1].status).toBe('stopped');
      expect(client.session.interrupt).toHaveBeenCalledTimes(2);
      monitor.stop();
    });
  });
});
