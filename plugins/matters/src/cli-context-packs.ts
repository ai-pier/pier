import { type Command, InvalidArgumentError } from 'commander';
import {
  routingNeeds,
  routingRolePattern,
  type RoutingBudget,
  type RoutingNeed,
} from '@ai-pier/core/routing';
import { maxCallbackBatchWindowMs } from './callback-batching.ts';
import type { MattersClient } from './client.ts';
import { cleanContextPackRole } from './context-pack.ts';
import {
  deliveryReceiptLimits,
  deliveryReceiptOutcomes,
  deliveryReceiptTestStatuses,
  type DeliveryReceipt,
  type DeliveryReceiptArtifact,
  type DeliveryReceiptOutcome,
  type DeliveryReceiptTestStatus,
} from './delivery-receipt.ts';

export function parseCallbackBatchWindowMs(value: string): number {
  const trimmed = value.trim();
  const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > maxCallbackBatchWindowMs) {
    throw new InvalidArgumentError(
      `回调合批窗口必须是 0 到 ${maxCallbackBatchWindowMs} 的整数毫秒值`,
    );
  }
  return parsed;
}

export function parseRouteRole(value: string): string {
  const role = value.trim().toLowerCase();
  if (!routingRolePattern.test(role)) {
    throw new InvalidArgumentError('无效的路由角色标识（如 work / review / debug / research）');
  }
  return role;
}

export function parseRoutingNeeds(value: string): RoutingNeed[] {
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!routingNeeds.includes(item as RoutingNeed)) {
      throw new InvalidArgumentError(`无效的能力需求：${item}（可选：${routingNeeds.join(', ')}）`);
    }
  }
  return [...new Set(items as RoutingNeed[])];
}

export function parseWeeklyReservePercent(value: string): number {
  const num = Number(value.trim());
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new InvalidArgumentError('weekly-reserve 必须是 0 到 100 的数字');
  }
  return num;
}

export function buildCliRoutingBudget(opts: {
  weeklyReserve?: number;
  requireFreshQuota?: boolean;
  allowLongRun?: boolean;
}): RoutingBudget | undefined {
  const budget: RoutingBudget = {
    ...(opts.weeklyReserve !== undefined && { weeklyReservePercent: opts.weeklyReserve }),
    ...(opts.requireFreshQuota && { requireFreshQuota: true }),
    ...(opts.allowLongRun !== undefined && { allowLongRun: opts.allowLongRun }),
  };
  return Object.keys(budget).length > 0 ? budget : undefined;
}

export function parseCliFindings(value: string): { p0?: number; p1?: number; p2?: number } {
  const out: { p0?: number; p1?: number; p2?: number } = {};
  for (const token of value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const match = /^(p0|p1|p2)\s*[:=]\s*(\d+)$/i.exec(token);
    if (!match) {
      throw new InvalidArgumentError('findings 格式无效，示例：p0=0,p1=1,p2=2');
    }
    const key = match[1].toLowerCase() as 'p0' | 'p1' | 'p2';
    const count = Number(match[2]);
    if (!Number.isInteger(count) || count < 0 || count > deliveryReceiptLimits.maxFindingCount) {
      throw new InvalidArgumentError(`findings 数量超限：${token}`);
    }
    out[key] = count;
  }
  return out;
}

export function parseCliNonNegInt(value: string, label: string, max: number): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) {
    throw new InvalidArgumentError(`${label}必须是 0 到 ${max} 的整数`);
  }
  return parsed;
}

export function buildCliReceipt(opts: {
  outcome?: DeliveryReceiptOutcome;
  commit?: string;
  branch?: string;
  changedFiles?: number;
  testStatus?: DeliveryReceiptTestStatus;
  testSummary?: string;
  findings?: string;
  artifact?: string[];
  nextAction?: string;
  clearReceipt?: boolean;
}): DeliveryReceipt | null | undefined {
  if (opts.clearReceipt) return null;
  if (opts.outcome && !deliveryReceiptOutcomes.includes(opts.outcome)) {
    throw new InvalidArgumentError(`无效的 outcome：${opts.outcome}`);
  }
  if (opts.testStatus && !deliveryReceiptTestStatuses.includes(opts.testStatus)) {
    throw new InvalidArgumentError(`无效的 test-status：${opts.testStatus}`);
  }
  const artifacts: DeliveryReceiptArtifact[] | undefined = opts.artifact?.length
    ? opts.artifact.map((raw) => {
        const idx = raw.indexOf('::');
        if (idx > 0) {
          return { path: raw.slice(0, idx).trim(), note: raw.slice(idx + 2).trim() };
        }
        return { path: raw.trim() };
      })
    : undefined;
  const receipt: DeliveryReceipt = {
    ...(opts.outcome && { outcome: opts.outcome }),
    ...(opts.commit && { commitSha: opts.commit.trim() }),
    ...(opts.branch && { branch: opts.branch.trim() }),
    ...(opts.changedFiles !== undefined && { changedFilesCount: opts.changedFiles }),
    ...(opts.testStatus && { testStatus: opts.testStatus }),
    ...(opts.testSummary && { testSummary: opts.testSummary.trim() }),
    ...(opts.findings && { findings: parseCliFindings(opts.findings) }),
    ...(artifacts && { artifacts }),
    ...(opts.nextAction && { nextAction: opts.nextAction.trim() }),
  };
  return Object.keys(receipt).length > 0 ? receipt : undefined;
}

export function registerContextPackCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('context-pack <matterId>')
    .description('查看、设置或删除事项级公共派发约束包（按 role 或 default 索引）')
    .option('--set <role>', '写入指定角色（或 default）的公共约束包')
    .option('--content <text>', '约束包正文（<= 2000 字符，配合 --set）')
    .option('--delete <role>', '删除指定角色（或 default）的约束包')
    .action(async (matterId: string, opts: { set?: string; content?: string; delete?: string }) => {
      if (opts.delete) {
        const role = cleanContextPackRole(opts.delete);
        return output(await client().deleteContextPack(matterId, role));
      }
      if (opts.set) {
        if (!opts.content?.trim()) {
          throw new InvalidArgumentError('--set 需要同时提供 --content');
        }
        const role = cleanContextPackRole(opts.set);
        return output(await client().setContextPack(matterId, role, opts.content));
      }
      return output(await client().getContextPacks(matterId));
    });
}
