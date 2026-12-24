import { z } from 'zod';
import { loadPlan } from '../lib/plan-state';
import { loadJobState } from '../lib/job-state';
import { getSharedMonitor } from '../lib/orchestrator-singleton';
import type { JobSpec, PlanSpec } from '../lib/plan-types';

function getJobStatusIndicator(status: string): string {
  switch (status) {
    case 'running':
      return '▶';
    case 'completed':
      return '✓';
    case 'merged':
      return '✓✓';
    case 'failed':
      return '✗';
    case 'conflict':
      return '⚡';
    case 'queued':
      return '○';
    case 'waiting_deps':
      return '◌';
    case 'ready_to_merge':
      return '⬆';
    case 'merging':
      return '⇄';
    case 'stopped':
      return '⊘';
    case 'canceled':
      return '⊘';
    default:
      return '•';
  }
}

function formatJobLine(job: JobSpec): string {
  const indicator = getJobStatusIndicator(job.status);
  const deps =
    job.dependsOn?.length ? ` (deps: ${job.dependsOn.join(', ')})` : '';
  const error = job.error ? ` - Error: ${job.error}` : '';
  const merged = job.mergedAt ? ` (merged: ${job.mergedAt})` : '';
  return `  ${indicator} ${job.name}: ${job.status}${deps}${error}${merged}`;
}

function getNextActions(plan: PlanSpec): string {
  const queued = plan.jobs.filter((j) => j.status === 'queued').length;
  const waiting = plan.jobs.filter((j) => j.status === 'waiting_deps').length;
  const running = plan.jobs.filter((j) => j.status === 'running').length;
  const readyToMerge = plan.jobs.filter(
    (j) => j.status === 'ready_to_merge',
  ).length;
  const merging = plan.jobs.filter((j) => j.status === 'merging').length;

  const actions: string[] = [];
  if (running > 0) actions.push(`${running} job(s) running`);
  if (readyToMerge > 0) actions.push(`${readyToMerge} job(s) ready to merge`);
  if (merging > 0) actions.push(`${merging} job(s) merging`);
  if (queued > 0) actions.push(`${queued} job(s) queued`);
  if (waiting > 0) actions.push(`${waiting} job(s) waiting on deps`);

  return actions.length > 0 ? actions.join(', ') : 'None';
}

export const mc_plan_status = {
  name: 'mc_plan_status',
  description: 'Show status of the active orchestrated plan',
  input: z.object({}).strict(),
  async execute() {
    const plan = await loadPlan();
    if (!plan) {
      return { content: 'No active plan.' };
    }

    const merged = plan.jobs.filter((j) => j.status === 'merged').length;
    const total = plan.jobs.length;
    const progress = `${merged}/${total} merged`;

    const jobLines = plan.jobs.map(formatJobLine).join('\n');

    const lines: string[] = [
      `Plan: ${plan.name} (${plan.status})`,
      `Mode: ${plan.mode}`,
      `Progress: ${progress}`,
      '',
      'Jobs:',
      jobLines,
      '',
      `Next: ${getNextActions(plan)}`,
    ];

    if (plan.budget) {
      const budgetParts = [
        plan.budget.maxTokens !== undefined ? `${plan.budget.maxTokens.toLocaleString()} tokens` : undefined,
        plan.budget.maxCostUsd !== undefined ? `$${plan.budget.maxCostUsd.toFixed(2)}` : undefined,
      ].filter(Boolean);
      if (budgetParts.length > 0) {
        lines.push(`Budget: ${budgetParts.join(' / ')}`);
      }
    }

    const monitor = getSharedMonitor();
    const allJobs = (await loadJobState()).jobs.filter((j) => j.planId === plan.id);
    let totalTokens = 0;
    let totalCostUsd = 0;
    let hasTracked = false;
    for (const j of allJobs) {
      const tracked = monitor.getTokenUsage?.(j.id) ?? j.tokenUsage;
      if (tracked) {
        hasTracked = true;
        totalTokens += tracked.totalTokens;
        totalCostUsd += tracked.costUsd;
      }
    }
    if (hasTracked) {
      lines.push(`Usage: ${totalTokens.toLocaleString()} tokens ($${totalCostUsd.toFixed(4)})`);
    }

    if (plan.failureReason) {
      lines.push(`Failure: ${plan.failureReason}`);
    }
    if (plan.prUrl) {
      lines.push(`PR: ${plan.prUrl}`);
    }

    return { content: lines.join('\n') };
  },
};
