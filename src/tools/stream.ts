import { z } from 'zod';
import { getJobByName, type Job } from '../lib/job-state';
import { getRuntimeClient } from '../lib/job-runtime';

export type StreamFilter = 'file.edited' | 'tool' | 'error' | 'all';

export type StreamStopReason =
  | 'timeout'
  | 'max_events'
  | 'job_finished'
  | 'job_not_running'
  | 'stream_ended';

export interface StreamEventEntry {
  type: 'file.edited' | 'tool' | 'error' | 'status';
  eventType: string;
  timestamp: string;
  payload: unknown;
}

const DEFAULT_DURATION_MS = 5000;
const MAX_DURATION_MS = 60000;
const MIN_DURATION_MS = 100;
const DEFAULT_MAX_EVENTS = 20;
const MAX_EVENTS_LIMIT = 200;

const TOOL_EVENT_TYPES = new Set([
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
]);

const TERMINAL_EVENT_TYPES = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.deleted',
]);

interface RawEvent {
  type: string;
  data?: Record<string, unknown>;
}

function asRawEvent(raw: unknown): RawEvent | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const candidate = raw as { type?: unknown; data?: unknown };
  if (typeof candidate.type !== 'string') {
    return undefined;
  }
  return {
    type: candidate.type,
    data: candidate.data && typeof candidate.data === 'object'
      ? (candidate.data as Record<string, unknown>)
      : undefined,
  };
}

function belongsToJob(event: RawEvent, job: Job): boolean {
  const sessionID = event.data?.sessionID;
  if (typeof sessionID === 'string') {
    return sessionID === job.sessionID;
  }
  if (event.type === 'filesystem.changed') {
    const file = event.data?.file;
    if (typeof file === 'string') {
      return file === job.worktreePath || file.startsWith(`${job.worktreePath}/`);
    }
  }
  return false;
}

function classifyEvent(event: RawEvent, filter: StreamFilter): StreamEventEntry | undefined {
  const timestamp = new Date().toISOString();
  const data = event.data ?? {};

  let category: StreamEventEntry['type'] | undefined;
  let payload: unknown = data;

  if (event.type === 'filesystem.changed' && data.event !== 'unlink') {
    category = 'file.edited';
    payload = { path: data.file, event: data.event };
  } else if (
    event.type === 'session.execution.failed' ||
    event.type === 'session.tool.failed' ||
    (event.type === 'session.execution.interrupted' && data.reason !== 'superseded')
  ) {
    category = 'error';
    payload = data;
  } else if (TOOL_EVENT_TYPES.has(event.type)) {
    category = 'tool';
    payload = data;
  } else if (TERMINAL_EVENT_TYPES.has(event.type)) {
    category = 'status';
    payload = data;
  }

  if (!category) {
    return undefined;
  }

  // `filter: 'error'` also captures tool failures even though they are tool events.
  if (filter !== 'all' && category !== filter) {
    if (!(filter === 'tool' && event.type === 'session.tool.failed')) {
      return undefined;
    }
  }

  return {
    type: category,
    eventType: event.type,
    timestamp,
    payload,
  };
}

export const mc_stream = {
  name: 'mc_stream',
  description: 'Stream live activity events from a running job session with optional filtering',
  input: z.object({
    name: z.string().describe('Job name'),
    filter: z
      .enum(['file.edited', 'tool', 'error', 'all'])
      .optional()
      .describe('Filter events by type: file.edited, tool, error, or all (default: all)'),
    durationMs: z
      .number()
      .int()
      .min(MIN_DURATION_MS)
      .max(MAX_DURATION_MS)
      .optional()
      .describe('Maximum time to listen for live events in milliseconds (default: 5000, max: 60000)'),
    maxEvents: z
      .number()
      .int()
      .min(1)
      .max(MAX_EVENTS_LIMIT)
      .optional()
      .describe('Maximum number of matching events to collect before returning (default: 20, max: 200)'),
  }).strict(),

  async execute(args: {
    name: string;
    filter?: StreamFilter;
    durationMs?: number;
    maxEvents?: number;
  }) {
    const job = await getJobByName(args.name);
    if (!job) {
      throw new Error(`Job "${args.name}" not found`);
    }

    if (!job.sessionID) {
      throw new Error(
        `Job "${args.name}" has no session to stream (it was launched by an older version of Mission Control).`,
      );
    }

    const filter: StreamFilter = args.filter ?? 'all';
    const durationMs = args.durationMs ?? DEFAULT_DURATION_MS;
    const maxEvents = args.maxEvents ?? DEFAULT_MAX_EVENTS;

    if (job.status !== 'running') {
      return {
        content: JSON.stringify({
          job: job.name,
          sessionID: job.sessionID,
          status: job.status,
          filter,
          durationMs,
          stopReason: 'job_not_running' satisfies StreamStopReason,
          count: 0,
          events: [],
          message: `Job "${job.name}" is ${job.status}; use mc_capture to inspect its transcript.`,
        }, null, 2),
      };
    }

    const events: StreamEventEntry[] = [];
    const controller = new AbortController();
    let stopReason: StreamStopReason = 'stream_ended';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      stopReason = 'timeout';
      controller.abort();
    }, durationMs);

    try {
      const stream = await getRuntimeClient().event.subscribe({ signal: controller.signal });

      for await (const raw of stream) {
        if (controller.signal.aborted) {
          break;
        }

        const event = asRawEvent(raw);
        if (!event || !belongsToJob(event, job)) {
          continue;
        }

        const entry = classifyEvent(event, filter);
        if (entry) {
          events.push(entry);
        }

        if (TERMINAL_EVENT_TYPES.has(event.type)) {
          stopReason = 'job_finished';
          break;
        }

        if (events.length >= maxEvents) {
          stopReason = 'max_events';
          break;
        }
      }
    } catch (error) {
      if (!timedOut) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }

    return {
      content: JSON.stringify({
        job: job.name,
        sessionID: job.sessionID,
        status: job.status,
        filter,
        durationMs,
        stopReason,
        count: events.length,
        events,
      }, null, 2),
    };
  },
};
