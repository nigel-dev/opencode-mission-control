import type { z } from 'zod';
import type { MCConfig } from './config';
import type { Job } from './job-state';
import type {
  BudgetLimitSchema,
  ModelPricingSchema,
  TokenTrackingConfigSchema,
  TokenUsageSummarySchema,
} from './schemas';

export type TokenUsageSummary = z.infer<typeof TokenUsageSummarySchema>;
export type BudgetLimit = z.infer<typeof BudgetLimitSchema>;
export type ModelPricing = z.infer<typeof ModelPricingSchema>;
export type TokenTrackingConfig = z.infer<typeof TokenTrackingConfigSchema>;

export interface RawTokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

export interface BudgetAlert {
  scope: 'job' | 'plan';
  level: 'warning' | 'exceeded';
  jobId: string;
  jobName: string;
  planId?: string;
  /** Threshold fraction (e.g. 0.8) for warnings, or 1.0 when exceeded. */
  threshold: number;
  /** Current highest utilization ratio against configured limits. */
  ratio: number;
  usage: Pick<TokenUsageSummary, 'totalTokens' | 'costUsd'>;
  budget: BudgetLimit;
  reason: string;
}

export interface BudgetEvaluation {
  status: 'ok' | 'warning' | 'exceeded';
  ratio: number;
  crossedThresholds: number[];
  reason?: string;
}

export const DEFAULT_WARNING_THRESHOLDS = [0.8] as const;

/**
 * Default model pricing table in USD per 1M tokens.
 * Users can override or add models via `MCConfig.tokenTracking.modelPricing`.
 */
export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  'anthropic/claude-opus-4': {
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cacheReadPer1M: 1.5,
    cacheWritePer1M: 18.75,
  },
  'anthropic/claude-sonnet-4': {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
  },
  'anthropic/claude-3-5-haiku': {
    inputPer1M: 0.8,
    outputPer1M: 4.0,
    cacheReadPer1M: 0.08,
    cacheWritePer1M: 1.0,
  },
  'openai/gpt-4o': {
    inputPer1M: 2.5,
    outputPer1M: 10.0,
    cacheReadPer1M: 1.25,
  },
  'openai/gpt-4.1': {
    inputPer1M: 2.0,
    outputPer1M: 8.0,
    cacheReadPer1M: 0.5,
  },
  'openai/o3': {
    inputPer1M: 2.0,
    outputPer1M: 8.0,
    cacheReadPer1M: 0.5,
  },
  'google/gemini-2.5-pro': {
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cacheReadPer1M: 0.31,
  },
  'google/gemini-2.5-flash': {
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    cacheReadPer1M: 0.0375,
  },
  'deepseek/deepseek-chat': {
    inputPer1M: 0.27,
    outputPer1M: 1.1,
    cacheReadPer1M: 0.07,
  },
  'deepseek/deepseek-reasoner': {
    inputPer1M: 0.55,
    outputPer1M: 2.19,
    cacheReadPer1M: 0.14,
  },
  default: {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
  },
};

export function isTokenTrackingEnabled(config?: Pick<MCConfig, 'tokenTracking'>): boolean {
  return config?.tokenTracking?.enabled === true;
}

function stripModelVariant(model: string): string {
  const hashIndex = model.indexOf('#');
  return hashIndex >= 0 ? model.slice(0, hashIndex) : model;
}

function lookupPricing(
  model: string | undefined,
  table: Record<string, ModelPricing>,
): ModelPricing | undefined {
  if (!model) return undefined;
  const normalized = stripModelVariant(model);
  if (table[normalized]) return table[normalized];

  const slash = normalized.indexOf('/');
  if (slash >= 0) {
    const bare = normalized.slice(slash + 1);
    if (table[bare]) return table[bare];
  }

  for (const [key, pricing] of Object.entries(table)) {
    if (key !== 'default' && (normalized.startsWith(key) || key.endsWith(`/${normalized}`))) {
      return pricing;
    }
  }
  return undefined;
}

