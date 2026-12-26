import {
  CAPABILITY_LIMITS,
  sanitizeCapabilityText,
  type ScheduleOverviewItem,
  type ScheduleOverviewStatus,
} from '@ai-pier/core';
import type { PierPluginServerHost, PluginScheduleOverviewProvider } from '@ai-pier/core/plugin';
import type { CronJob } from './model.ts';
import type { CronStoreLike } from './store-types.ts';

const SECRET_TOKEN_PATTERN =
  /(?:--(?:token|api-key|secret|password)(?:\s+|=)\S+|\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|ak|ghp|gho|xox[a-z])[-_][A-Za-z0-9._=!+-]{6,}|(?:token|secret|password|apikey|api_key)\s*[:=]\s*[^\s,;]{4,}))/gi;

export function redactErrorSummary(raw: string): string {
  return raw.replace(SECRET_TOKEN_PATTERN, '[redacted]');
}

function mapJobStatus(job: CronJob): ScheduleOverviewStatus {
  if (job.lastStatus === 'running') return 'running';
  if (job.lastStatus === 'failed') return 'failed';
  return 'idle';
}

function formatScheduleExpr(job: CronJob): string {
  if (job.kind === 'once') {
    return job.runAt ? `once:${job.runAt}` : 'once';
  }
  return job.cron?.trim() || 'cron';
}

function formatLastSummary(job: CronJob): string | undefined {
  if (!job.lastStatus) return undefined;
  if (job.lastStatus === 'failed') {
    const detail = job.lastError ? `failed: ${redactErrorSummary(job.lastError)}` : 'failed';
    return sanitizeCapabilityText(detail, CAPABILITY_LIMITS.summaryMaxLength);
  }
  return job.lastStatus;
}

function toScheduleOverviewItem(job: CronJob): ScheduleOverviewItem {
  const name = sanitizeCapabilityText(job.name, CAPABILITY_LIMITS.nameMaxLength) ?? job.id;
  const scheduleExpr =
    sanitizeCapabilityText(formatScheduleExpr(job), CAPABILITY_LIMITS.scheduleExprMaxLength) ??
    job.kind;
  const lastSummary = formatLastSummary(job);
  const targetSessionId =
    job.targetMode === 'existing-session' && job.sessionId?.trim()
      ? job.sessionId.trim()
      : undefined;

  return {
    id: job.id,
    name,
    scheduleExpr,
    enabled: job.enabled,
    status: mapJobStatus(job),
    ...(job.lastRunAt ? { lastRunAt: job.lastRunAt } : {}),
    ...(job.nextRunAt ? { nextRunAt: job.nextRunAt } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(lastSummary ? { lastSummary } : {}),
  };
}

/**
 * Projects sanitized read-only schedule summaries onto the Core capability layer
 * without ever exposing cron prompt bodies or bypassing principal/admin boundaries.
 */
export function createCronScheduleOverviewProvider(
  host: PierPluginServerHost,
  store: CronStoreLike,
): PluginScheduleOverviewProvider {
  return async (ctx) => {
    const principal =
      ctx.principal ??
      (ctx.request !== undefined ? host.getRequestPrincipal(ctx.request) : undefined);
    if (ctx.request !== undefined && !principal) {
      return [];
    }

    const allJobs = await store.listJobs({});
    if (!principal || principal.role === 'admin') {
      return allJobs.map(toScheduleOverviewItem);
    }

    const visible: ScheduleOverviewItem[] = [];
    for (const job of allJobs) {
      const allowed =
        ctx.request !== undefined
          ? await host.authorizeResource(ctx.request, 'read', {
              type: 'cron-job',
              id: job.id,
              ...(job.ownerId ? { ownerId: job.ownerId } : {}),
            })
          : job.ownerId === principal.id;
      if (allowed) visible.push(toScheduleOverviewItem(job));
    }
    return visible;
  };
}
