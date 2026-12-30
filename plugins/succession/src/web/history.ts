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
  [
    'distill_pending',
    ['已保存交接记忆，部分进展仍需接班主控核实', 'Memory saved with progress still to verify'],
  ],
  [
    'distill_missing_submission',
    ['前任主控未提交核实结果', 'The previous coordinator did not submit a review'],
  ],
  [
    'distill_stale',
    ['主控或交接记忆在核实期间发生变化', 'The coordinator or memory changed during review'],
  ],
  ['distill_too_large', ['核实材料超出容量', 'The review exceeded the size limit']],
  [
    'distill_storage_unsupported',
    ['记忆后端不支持保存核实记录', 'The memory store cannot save review records'],
  ],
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

const failureReasons = new Map<string, [string, string]>([
  [
    'pier_mcp_unavailable',
    [
      '目标运行时不支持动态接入 Pier MCP，无法按原配置创建接班主控。',
      'The target runtime does not support dynamic Pier MCP injection, so the successor could not be created.',
    ],
  ],
  [
    'succession_unavailable',
    [
      '当前宿主未启用会话换代执行能力。',
      'Session succession execution is not enabled on this host.',
    ],
  ],
  [
    'succession_create_failed',
    [
      '创建新一代主控会话失败，未返回有效会话。',
      'Failed to create the next-generation coordinator session.',
    ],
  ],
  [
    'permission_mode_unavailable',
    [
      '目标运行时不支持当前权限模式，无法创建接班主控。',
      'The target runtime does not support the required permission mode.',
    ],
  ],
  [
    'permission_ceiling_exceeded',
    [
      '请求权限超过当前会话允许上限，无法完成换代。',
      'Requested permissions exceed the current session ceiling.',
    ],
  ],
  [
    'source_unavailable',
    [
      '目标运行时当前不可用，请检查运行状态后重试。',
      'The target runtime is currently unavailable. Check its status and retry.',
    ],
  ],
  [
    'create_unsupported',
    ['目标运行时不支持创建新会话。', 'The target runtime does not support creating new sessions.'],
  ],
  [
    'unsupported_agent',
    [
      '目标运行时不受支持，无法创建接班主控。',
      'The target runtime is not supported for creating a successor.',
    ],
  ],
  [
    'device_not_found',
    [
      '未找到目标设备，请确认设备在线后重试。',
      'The target device was not found. Confirm it is online and retry.',
    ],
  ],
  [
    'forbidden',
    ['当前账号无权执行该换代操作。', 'You do not have permission to perform this handover.'],
  ],
  [
    'unauthorized',
    ['登录态已失效，请重新登录后重试。', 'Authentication expired. Sign in again and retry.'],
  ],
  [
    'invalid_request',
    [
      '换代请求参数无效，请检查会话配置后重试。',
      'Invalid handover request parameters. Check session settings and retry.',
    ],
  ],
  [
    'session_not_found',
    ['原会话已不存在或不可读取。', 'The source session could not be found or read.'],
  ],
  [
    'coordinator_handed_over',
    ['该主控已完成交接，无需重复换代。', 'This coordinator has already handed over.'],
  ],
  [
    'timeout',
    ['创建接班主控超时，请稍后重试。', 'Creating the successor timed out. Please retry later.'],
  ],
  [
    'request_timeout',
    ['创建接班主控超时，请稍后重试。', 'Creating the successor timed out. Please retry later.'],
  ],
  [
    'upstream_timeout',
    ['上游模型响应超时，请稍后重试。', 'The upstream model timed out. Please retry later.'],
  ],
  [
    'rate_limited',
    [
      '模型或上游接口触发限流，请稍后重试。',
      'The model or upstream API hit a rate limit. Please retry later.',
    ],
  ],
  [
    'too_many_requests',
    [
      '模型或上游接口触发限流，请稍后重试。',
      'The model or upstream API hit a rate limit. Please retry later.',
    ],
  ],
  [
    'quota_exceeded',
    [
      '当前通道额度不足，请切换通道或稍后重试。',
      'Quota exceeded on the current channel. Switch channels or retry later.',
    ],
  ],
  [
    'provider_unavailable',
    [
      '模型通道暂时不可用，请稍后重试。',
      'The model provider is temporarily unavailable. Please retry later.',
    ],
  ],
  [
    'delivery_unknown',
    [
      '接班主控创建结果尚未确认，为避免重复创建请稍后重试核验或先忽略此提示。',
      'Successor creation outcome is unconfirmed. Retry to reconcile without creating a duplicate, or dismiss this notice.',
    ],
  ],
  [
    'upstream_error',
    [
      '上游服务返回异常，请稍后重试。',
      'The upstream service returned an error. Please retry later.',
    ],
  ],
]);

export function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase();
  }
  return undefined;
}

export function failureNote(
  item: Pick<SuccessionProposal, 'errorCode' | 'errorMessage'>,
  isEn: boolean,
): string {
  const code = item.errorCode?.trim().toLowerCase() ?? '';
  const mapped = failureReasons.get(code)?.[isEn ? 1 : 0];
  if (mapped) return mapped;
  return isEn
    ? 'Automatic handover could not be completed. Click Retry to try again, or dismiss this notice.'
    : '自动换代未能完成，可点击「重试换代」再次尝试，或先忽略此提示。';
}

export function actionErrorNote(err: unknown, isEn: boolean): string {
  const code = extractErrorCode(err) ?? '';
  const mapped = failureReasons.get(code)?.[isEn ? 1 : 0];
  if (mapped) return mapped;
  return isEn
    ? 'The action could not be completed. Please try again later.'
    : '操作未能完成，请稍后重试。';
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
  const reason = item.degradedReason ?? receipt?.degradedReason;
  if (reason === 'distill_pending') {
    return {
      badge: isEn ? 'Review pending' : '部分待核实',
      note: degradedNote(reason, isEn, false),
    };
  }
  const used = item.fallbackSummaryUsed !== false;
  return {
    badge: used ? (isEn ? 'Summary fallback' : '摘要兜底') : isEn ? 'Memory skipped' : '记忆未整理',
    note: degradedNote(reason, isEn, used),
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
