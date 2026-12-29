import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  PierAssistBar,
  type PierAssistPreset,
} from '../../../../packages/react/src/primitives/PierAssistBar.tsx';
import type {
  FeishuAppConfigPublic,
  FeishuBindingPublic,
  NotifyPreferences,
  NotifyStatusSnapshot,
} from '../model.ts';

export interface NotifyAssistHeaderProps {
  host: PierWebPluginHost;
  isEn: boolean;
  prefs: NotifyPreferences;
  status: NotifyStatusSnapshot;
  feishuApp: FeishuAppConfigPublic | null;
  feishuBinding: FeishuBindingPublic | null;
}

export function NotifyAssistHeader({
  host,
  isEn,
  prefs,
  status,
  feishuApp,
  feishuBinding,
}: NotifyAssistHeaderProps) {
  const isAdmin = host.getState?.().principalRole !== 'user';
  const checkedCategoryCount = Object.values(prefs.categories).filter(Boolean).length;
  const activeWebPush = status.webPush.activeSubscriptions;

  const feishuLabel = feishuApp?.connected
    ? feishuBinding?.bound
      ? isEn
        ? 'Feishu connected & bound'
        : '飞书通知已在线并绑定'
      : isEn
        ? 'Feishu connected (unbound)'
        : '飞书已连接（待绑定账号）'
    : feishuApp?.configured
      ? isEn
        ? 'Feishu configured (offline)'
        : '飞书已配置（未连接）'
      : isEn
        ? 'Feishu not configured'
        : '飞书通知未配置';

  const statusSummary = isEn
    ? [
        prefs.enabled ? 'Master switch on' : 'Master switch paused',
        `${checkedCategoryCount} alert ${checkedCategoryCount === 1 ? 'rule' : 'rules'} checked`,
        activeWebPush > 0
          ? `Browser push on ${activeWebPush} ${activeWebPush === 1 ? 'device' : 'devices'}`
          : 'Browser push off',
        feishuLabel,
      ].join(' · ')
    : [
        prefs.enabled ? '总开关已开启' : '总开关已关闭',
        `已勾选 ${checkedCategoryCount} 类提醒`,
        activeWebPush > 0 ? `浏览器推送 ${activeWebPush} 台设备` : '浏览器推送未开启',
        feishuLabel,
      ].join(' · ');

  const presets: readonly PierAssistPreset[] = [
    {
      id: 'approvals-and-questions',
      label: isEn ? 'Only approvals & questions' : '只提醒审批和提问',
      icon: 'bell',
      delivery: 'draft',
      intent: isEn
        ? 'Update my notification rules via pier notify config set so only approvals, pending questions, and escalations notify me (turn off regular final replies).'
        : '帮我通过 pier notify config set 把通知调整为只提醒审批、提问和升级拍板，关闭普通最终回复推送',
    },
    {
      id: 'all-important',
      label: isEn ? 'Enable all important alerts' : '开启全部重要提醒',
      icon: 'sparkles',
      delivery: 'draft',
      intent: isEn
        ? 'Enable master notifications and all important alert categories (approval, question, escalation, turn_terminal) via pier notify config set.'
        : '帮我通过 pier notify config set 开启通知总开关并勾选全部重要提醒类别（审批、提问、升级拍板、最终回复）',
    },
    ...(isAdmin
      ? [
          {
            id: 'setup-feishu-bot',
            label: isEn ? 'Set up Feishu bot alerts' : '帮我配置飞书机器人通知',
            icon: 'compass' as const,
            delivery: 'draft' as const,
            intent: isEn
              ? 'Guide me step by step to set up Feishu bot notifications and account pairing. Reminder: I will enter App Secret directly in the local form on the Notify settings page (saved in a 0600 local file only, never in chat), and I will generate the one-time pairing code myself in the local Notify settings page.'
              : '帮我一步步配置飞书机器人通知与账号配对（注意：App Secret 密钥仅保存在本机 0600 权限文件、不进入聊天上下文，我会在本地通知页手动填写并亲自生成一次性配对码）',
          },
        ]
      : []),
    {
      id: 'inspect-notify-config',
      label: isEn ? 'Inspect my notify setup' : '帮我检查当前通知配置',
      icon: 'check',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Run pier notify config get to inspect my current notification switches, event categories, Web Push subscriptions, and Feishu binding status, and suggest any anti-disturbance improvements.'
        : '帮我运行 pier notify config get 检查当前通知开关、提醒规则、Web Push 订阅与飞书绑定状态，并给出防打扰建议',
    },
  ];

  return (
    <PierAssistBar
      testId="notify-assist-bar"
      capability="notify"
      pluginId="notify"
      targetScope="hub-local"
      skillHint="notify"
      locale={isEn ? 'en' : 'zh'}
      title={
        isEn
          ? 'Configure alerts and anti-disturbance rules with a new Agent session'
          : '用独立会话让 Agent 帮你配置提醒、免打扰与通知渠道'
      }
      statusSummary={statusSummary}
      presets={presets}
      placeholder={
        isEn ? 'e.g. Only ping me for approvals and escalations' : '例：只在审批或升级拍板时提醒我'
      }
      submitLabel={isEn ? 'Ask Agent' : '让 Agent 帮我配'}
      inputDelivery="draft"
      host={host}
    />
  );
}