export function resolveModelPricing(
  model?: string,
  customPricing?: Record<string, ModelPricing>,
): ModelPricing {
  if (customPricing) {
    const customMatch = lookupPricing(model, customPricing);
    if (customMatch) return customMatch;
  }

  const defaultMatch = lookupPricing(model, DEFAULT_MODEL_PRICING);
  if (defaultMatch) return defaultMatch;

  return customPricing?.default ?? DEFAULT_MODEL_PRICING.default;
}

export function estimateCostUsd(
  tokens: RawTokenUsage,
  model?: string,
  customPricing?: Record<string, ModelPricing>,
): number {
  const pricing = resolveModelPricing(model, customPricing);
  const input = Math.max(0, tokens.input ?? 0);
  const output = Math.max(0, tokens.output ?? 0);
  const reasoning = Math.max(0, tokens.reasoning ?? 0);
  const cacheRead = Math.max(0, tokens.cache?.read ?? 0);
  const cacheWrite = Math.max(0, tokens.cache?.write ?? 0);

  const reasoningRate = pricing.reasoningPer1M ?? pricing.outputPer1M;
  const cacheReadRate = pricing.cacheReadPer1M ?? 0;
  const cacheWriteRate = pricing.cacheWritePer1M ?? pricing.inputPer1M;

  const total =
    input * pricing.inputPer1M +
    output * pricing.outputPer1M +
    reasoning * reasoningRate +
    cacheRead * cacheReadRate +
    cacheWrite * cacheWriteRate;

  return total / 1_000_000;
}

export function resolveCostUsd(
  tokens: RawTokenUsage,
  reportedCostUsd?: number,
  model?: string,
  customPricing?: Record<string, ModelPricing>,
): number {
  // Custom pricing overrides server-reported cost when a matching model rate exists.
  if (customPricing && lookupPricing(model, customPricing)) {
    return estimateCostUsd(tokens, model, customPricing);
  }
  if (typeof reportedCostUsd === 'number' && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0) {
    return reportedCostUsd;
  }
  return estimateCostUsd(tokens, model, customPricing);
}

