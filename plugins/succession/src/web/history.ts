import type { SuccessionProposal, SuccessionProposalStatus } from '../model.ts';

const statuses: Record<SuccessionProposalStatus, [string, string]> = {
  completed: ['已完成', 'Completed'],
  skipped: ['已跳过', 'Skipped'],
  failed: ['换班失败', 'Handover failed'],
  cancelled: ['已取消', 'Cancelled'],
  reminded: ['已提醒', 'Reminder sent'],
  snoozed: ['已暂缓', 'Snoozed'],
  executing: ['换班中', 'Switching'],
};

export function historyStatus(
  {
    status,
    verificationReceipt: receipt,
  }: Pick<SuccessionProposal, 'status' | 'verificationReceipt'>,
  isEn: boolean,
) {
  const text = statuses[status][isEn ? 1 : 0];
  if (status !== 'completed') return { text, warning: status === 'failed' };
  const count = receipt?.checks.length ?? 0;
  const passed = receipt?.checks.filter((c) => c.ok).length ?? 0;
  if (receipt && (!receipt.ok || passed !== count)) {
    return { text: isEn ? 'Completed · Check verification' : '已完成 · 核验异常', warning: true };
  }
  return { text: count ? `${text} · ${passed}/${count}` : text, warning: false };
}

const degradedReasons = new Map<string, [string, string]>([
  ['distill_timeout_fail_open', ['记忆整理超时', 'The memory update timed out']],
  ['skip_read_only', ['原会话只读，无法整理记忆', 'The previous session was read-only']],
  [
    'skip_last_failure',
    [
      '上一轮对话失败，已跳过记忆整理',
      'The previous turn failed, so the memory update was skipped',
    ],
  ],
  ['skip_unreadable', ['无法读取原会话', 'The previous session could not be read']],
  ['skip_state_running', ['原主控仍在处理任务', 'The previous coordinator was still working']],
  [
    'skip_state_waiting-approval',
    ['原主控正在等待审批', 'The previous coordinator was waiting for approval'],
  ],
  [
    'skip_state_waiting-input',
    ['原主控正在等待回复', 'The previous coordinator was waiting for input'],
  ],
  ['skip_state_failed', ['原会话执行失败', 'The previous session failed']],
  ['skip_state_interrupted', ['原会话已中断', 'The previous session was interrupted']],
  ['distill_turn_failed', ['整理记忆时出错', 'The memory update failed']],
  ['turn.failed', ['整理记忆时出错', 'The memory update failed']],
  ['turn.interrupted', ['记忆整理被中断', 'The memory update was interrupted']],
  ['distill_send_failed', ['未能发出整理记忆的请求', 'Could not send the memory update request']],
]);

export function degradedNote(reason: string | undefined, isEn: boolean, used = true) {
  const code = reason?.split(':')[0] ?? '';
  const explanation =
    degradedReasons.get(code)?.[isEn ? 1 : 0] ??
    (code.startsWith('skip_state_')
      ? isEn
        ? 'The previous session was unavailable'
        : '原会话当前无法整理记忆'
      : isEn
        ? 'The memory update did not finish'
        : '记忆整理未完成');
  if (!used) return explanation;
  return isEn
    ? `${explanation}. A redacted summary was used instead.`
    : `${explanation}，已改用脱敏摘要交接。`;
}

export function historyDegradation(
  item: Pick<
    SuccessionProposal,
    'distillStatus' | 'degradedReason' | 'fallbackSummaryUsed' | 'verificationReceipt'
  >,
  isEn: boolean,
) {
  const receipt = item.verificationReceipt;
  if ((item.distillStatus ?? receipt?.distillStatus) !== 'degraded') return;
  const used = item.fallbackSummaryUsed !== false;
  return {
    badge: used ? (isEn ? 'Summary fallback' : '摘要兜底') : isEn ? 'Memory skipped' : '记忆未整理',
    note: degradedNote(item.degradedReason ?? receipt?.degradedReason, isEn, used),
  };
}

export function historyTime(iso: string, isEn: boolean, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const day =
    date.toDateString() === now.toDateString()
      ? isEn
        ? 'Today'
        : '今天'
      : `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function triggerText(
  item: Pick<SuccessionProposal, 'reason' | 'triggeredReasons'>,
  isEn: boolean,
) {
  if (item.reason === 'manual') return isEn ? 'Requested manually' : '手动发起换班';
  if (item.reason === 'escape') return isEn ? 'Emergency handover' : '紧急换班';
  const fallback = isEn ? 'Handover conditions met' : '已达到换班条件';
  // The engine persists the original, localized findings, including the limits at that time.
  return (
    item.triggeredReasons
      .map((reason) => {
        if (reason.includes('_')) return fallback;
        const text = reason.replace(/(\d)k/g, '$1K').replaceAll(' / ', ' · ');
        if (!isEn)
          return text
            .replace('活跃上下文', '上下文')
            .replace('压后地板', '压缩后占用')
            .replace('阈值', '上限')
            .replace('已跨逻辑日切点', '已过每日换班时间');
        const translated = text
          .replace(
            /已跨逻辑日切点（(.*?)）且满足活跃门槛（(.*)）/,
            'Past $1 with enough activity ($2)',
          )
          .replace(/运行 (\d+) 天且达 (\d+) 轮/, '$1 days and $2 turns')
          .replace(/已压缩 (\d+) 次/g, '$1 compressions')
          .replace(/累计 (\d+) 轮/g, '$1 turns')
          .replace(/调用 (\d+) 次/g, '$1 calls')
          .replace(/跨话题(?:\/来源达)? (\d+) 个/g, '$1 topics')
          .replace(/(?:会话总字数达|总字数) (\d+K) 字符/g, '$1 characters')
          .replace('压后地板', 'After compression')
          .replace('活跃上下文达', 'Context reached')
          .replace('会话存储达', 'Storage reached')
          .replace('（阈值 ', ' (limit ')
          .replace('（提醒线 ', ' (warning at ')
          .replace('）', ')');
        return /[\u4e00-\u9fff]/.test(translated) ? fallback : translated;
      })
      .join(' · ') || fallback
  );
}
