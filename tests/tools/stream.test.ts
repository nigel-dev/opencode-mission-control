import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { Job } from '../../src/lib/job-state';
import * as jobState from '../../src/lib/job-state';
import * as jobRuntime from '../../src/lib/job-runtime';

const { mc_stream } = await import('../../src/tools/stream');

let mockGetJobByName: Mock;
let mockSubscribe: Mock;

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'test-job-id',
    name: 'test-job',
    worktreePath: '/tmp/mc-worktrees/test-job',
    branch: 'mc/test-job',
    status: 'running',
    prompt: 'Test prompt',
    createdAt: new Date().toISOString(),
    sessionID: 'ses_stream',
    ...overrides,
  };
}

function makeEventStream(events: unknown[], waitForAbort = false) {
  return async function* (signal?: AbortSignal) {
    for (const event of events) {
      if (signal?.aborted) {
        return;
      }
      yield event;
    }
    if (waitForAbort && signal && !signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  };
}

describe('mc_stream', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetJobByName = vi.spyOn(jobState, 'getJobByName').mockResolvedValue(makeJob()) as unknown as Mock;
    mockSubscribe = vi.fn().mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
      makeEventStream([])(signal),
    );
    vi.spyOn(jobRuntime, 'getRuntimeClient').mockReturnValue({
      event: { subscribe: mockSubscribe },
    } as unknown as ReturnType<typeof jobRuntime.getRuntimeClient>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('tool definition', () => {
    it('should have name mc_stream and required arg name', () => {
      expect(mc_stream.name).toBe('mc_stream');
      expect(mc_stream.input.shape.name).toBeDefined();
    });

    it('should accept valid arguments and reject invalid ones', () => {
      expect(mc_stream.input.safeParse({ name: 'test-job' }).success).toBe(true);
      expect(
        mc_stream.input.safeParse({
          name: 'test-job',
          filter: 'file.edited',
          durationMs: 1000,
          maxEvents: 5,
        }).success,
      ).toBe(true);
      expect(mc_stream.input.safeParse({ name: 'test-job', filter: 'bogus' }).success).toBe(false);
      expect(mc_stream.input.safeParse({ name: 'test-job', durationMs: 10 }).success).toBe(false);
      expect(mc_stream.input.safeParse({ name: 'test-job', maxEvents: 0 }).success).toBe(false);
    });
  });

  describe('error handling and non-running jobs', () => {
    it('should throw when job is not found', async () => {
      mockGetJobByName.mockResolvedValue(undefined);

      await expect(mc_stream.execute({ name: 'missing' })).rejects.toThrow('Job "missing" not found');
      expect(mockSubscribe).not.toHaveBeenCalled();
    });

    it('should throw when job has no sessionID', async () => {
      mockGetJobByName.mockResolvedValue(makeJob({ sessionID: undefined }));

      await expect(mc_stream.execute({ name: 'test-job' })).rejects.toThrow(
        'Job "test-job" has no session to stream',
      );
      expect(mockSubscribe).not.toHaveBeenCalled();
    });

    it('should return immediately without subscribing for non-running jobs', async () => {
      mockGetJobByName.mockResolvedValue(makeJob({ status: 'completed' }));

      const result = await mc_stream.execute({ name: 'test-job' });
      const parsed = JSON.parse(result.content);

      expect(mockSubscribe).not.toHaveBeenCalled();
      expect(parsed.stopReason).toBe('job_not_running');
      expect(parsed.count).toBe(0);
      expect(parsed.events).toEqual([]);
    });

    it('should propagate non-timeout stream errors', async () => {
      mockSubscribe.mockRejectedValue(new Error('stream unavailable'));

      await expect(mc_stream.execute({ name: 'test-job', durationMs: 500 })).rejects.toThrow(
        'stream unavailable',
      );
    });
  });

  describe('filtering and lifecycle', () => {
    const sampleEvents = [
      { type: 'session.tool.called', data: { sessionID: 'ses_other', id: 't0' } },
      { type: 'filesystem.changed', data: { file: '/tmp/other/a.ts', event: 'change' } },
      { type: 'filesystem.changed', data: { file: '/tmp/mc-worktrees/test-job/src/a.ts', event: 'change' } },
      { type: 'filesystem.changed', data: { file: '/tmp/mc-worktrees/test-job/src/deleted.ts', event: 'unlink' } },
      { type: 'session.tool.called', data: { sessionID: 'ses_stream', id: 't1', input: { command: 'ls' } } },
      { type: 'session.tool.failed', data: { sessionID: 'ses_stream', id: 't2', error: 'boom' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_stream' } },
    ];

    it('should collect only events belonging to the job and stop on terminal event', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(sampleEvents)(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', filter: 'all' });
      const parsed = JSON.parse(result.content);

      expect(parsed.stopReason).toBe('job_finished');
      expect(parsed.count).toBe(4);
      expect(parsed.events.map((e: { eventType: string }) => e.eventType)).toEqual([
        'filesystem.changed',
        'session.tool.called',
        'session.tool.failed',
        'session.execution.succeeded',
      ]);
    });

    it('should filter file.edited events', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(sampleEvents)(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', filter: 'file.edited' });
      const parsed = JSON.parse(result.content);

      expect(parsed.count).toBe(1);
      expect(parsed.events[0].type).toBe('file.edited');
      expect(parsed.events[0].payload.path).toBe('/tmp/mc-worktrees/test-job/src/a.ts');
    });

    it('should filter tool events including tool failures', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(sampleEvents)(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', filter: 'tool' });
      const parsed = JSON.parse(result.content);

      expect(parsed.count).toBe(2);
      expect(parsed.events.map((e: { eventType: string }) => e.eventType)).toEqual([
        'session.tool.called',
        'session.tool.failed',
      ]);
    });

    it('should filter error events', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(sampleEvents)(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', filter: 'error' });
      const parsed = JSON.parse(result.content);

      expect(parsed.count).toBe(1);
      expect(parsed.events[0].type).toBe('error');
      expect(parsed.events[0].eventType).toBe('session.tool.failed');
    });

    it('should stop early when maxEvents is reached', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(sampleEvents)(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', filter: 'all', maxEvents: 2 });
      const parsed = JSON.parse(result.content);

      expect(parsed.stopReason).toBe('max_events');
      expect(parsed.count).toBe(2);
    });

    it('should stop cleanly on durationMs timeout', async () => {
      mockSubscribe.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
        makeEventStream(
          [{ type: 'session.tool.called', data: { sessionID: 'ses_stream', id: 't1' } }],
          true,
        )(signal),
      );

      const result = await mc_stream.execute({ name: 'test-job', durationMs: 100 });
      const parsed = JSON.parse(result.content);

      expect(parsed.stopReason).toBe('timeout');
      expect(parsed.count).toBe(1);
    });
  });
});
