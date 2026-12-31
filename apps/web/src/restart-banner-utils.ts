import { PierClientError } from '@ai-pier/sdk';

export const AGENT_RESTART_PROMPT_ZH =
  '帮我安全重启 AI Pier 让刚更新的插件和运行时生效（执行 pier connect --restart），确认恢复在线后告诉我';
export const AGENT_RESTART_PROMPT_EN =
  'Please safely restart AI Pier so the newly updated plugins and runtimes take effect (run pier connect --restart), and tell me once it is back online.';

export const BANNER_TEXT = {
  title: { zh: '变更需要重启服务后生效', en: 'Changes apply after a service restart' },
  capable: {
    zh: '可直接在此一键重启，期间页面会短暂断连，恢复后自动刷新插件与运行时列表。',
    en: 'Restart in one click here. The page disconnects briefly and refreshes lists automatically when the service returns.',
  },
  manual: {
    zh: '当前为前台启动或容器托管运行，无法从页面安全自重启。请把口令发给 Agent，或在服务所在设备执行以下命令。',
    en: 'This instance runs in the foreground or under a container manager and cannot restart itself from the page. Send the prompt to your Agent or run the command on the host.',
  },
  timeout: {
    zh: '等待服务恢复超时。请确认服务已重启，或复制口令发给 Agent 协助处理。',
    en: 'Timed out waiting for the service to return. Confirm the restart finished or send the prompt to your Agent.',
  },
  recoveryUnknown: {
    zh: '无法确认服务恢复状态，请稍后重试或复制口令发给 Agent。',
    en: 'Could not confirm recovery. Retry shortly or send the prompt to your Agent.',
  },
  requestFailed: {
    zh: '重启请求失败，请重试或复制口令发给 Agent。',
    en: 'The restart request failed. Retry or send the prompt to your Agent.',
  },
  copyFailed: {
    zh: '复制失败，请手动选择口令文本复制。',
    en: 'Copy failed; select the prompt text manually.',
  },
  restarting: { zh: '正在重启…', en: 'Restarting…' },
  restartNow: { zh: '立即重启生效', en: 'Restart now' },
  copy: { zh: '复制口令发给 Agent', en: 'Copy prompt for Agent' },
  copied: { zh: '已复制', en: 'Copied' },
  retry: { zh: '重试', en: 'Retry' },
  progress: {
    zh: '正在重启服务以应用变更，请稍候…',
    en: 'Restarting the service to apply changes, please wait…',
  },
  recovered: {
    zh: '服务已恢复，正在刷新页面数据…',
    en: 'Service is back; refreshing data…',
  },
  hintPrefix: { zh: '也可在服务所在设备执行 ', en: 'Or run ' },
  hintSuffix: { zh: ' 后刷新页面。', en: ' on the host and reload the page.' },
} as const;

export function isTransientOutage(error: unknown): boolean {
  if (error instanceof PierClientError) {
    return error.status === 502 || error.status === 503 || error.status === 504;
  }
  return error instanceof TypeError || (error instanceof Error && error.name === 'TypeError');
}

export function isMaintenanceOutage(error: unknown): boolean {
  if (!(error instanceof PierClientError)) return false;
  if (error.status !== 503) return false;
  return (
    error.code === 'server_shutting_down' ||
    error.code === 'daemon_restarting_for_update' ||
    error.code === 'unavailable'
  );
}

// Clipboard API can be unavailable (insecure context) or denied; fall back to a
// hidden textarea plus the legacy copy command so the Agent prompt is always copyable.
export async function copyPromptText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}