export function toTokenUsageSummary(
  tokens: RawTokenUsage,
  reportedCostUsd?: number,
  model?: string,
  customPricing?: Record<string, ModelPricing>,
): TokenUsageSummary {
  const inputTokens = Math.max(0, tokens.input ?? 0);
  const outputTokens = Math.max(0, tokens.output ?? 0);
  const reasoningTokens = Math.max(0, tokens.reasoning ?? 0);
  const cacheReadTokens = Math.max(0, tokens.cache?.read ?? 0);
  const cacheWriteTokens = Math.max(0, tokens.cache?.write ?? 0);
  const totalTokens =
    inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: resolveCostUsd(tokens, reportedCostUsd, model, customPricing),
    ...(model ? { model } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function addUsageSummaries(a: TokenUsageSummary, b: TokenUsageSummary): TokenUsageSummary {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    costUsd: a.costUsd + b.costUsd,
    model: b.model ?? a.model,
    updatedAt: b.updatedAt,
  };
}

export function evaluateBudget(
  usage: Pick<TokenUsageSummary, 'totalTokens' | 'costUsd'>,
  budget?: BudgetLimit,
  thresholds: readonly number[] = DEFAULT_WARNING_THRESHOLDS,
): BudgetEvaluation {
  if (!budget || (budget.maxTokens === undefined && budget.maxCostUsd === undefined)) {
    return { status: 'ok', ratio: 0, crossedThresholds: [] };
  }

  const tokenRatio =
    budget.maxTokens !== undefined && budget.maxTokens > 0
      ? usage.totalTokens / budget.maxTokens
      : 0;
  const costRatio =
    budget.maxCostUsd !== undefined && budget.maxCostUsd > 0
      ? usage.costUsd / budget.maxCostUsd
      : 0;

  const ratio = Math.max(tokenRatio, costRatio);
  const sortedThresholds = [...thresholds].filter((t) => t > 0 && t <= 1).sort((a, b) => a - b);
  const crossedThresholds = sortedThresholds.filter((t) => ratio >= t);

  if (ratio >= 1) {
    const reasons: string[] = [];
    if (tokenRatio >= 1 && budget.maxTokens !== undefined) {
      reasons.push(`tokens ${usage.totalTokens.toLocaleString()} >= ${budget.maxTokens.toLocaleString()}`);
    }
    if (costRatio >= 1 && budget.maxCostUsd !== undefined) {
      reasons.push(`cost $${usage.costUsd.toFixed(4)} >= $${budget.maxCostUsd.toFixed(2)}`);
    }
    return {
      status: 'exceeded',
      ratio,
      crossedThresholds,
      reason: reasons.join(', '),
    };
  }

  if (crossedThresholds.length > 0) {
    const pct = Math.round(ratio * 100);
    return {
      status: 'warning',
      ratio,
      crossedThresholds,
      reason: `usage reached ${pct}% of budget`,
    };
  }

  return { status: 'ok', ratio, crossedThresholds: [] };
}

export function formatBudgetAlert(alert: BudgetAlert): string {
  const target = alert.scope === 'plan' ? `Plan (${alert.jobName})` : `Job "${alert.jobName}"`;
  const pct = Math.round(alert.ratio * 100);
  const usageStr = `${alert.usage.totalTokens.toLocaleString()} tokens ($${alert.usage.costUsd.toFixed(4)})`;
  if (alert.level === 'exceeded') {
    return `${target} exceeded its budget (${alert.reason}): ${usageStr}.`;
  }
  return `${target} reached ${pct}% of budget: ${usageStr}.`;
}

export class TokenTracker {
  private readonly jobUsage = new Map<string, TokenUsageSummary>();
  private readonly cumulativeSeen = new Set<string>();
  private readonly firedJobThresholds = new Map<string, Set<number>>();
  private readonly exceededJobs = new Set<string>();
  private readonly firedPlanThresholds = new Map<string, Set<number>>();
  private readonly exceededPlans = new Set<string>();

  recordUsage(
    job: Job,
    tokens: RawTokenUsage,
    options: {
      costUsd?: number;
      cumulative?: boolean;
      config?: MCConfig;
    } = {},
  ): { usage: TokenUsageSummary; jobAlert?: BudgetAlert } {
    const cumulative = options.cumulative ?? true;
    const customPricing = options.config?.tokenTracking?.modelPricing;

    let usage: TokenUsageSummary;
    if (cumulative) {
      this.cumulativeSeen.add(job.id);
      usage = toTokenUsageSummary(tokens, options.costUsd, job.model, customPricing);
    } else if (this.cumulativeSeen.has(job.id)) {
      // Cumulative `session.usage.updated` already covers this job; do not double-count step events.
      usage = this.jobUsage.get(job.id) ?? toTokenUsageSummary({}, 0, job.model, customPricing);
      return { usage };
    } else {
      const stepUsage = toTokenUsageSummary(tokens, options.costUsd, job.model, customPricing);
      const prev = this.jobUsage.get(job.id);
      usage = prev ? addUsageSummaries(prev, stepUsage) : stepUsage;
    }

    this.jobUsage.set(job.id, usage);

    const budget = job.budget ?? options.config?.tokenTracking?.jobBudget;
    const thresholds = options.config?.tokenTracking?.warningThresholds ?? DEFAULT_WARNING_THRESHOLDS;
    const evalResult = evaluateBudget(usage, budget, thresholds);

    if (evalResult.status === 'exceeded' && budget && !this.exceededJobs.has(job.id)) {
      this.exceededJobs.add(job.id);
      return {
        usage,
        jobAlert: {
          scope: 'job',
          level: 'exceeded',
          jobId: job.id,
          jobName: job.name,
          planId: job.planId,
          threshold: 1,
          ratio: evalResult.ratio,
          usage: { totalTokens: usage.totalTokens, costUsd: usage.costUsd },
          budget,
          reason: evalResult.reason ?? 'budget exceeded',
        },
      };
    }

    if (evalResult.status === 'warning' && budget) {
      let fired = this.firedJobThresholds.get(job.id);
      if (!fired) {
        fired = new Set();
        this.firedJobThresholds.set(job.id, fired);
      }
      const newlyCrossed = evalResult.crossedThresholds.filter((t) => !fired.has(t));
      if (newlyCrossed.length > 0) {
        for (const t of newlyCrossed) {
          fired.add(t);
        }
        const highest = newlyCrossed[newlyCrossed.length - 1];
        return {
          usage,
          jobAlert: {
            scope: 'job',
            level: 'warning',
            jobId: job.id,
            jobName: job.name,
            planId: job.planId,
            threshold: highest,
            ratio: evalResult.ratio,
            usage: { totalTokens: usage.totalTokens, costUsd: usage.costUsd },
            budget,
            reason: evalResult.reason ?? `usage reached ${Math.round(highest * 100)}% of budget`,
          },
        };
      }
    }

    return { usage };
  }

  evaluatePlanBudget(
    planId: string,
    triggerJob: Job,
    allJobs: Job[],
    planBudget?: BudgetLimit,
    config?: MCConfig,
  ): BudgetAlert | undefined {
    const budget = planBudget ?? config?.tokenTracking?.planBudget;
    if (!budget) return undefined;

    let totalTokens = 0;
    let costUsd = 0;
    for (const job of allJobs) {
      if (job.planId !== planId) continue;
      const live = this.jobUsage.get(job.id) ?? job.tokenUsage;
      if (live) {
        totalTokens += live.totalTokens;
        costUsd += live.costUsd;
      }
    }

    const thresholds = config?.tokenTracking?.warningThresholds ?? DEFAULT_WARNING_THRESHOLDS;
    const evalResult = evaluateBudget({ totalTokens, costUsd }, budget, thresholds);

    if (evalResult.status === 'exceeded' && !this.exceededPlans.has(planId)) {
      this.exceededPlans.add(planId);
      return {
        scope: 'plan',
        level: 'exceeded',
        jobId: triggerJob.id,
        jobName: triggerJob.name,
        planId,
        threshold: 1,
        ratio: evalResult.ratio,
        usage: { totalTokens, costUsd },
        budget,
        reason: evalResult.reason ?? 'plan budget exceeded',
      };
    }

    if (evalResult.status === 'warning') {
      let fired = this.firedPlanThresholds.get(planId);
      if (!fired) {
        fired = new Set();
        this.firedPlanThresholds.set(planId, fired);
      }
      const newlyCrossed = evalResult.crossedThresholds.filter((t) => !fired.has(t));
      if (newlyCrossed.length > 0) {
        for (const t of newlyCrossed) {
          fired.add(t);
        }
        const highest = newlyCrossed[newlyCrossed.length - 1];
        return {
          scope: 'plan',
          level: 'warning',
          jobId: triggerJob.id,
          jobName: triggerJob.name,
          planId,
          threshold: highest,
          ratio: evalResult.ratio,
          usage: { totalTokens, costUsd },
          budget,
          reason: evalResult.reason ?? `plan usage reached ${Math.round(highest * 100)}% of budget`,
        };
      }
    }

    return undefined;
  }

  getJobUsage(jobId: string): TokenUsageSummary | undefined {
    return this.jobUsage.get(jobId);
  }

  forgetJob(jobId: string): void {
    this.jobUsage.delete(jobId);
    this.cumulativeSeen.delete(jobId);
    this.firedJobThresholds.delete(jobId);
    this.exceededJobs.delete(jobId);
  }

  clear(): void {
    this.jobUsage.clear();
    this.cumulativeSeen.clear();
    this.firedJobThresholds.clear();
    this.exceededJobs.clear();
    this.firedPlanThresholds.clear();
    this.exceededPlans.clear();
  }
}
