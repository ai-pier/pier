import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  PierAssistBar,
  type PierAssistPreset,
} from '../../../../packages/react/src/primitives/PierAssistBar.tsx';

export interface CronAssistCounts {
  total: number;
  enabled: number;
  paused: number;
  failed: number;
}

export interface CronAssistHeaderProps {
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  counts: CronAssistCounts;
  nearestCountdown: string | null;
  nearestJobName?: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenManualCreate(): void;
}

export function CronAssistHeader({
  locale,
  theme,
  counts,
  nearestCountdown,
  nearestJobName,
  onAssist,
  onOpenManualCreate,
}: CronAssistHeaderProps) {
  const isEn = locale === 'en';

  const statusSummary =
    counts.total === 0
      ? isEn
        ? 'No scheduled tasks yet — pick any scenario below to open a new Agent session and set up the schedule.'
        : '还没有定时任务，点下面任意场景，直接用独立会话让 Agent 帮你设好周期和目标'
      : isEn
        ? [
            `${counts.total} scheduled ${counts.total === 1 ? 'job' : 'jobs'}`,
            `${counts.enabled} active`,
            `${counts.paused} paused`,
            ...(counts.failed > 0 ? [`${counts.failed} failed`] : []),
            ...(nearestCountdown
              ? [`Next run: ${nearestCountdown}${nearestJobName ? ` (${nearestJobName})` : ''}`]
              : []),
          ].join(' · ')
        : [
            `共 ${counts.total} 个定时任务`,
            `${counts.enabled} 个已启用`,
            `${counts.paused} 个已暂停`,
            ...(counts.failed > 0 ? [`${counts.failed} 个异常`] : []),
            ...(nearestCountdown
              ? [`最近触发：${nearestCountdown}${nearestJobName ? `（${nearestJobName}）` : ''}`]
              : []),
          ].join(' · ');

  const presets: readonly PierAssistPreset[] = [
    {
      id: 'daily-9am',
      label: isEn ? 'Daily 9:00 progress summary' : '每天早 9 点汇总进展',
      icon: 'clock',
      delivery: 'draft',
      intent: isEn
        ? 'Create a recurring job for every day at 9:00 AM to summarize project progress and open items. Confirm the target session and prompt with me first.'
        : '帮我新建一个定时任务：每天早上 9 点汇总项目进展和待办事项，请先和我确认目标会话与触发提示词',
    },
    {
      id: 'every-30m-check',
      label: isEn ? 'Check anomalies every 30m' : '每 30 分钟巡检异常',
      icon: 'bolt',
      delivery: 'draft',
      intent: isEn
        ? 'Create a recurring job every 30 minutes to check for service or build anomalies and report anything unusual. Confirm the target session with me first.'
        : '帮我新建一个定时任务：每 30 分钟巡检一次服务或构建异常，发现问题及时汇报，请先帮我选好目标会话',
    },
    {
      id: 'once-30m-remind',
      label: isEn ? 'One-shot reminder in 30m' : '一次性 30 分钟后提醒我',
      icon: 'bell',
      delivery: 'draft',
      intent: isEn
        ? 'Create a one-shot timer 30 minutes from now to wake my session and remind me to check on current tasks.'
        : '帮我创建一个一次性定时任务：30 分钟后唤醒目标会话提醒我检查当前任务进度',
    },
    {
      id: 'review-cron-jobs',
      label: isEn ? 'Review my scheduled jobs' : '帮我梳理当前定时任务',
      icon: 'check',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Inspect all my current scheduled jobs, their schedules, enabled status, and recent execution results, and point out any failures or cleanups.'
        : '帮我梳理当前所有定时任务的启用状态、触发周期与最近执行结果，指出有异常或可以优化的任务',
    },
  ];

  return (
    <PierAssistBar
      testId="cron-assist-bar"
      capability="cron"
      pluginId="cron"
      targetScope="hub-local"
      skillHint="pier-cron"
      locale={locale}
      theme={theme === 'dark' ? 'dark' : undefined}
      title={
        isEn
          ? 'Describe when and what to run — configure with a new Agent session'
          : '用独立会话让 Agent 帮你设定时任务，无需手写 Cron 表达式'
      }
      statusSummary={statusSummary}
      presets={presets}
      placeholder={
        isEn ? 'e.g. Every Fri 17:00, summarize progress' : '例：每周五 17:00 总结进展并提醒我'
      }
      submitLabel={isEn ? 'Ask Agent' : '让 Agent 帮我配'}
      inputDelivery="send-if-ready"
      onAssist={onAssist}
      manualAction={
        <button
          type="button"
          className="pier-assist-manual-btn"
          data-testid="cron-new-job-btn"
          onClick={onOpenManualCreate}
        >
          <span>{isEn ? 'Manual new' : '手动新建'}</span>
        </button>
      }
    />
  );
}
